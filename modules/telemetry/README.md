# Telemetry — usage & system events

Aggregated, anonymous metrics about how xOpat is used and where it fails: tile
counts and failures, script errors, failed sources and plugins, IO refusals,
boot and slide-open times, shortcut / action / plugin usage. They are meant for
improving the application, not for watching people.

```
browser: modules/telemetry ─(1 record/min)─> APPLICATION_CONTEXT.log("telemetry")
         └─ client forwarder ─> server/core/ingestClientLogs ─> sinks.stream { format: "otlp" }
                                                                   └─> OTLP collector → Grafana / SigNoz / Elastic …
```

There is no transport of its own and **no third-party SDK in the page**. Browser
SDKs (Sentry, PostHog, Datadog RUM) capture URLs, breadcrumbs and DOM
automatically, which here would carry slide paths and patient context. They also
bring their own `fetch`, bypassing `HttpClient` and the iframe/CSP constraints.
The pipeline this module rides on already re-stamps identity server-side,
rate-limits, applies the sensitive gate and counts drops (`src/LOGGING.md`,
`server/LOGGING.md`).

## Enabling it

The env fragment `telemetry/otlp` does everything:

```bash
docker run -p 3000:3000 -p 4318:4318 grafana/otel-lgtm      # optional local backend
OTLP_URL=http://localhost:4318 XOPAT_SSRF_ALLOWED_HOSTS=localhost \
  npm run up -- default telemetry/otlp
```

By hand, the deployment needs:

1. `modules.telemetry.permaLoad: true`. **Not loaded = not collecting.** A
   deployment that does not ask for it pays for nothing, not even a listener.
2. `client.logging.channels.telemetry: "info"` and `client.logging.forward`
   `{enabled: true, minLevel: "info"}`. Keep the root `level` at `"warn"` so no
   other info record is forwarded. If the channel is suppressed, the module
   says so once with a warning.
3. `server.logging.client.ingest: true`.
4. A `server.logging.sinks.stream` destination with `format: "otlp"` and
   `channels: ["client:telemetry", …]` (see `server/LOGGING.md` → *OpenTelemetry*).
   An NDJSON destination works too, if you'd rather keep the raw records.

## Configuration — `ENV.modules.telemetry`

Read with `getStaticMeta` only: deployment-controlled, never from a session (AGENTS.md §7).

| Key | Default | Meaning |
|---|---|---|
| `sampleRate` | `1` | Fraction of page loads that collect. Decided once per page, never per event, so failure/load ratios stay unbiased. |
| `flushIntervalMs` | `60000` | How often the aggregate is shipped (min 5000). |
| `maxSeries` | `256` | Bound on distinct (metric, attributes) series; the excess becomes `xopat.client.telemetry.series_overflow`. |
| `maxDistinctErrors` | `200` | Bound on distinct error fingerprints that get a `first_seen` event. |
| `allowUserOptOut` | `true` | Whether `setUserOptOut(true)` is honoured (stored in the module's `kv:cache`). |
| `collect.tiles` / `failures` / `perf` / `usage` | `true` | Collector groups. |
| `collect.longTasks` | `false` | Long-task `PerformanceObserver`. Off by default: it fires during heavy rendering. |

## What is collected

All metrics are delta counters (`sum`) or explicit-bucket histograms. Attribute
values pass a closed character set (`[A-Za-z0-9_.:-]{1,64}`), so a URL, path,
filename, query or e-mail **cannot** be expressed. It becomes `other`.

| Metric | Kind | Attributes |
|---|---|---|
| `xopat.client.tile.loaded` | sum | `source` (tile-source class) |
| `xopat.client.tile.latency_ms` | histogram | `source`. Needs `time` on OSD `tile-loaded` (UPSTREAM.md); empty until then |
| `xopat.client.tile.failed` | sum | `source`, `reason` (timeout/http/error), `status` (4xx…), `final` |
| `xopat.client.source.failed` / `.faulty` | sum | `kind`, `source` |
| `xopat.client.error` | sum | `type` (TypeError…), `origin` (`plugin.<id>`, `module.<id>`, core, external) |
| `xopat.client.user_error` / `user_warning` | sum | `origin`, `code` |
| `xopat.client.element.failed` | sum | `kind`, `element` (plugin/module id) |
| `xopat.client.io.refused` | sum | `route`, `trigger` |
| `xopat.client.auth.unauthenticated` | sum | `context`, `reason` |
| `xopat.client.boot_ms` | histogram | (navigation start → first slide open) |
| `xopat.client.slide.open_ms` | histogram | `source` |
| `xopat.client.longtask_ms` | histogram | (opt-in) |
| `xopat.client.session` | sum | `screen` (small/medium/large), `lang` |
| `xopat.client.slides.opened` | sum | `grid` (viewer count) |
| `xopat.client.plugin.loaded` | sum | `plugin`, `initial` |
| `xopat.client.shortcut.used` | sum | `shortcut`, `source` (key/invoke) |
| `xopat.client.action.used` | sum | `action` (AppBar.Actions key) |

The first occurrence of each distinct error is also sent as one log record
(`name: xopat.client.error.first_seen`) with `type`, `origin` and a
`fingerprint`. The fingerprint is a hash of the message with numbers, quoted
strings and paths blanked out. Message text itself is never sent.

Server-side, every record also carries the hashed principal (`p_…`), the client
session token and the deployment, stamped by the ingest. The browser never
claims an identity.

## Cost

The requirement is near-zero strain on a viewer that is already busy rendering:

- **Discrete events only.** No pointer, viewport, animation or per-frame hooks.
- **Hot path = one `WeakMap` lookup + one typed-array increment.** Per-image
  handles are interned once per tiled image. No strings, objects or log calls
  per tile. The unit test pins 100k events well under budget.
- **No `PerformanceObserver('resource')`.** It would buffer one entry per tile.
- **Serialization once per interval, in `requestIdleCallback`.** Empty series
  are skipped and buffers reset in place. The records ride the forwarder's
  existing batch, so there is no extra request.
- **Bounded everywhere.** Series count, distinct errors, forwarder queue.

## API for other elements

```js
const t = singletonModule("telemetry");     // only if loaded — check `t?.active`
t?.count("xopat.plugin.my_plugin.export", { format: "geojson" });
t?.observe("xopat.plugin.my_plugin.render_ms", ms, { mode: "fast" });
t?.flush();                // tests / diagnostics
t?.setUserOptOut(true);    // stops now, persists for this browser
t?.getStats();
```

Names match `^[a-z][a-z0-9_.]{0,80}$`. Keep attributes low-cardinality (ids,
kinds, enums), never data. Do not reach for `requires: ["telemetry"]`: telemetry
is optional, so call it when present.
