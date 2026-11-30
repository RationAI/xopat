/**
 * End to end: browser aggregate → client forwarder → ingestClientLogs →
 * `format: "otlp"` stream destination.
 *
 * A file destination stands in for the collector: the server's SSRF guard
 * (rightly) refuses a localhost collector without an operator allowlist, and
 * the OTLP JSON-lines file is the exact layout the collector's `otlpjsonfile`
 * receiver reads, so nothing about the wire format is skipped.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "@xopat/test-harness";

function otlpEnv(file) {
    return {
        core: {
            client: {
                localhost: {
                    logging: {
                        level: "warn",
                        channels: { telemetry: "info", console: "warn", session: "warn" },
                        forward: { enabled: true, minLevel: "info", intervalMs: 500 },
                    },
                },
            },
            server: {
                logging: {
                    channels: { "client:telemetry": "info" },
                    client: { ingest: true },
                    sinks: {
                        stream: [{
                            file, format: "otlp", rotate: "none",
                            channels: ["client:telemetry"], minLevel: "info", flushIntervalMs: 200,
                        }],
                    },
                },
            },
        },
        modules: { telemetry: { permaLoad: true, flushIntervalMs: 5000 } },
    };
}

/**
 * Run `body` with the OTLP env applied, then restore the worker-scoped server's
 * ENV and remove the scratch file — whether the test passed or not. Leaving it
 * would keep telemetry permaLoaded, info-level forwarding and client ingest on
 * for every later test in this worker.
 */
async function withOtlpEnv(xopatServer, prefix, body) {
    const file = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.otlp.jsonl`);
    const original = xopatServer.scratch.read();
    await xopatServer.setEnv(otlpEnv(file));
    try {
        await body(file);
    } finally {
        await xopatServer.replaceEnv(original);
        try { fs.unlinkSync(file); } catch { /* best effort */ }
    }
}

function readMetricNames(file) {
    if (!fs.existsSync(file)) return { names: new Set(), raw: "" };
    const raw = fs.readFileSync(file, "utf8");
    const names = new Set();
    for (const line of raw.split("\n").filter(Boolean)) {
        const body = JSON.parse(line);
        for (const rm of body.resourceMetrics || []) {
            for (const sm of rm.scopeMetrics || []) for (const m of sm.metrics || []) names.add(m.name);
        }
    }
    return { names, raw };
}

test("aggregated metrics reach an OTLP destination and carry no slide identity",
    { tag: ["@e2e"] }, async ({ xopatServer, xopat }) => {
        test.skip(test.info().project.name !== "default", "one deployment is enough for the transport path");

        await withOtlpEnv(xopatServer, "xopat-telemetry", async (file) => {
            await xopat.launch({ params: { bypassCookies: true, bypassCache: true } });
            await xopat.page.waitForFunction(() => {
                try { return window.singletonModule("telemetry")?.active === true; } catch { return false; }
            }, null, { timeout: 30_000 });

            const flushed = await xopat.page.evaluate(async () => {
                const telemetry = window.singletonModule("telemetry");
                telemetry.count("xopat.test.ping", { probe: "e2e" }, 3);
                telemetry.observe("xopat.test.duration_ms", 120, { probe: "e2e" });
                // A path in an attribute must not survive.
                telemetry.count("xopat.test.scrubbed", { where: "/data/patient-42/case.svs" });
                const n = telemetry.flush();
                await window.APPLICATION_CONTEXT.logging.flush();
                return n;
            });
            expect(flushed).toBeGreaterThan(0);

            await expect.poll(() => readMetricNames(file).names.has("xopat.test.ping"), { timeout: 15_000 }).toBe(true);

            const { names, raw } = readMetricNames(file);
            expect(names.has("xopat.test.duration_ms")).toBe(true);
            expect(names.has("xopat.client.session"), "usage collector ran at boot").toBe(true);
            expect(raw).not.toContain("patient-42");
            expect(raw).not.toContain("case.svs");
            // Metric series are aggregate: no per-user / per-sitting dimension.
            expect(raw).not.toContain("xopat.principal");
            expect(raw).not.toContain("xopat.client_session");
        });
    });

test("tile, open and boot collectors fire on a real slide, without its id",
    { tag: ["@synthetic", "@e2e"] }, async ({ xopatServer, xopat }) => {
        test.skip(test.info().project.name !== "synthetic", "needs the generated slide");
        const { ensureSyntheticSlide } = await import("@xopat/test-harness");
        const slide = ensureSyntheticSlide();

        await withOtlpEnv(xopatServer, "xopat-telemetry-slide", async (file) => {
            await xopat.launch({
                data: [slide.dataId],
                background: [{ dataReference: 0, name: "Synthetic" }],
                params: { bypassCookies: true, bypassCache: true, disablePluginsAutoload: true },
            });
            await xopat.waitForViewer();
            // Let the first tiles land before snapshotting.
            await xopat.page.waitForFunction(() => {
                const item = window.VIEWER_MANAGER?.viewers?.[0]?.world?.getItemAt?.(0);
                return !!item && item.getFullyLoaded?.() !== false;
            }, null, { timeout: 30_000 });

            await xopat.page.evaluate(async () => {
                window.singletonModule("telemetry").flush();
                await window.APPLICATION_CONTEXT.logging.flush();
            });

            await expect.poll(() => readMetricNames(file).names.has("xopat.client.tile.loaded"), { timeout: 15_000 })
                .toBe(true);
            const { names, raw } = readMetricNames(file);
            expect(names.has("xopat.client.slide.open_ms")).toBe(true);
            expect(names.has("xopat.client.boot_ms")).toBe(true);
            expect(names.has("xopat.client.slides.opened")).toBe(true);
            expect(raw, "the slide id must not leave").not.toContain(String(slide.dataId));
        });
    });
