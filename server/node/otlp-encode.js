"use strict";

/**
 * Log records → OpenTelemetry OTLP/HTTP JSON.
 *
 * Used by a `sinks.stream` destination with `format: "otlp"` (server/node/logging.js).
 * Hand-written rather than the OpenTelemetry SDK on purpose: the packaged server
 * binary carries no runtime `node_modules`, the SDK is far larger than the
 * subset needed here, and OTLP/HTTP JSON is a small, versioned, stable schema
 * (opentelemetry-proto v1).
 *
 * Mapping:
 *  - a record whose `fields.kind === "metrics"` (emitted by modules/telemetry)
 *    becomes OTLP **metrics**: `sum` → monotonic delta Sum, `histogram` →
 *    explicit-bucket delta Histogram; data points carry only channel / source /
 *    deployment as origin attributes (never principal, session or pid — those
 *    would make every sitting its own series);
 *  - every other record becomes an OTLP **LogRecord** — severity from the level,
 *    channel / requestId / principal (already hashed) / pid / source as
 *    attributes, `fields` as a JSON string attribute.
 *
 * The encoder never throws for one bad record; it skips it and counts it.
 */

const SEVERITY = Object.freeze({
    trace: [1, "TRACE"],
    debug: [5, "DEBUG"],
    info: [9, "INFO"],
    warn: [13, "WARN"],
    error: [17, "ERROR"],
});

/** OTLP AggregationTemporality.DELTA */
const DELTA = 1;

let cachedVersion;
function serviceVersion() {
    if (cachedVersion !== undefined) return cachedVersion;
    try {
        cachedVersion = String(require("../../package.json").version || "");
    } catch (e) {
        cachedVersion = "";
    }
    return cachedVersion;
}

function anyValue(value) {
    if (value === null || value === undefined) return { stringValue: "" };
    if (typeof value === "boolean") return { boolValue: value };
    if (typeof value === "number") {
        return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
    }
    if (typeof value === "string") return { stringValue: value };
    try {
        return { stringValue: JSON.stringify(value) };
    } catch (e) {
        return { stringValue: String(value) };
    }
}

function keyValues(obj) {
    const out = [];
    if (!obj || typeof obj !== "object") return out;
    for (const [key, value] of Object.entries(obj)) {
        if (value === undefined) continue;
        out.push({ key, value: anyValue(value) });
    }
    return out;
}

function nanos(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "0";
    // BigInt keeps the full precision a JS number loses at nanosecond scale.
    return (BigInt(Math.round(n)) * 1000000n).toString();
}

function recordMs(record) {
    const parsed = Date.parse(record?.ts);
    return Number.isFinite(parsed) ? parsed : Date.now();
}

function isMetricsRecord(record) {
    return record?.fields?.kind === "metrics" && Array.isArray(record.fields.metrics);
}

function resource(options = {}) {
    return {
        attributes: keyValues({
            "service.name": options.serviceName || "xopat",
            "service.version": options.serviceVersion ?? serviceVersion(),
            ...(options.deployment ? { "deployment.environment": options.deployment } : {}),
        }),
    };
}

/**
 * Attributes on METRIC data points: where the numbers came from, nothing about
 * who. Every attribute is a series dimension, so a per-user / per-page-load /
 * per-process value here (principal, client session, pid) would mint a new
 * series per sitting — unbounded backend cardinality, and metrics that are per
 * user rather than aggregate. Those stay on logs only.
 */
function metricOriginAttributes(record) {
    return keyValues({
        "xopat.channel": record.channel,
        ...(record.source ? { "xopat.source": record.source } : {}),
        ...(record.deployment ? { "xopat.deployment": record.deployment } : {}),
    });
}

/** Attributes common to everything a log record carries: where it came from. */
function originAttributes(record) {
    return keyValues({
        "xopat.channel": record.channel,
        ...(record.source ? { "xopat.source": record.source } : {}),
        ...(record.deployment ? { "xopat.deployment": record.deployment } : {}),
        ...(record.principal ? { "xopat.principal": record.principal } : {}),
        ...(record.clientSession ? { "xopat.client_session": record.clientSession } : {}),
        ...(record.pid !== undefined ? { "process.pid": record.pid } : {}),
    });
}

function toDataPoint(metric, startNs, endNs, origin) {
    const attributes = [...keyValues(metric.attrs), ...origin];
    if (metric.type === "sum") {
        const value = Number(metric.value);
        // Exported as a MONOTONIC delta sum: a negative delta is not expressible.
        if (!Number.isFinite(value) || value < 0) return null;
        return {
            kind: "sum",
            point: {
                attributes,
                startTimeUnixNano: startNs,
                timeUnixNano: endNs,
                ...(Number.isInteger(value) ? { asInt: String(value) } : { asDouble: value }),
            },
        };
    }
    if (metric.type === "histogram") {
        const bounds = Array.isArray(metric.bounds) ? metric.bounds.map(Number) : [];
        const counts = Array.isArray(metric.counts) ? metric.counts.map(Number) : [];
        // OTLP requires exactly bounds+1 bucket counts.
        if (counts.length !== bounds.length + 1) return null;
        if (bounds.some(b => !Number.isFinite(b)) || counts.some(c => !Number.isInteger(c) || c < 0)) return null;
        const count = counts.reduce((a, b) => a + b, 0);
        const point = {
            attributes,
            startTimeUnixNano: startNs,
            timeUnixNano: endNs,
            count: String(count),
            bucketCounts: counts.map(String),
            explicitBounds: bounds,
        };
        if (Number.isFinite(Number(metric.sum))) point.sum = Number(metric.sum);
        if (Number.isFinite(Number(metric.min))) point.min = Number(metric.min);
        if (Number.isFinite(Number(metric.max))) point.max = Number(metric.max);
        return { kind: "histogram", point };
    }
    return null;
}

/**
 * Encode a batch. Returns `{ metrics, logs, skipped }`, where `metrics` /
 * `logs` are OTLP request bodies (or null when the batch had none of that kind).
 *
 * @param {object[]} records log records as the broker emits them
 * @param {{serviceName?: string, serviceVersion?: string, deployment?: string}} [options]
 */
function encodeOtlp(records, options = {}) {
    const metricsByKey = new Map(); // name|kind -> OTLP Metric
    const logRecords = [];
    let skipped = 0;

    for (const record of records || []) {
        try {
            if (isMetricsRecord(record)) {
                const fields = record.fields;
                const endMs = Number(fields.endMs) || recordMs(record);
                const startMs = Number(fields.startMs) || endMs;
                const startNs = nanos(startMs);
                const endNs = nanos(endMs);
                const origin = metricOriginAttributes(record);
                for (const metric of fields.metrics) {
                    if (!metric || typeof metric.name !== "string" || !metric.name) { skipped++; continue; }
                    const dp = toDataPoint(metric, startNs, endNs, origin);
                    if (!dp) { skipped++; continue; }
                    const key = `${metric.name}|${dp.kind}`;
                    let entry = metricsByKey.get(key);
                    if (!entry) {
                        entry = dp.kind === "sum"
                            ? { name: metric.name, sum: { aggregationTemporality: DELTA, isMonotonic: true, dataPoints: [] } }
                            : { name: metric.name, histogram: { aggregationTemporality: DELTA, dataPoints: [] } };
                        metricsByKey.set(key, entry);
                    }
                    (entry.sum || entry.histogram).dataPoints.push(dp.point);
                }
                continue;
            }

            const [severityNumber, severityText] = SEVERITY[record.level] || SEVERITY.info;
            const attributes = originAttributes(record);
            if (record.requestId) attributes.push({ key: "xopat.request_id", value: anyValue(record.requestId) });
            if (record.fields && typeof record.fields === "object") {
                attributes.push({ key: "xopat.fields", value: anyValue(record.fields) });
            }
            const ts = nanos(recordMs(record));
            logRecords.push({
                timeUnixNano: ts,
                observedTimeUnixNano: ts,
                severityNumber,
                severityText,
                body: { stringValue: String(record.message ?? "") },
                attributes,
            });
        } catch (e) {
            skipped++;
        }
    }

    const scope = { name: "xopat", version: options.serviceVersion ?? serviceVersion() };
    const res = resource(options);
    return {
        metrics: metricsByKey.size
            ? { resourceMetrics: [{ resource: res, scopeMetrics: [{ scope, metrics: [...metricsByKey.values()] }] }] }
            : null,
        logs: logRecords.length
            ? { resourceLogs: [{ resource: res, scopeLogs: [{ scope, logRecords }] }] }
            : null,
        skipped,
    };
}

/**
 * Bounds of a metrics record accepted from a browser. Tighter than anything the
 * client emits (40 metrics per record, ≤ 21 buckets) only where it must be, and
 * deliberately independent of `logging.redact.maxItems` / `maxDepth`: those are
 * breadth caps for diagnostics, and an operator lowering them must not silently
 * truncate histograms into something the encoder then skips.
 */
const METRIC_LIMITS = Object.freeze({
    maxMetrics: 64,
    maxAttrs: 16,
    maxBounds: 20,
});
const METRIC_NAME_RE = /^[a-z][a-z0-9_.]{0,96}$/;
const ATTR_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ATTR_VALUE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const finite = (v) => typeof v === "number" && Number.isFinite(v);

function cleanMetricAttrs(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    let n = 0;
    for (const key of Object.keys(raw)) {
        if (n >= METRIC_LIMITS.maxAttrs) break;
        if (!ATTR_NAME_RE.test(key)) continue;
        const value = raw[key];
        const text = typeof value === "boolean" || finite(value) ? String(value) : value;
        out[key] = typeof text === "string" && ATTR_VALUE_RE.test(text) ? text : "other";
        n++;
    }
    return out;
}

function cleanMetric(metric) {
    if (!metric || typeof metric !== "object" || typeof metric.name !== "string" || !METRIC_NAME_RE.test(metric.name)) {
        return null;
    }
    const attrs = cleanMetricAttrs(metric.attrs);
    if (metric.type === "sum") {
        return finite(metric.value) && metric.value >= 0
            ? { type: "sum", name: metric.name, attrs, value: metric.value }
            : null;
    }
    if (metric.type === "histogram") {
        const { bounds, counts } = metric;
        if (!Array.isArray(bounds) || !Array.isArray(counts)) return null;
        if (!bounds.length || bounds.length > METRIC_LIMITS.maxBounds || counts.length !== bounds.length + 1) return null;
        for (let i = 0; i < bounds.length; i++) {
            if (!finite(bounds[i]) || (i && bounds[i] <= bounds[i - 1])) return null;
        }
        if (counts.some(c => !Number.isInteger(c) || c < 0)) return null;
        const out = { type: "histogram", name: metric.name, attrs, bounds: bounds.slice(), counts: counts.slice() };
        for (const key of ["count", "sum", "min", "max"]) if (finite(metric[key])) out[key] = metric[key];
        return out;
    }
    return null;
}

/**
 * Validate a browser-supplied `{kind: "metrics", …}` fields object into a
 * closed, bounded shape — the ingest path for metric records, used INSTEAD of
 * the generic redacting serializer (treat the payload as hostile: unknown
 * fields are dropped, every value type-checked, every collection bounded).
 * Returns null when it is not a metrics object at all; malformed individual
 * metrics are dropped and counted in `droppedMetrics`.
 */
function validateMetricFields(fields) {
    if (!fields || typeof fields !== "object" || fields.kind !== "metrics" || !Array.isArray(fields.metrics)) return null;
    const metrics = [];
    let dropped = Math.max(0, fields.metrics.length - METRIC_LIMITS.maxMetrics);
    for (const metric of fields.metrics.slice(0, METRIC_LIMITS.maxMetrics)) {
        const clean = cleanMetric(metric);
        if (clean) metrics.push(clean); else dropped++;
    }
    const out = { kind: "metrics", metrics };
    if (finite(fields.startMs)) out.startMs = fields.startMs;
    if (finite(fields.endMs)) out.endMs = fields.endMs;
    if (dropped) out.droppedMetrics = dropped;
    return out;
}

/**
 * `https://collector:4318` → the two signal endpoints. A URL that already ends
 * in `/v1/logs` or `/v1/metrics` is treated as the base it belongs to, so either
 * spelling an operator copies from collector docs works.
 */
function otlpEndpoints(url) {
    const base = String(url || "").replace(/\/+$/, "").replace(/\/v1\/(logs|metrics|traces)$/, "");
    return { logs: `${base}/v1/logs`, metrics: `${base}/v1/metrics` };
}

module.exports = { encodeOtlp, otlpEndpoints, isMetricsRecord, validateMetricFields, METRIC_LIMITS };
