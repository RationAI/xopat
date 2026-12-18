# Changelog

### 3.4.0

WebGL annotations — a new engine for millions of annotations, with its own UI — plus composable
deployment setup and multi-plane DZI.

**Features**:

* **WebGL annotations** (`annotations-gl` module + `gui_annotations_gl` plugin, experimental) —
  shows and edits millions of annotations smoothly. Toolbar, classes, annotation list, comments,
  file import/export and measurements as in the fabric UI; annotation layers, regions of interest
  (counts, "draw only inside ROIs"), focal-plane ranges on z-stacks and split slides. Opens files
  and sessions saved by the fabric engine. Integrations get lock policies, guards, custom properties
  and the `annotationsRead` / `annotationsWrite` scripting namespaces. Enable with the
  `annotations/gl` env fragment; the fabric engine stays the default.
* **Either engine** — EMPAIA, pathology tools, SAM segmentation, recorder, questionnaire regions,
  measurements and DICOM SR work with the WebGL engine as well as the fabric one.
* **Old annotations API** — `annotations-legacy` serves `OSDAnnotations` over the WebGL engine for
  external plugins; it is loaded only by the elements that list it in `modules` / `requires`.
* **Split slides** — `viewer.regionFrames` maps slide pixels to the screen through each region
  (rotation and flips included), for anything that draws on a split slide; region links, the
  scripting API and the context menu follow regions.
* **`npm run up` fragments** — each fragment is one decision and fragments stack (several chat
  providers at once); presets build on each other with `extends` (`env/README.md`).
* **Multi-plane DZI** — a focal-plane z-stack can be served as static DeepZoom files
  (`ZStackDziTileSource`, `src/ZSTACK.md`); `data/synthetic-zstack` needs no module.
* **UI** — `ToolbarItem` can be a switch (`toggle`, `setPressed`).
* **Faster one-shot inference** — `runVisionInference` / `runTranscription` admission budgets are
  operator config (`inference.vision|transcription.{maxConcurrency,queueLimit}`, default 4 / 16);
  `jsonMode` now actually reaches OpenAI (Responses and Chat) and openai-compatible endpoints;
  callers may request a reasoning effort or OpenAI service tier from an operator allow-list
  (`modules/vercel-ai-chat-sdk/README.md`).
* **`priority: "interactive"`** — a request-scheduler lane for work the user waits on (admitted
  while fewer than 4 scheduled requests per origin are in flight, 3 while tiles load), between
  urgent and bulk background. Report submits that fan out
  inference calls should use it instead of `"normal"` (`src/HTTP_CLIENT.md` → *Scheduling priority*).
* **WebSockets** — one transport family for HTTP and WebSocket, browser and server
  (`src/TRANSPORT.md`): `SocketClient` / `APPLICATION_CONTEXT.socketClient` in the browser,
  `XOPAT_SERVER.http()` and `XOPAT_SERVER.socket()` for server code (SSRF-guarded), and element
  socket routes (`registerSocketRoute`, opened with `this.openServerSocket(name)`) authorized like
  RPC methods. A proxy alias forwards WebSockets when it sets `websocket: true`. A reverse proxy in
  front of the viewer must forward `Upgrade` / `Connection` (`server/README.md` → *WebSockets*).
* **Element upstream clients** — a plugin or module declares `upstreams` in `include.json` and
  calls `this.httpClient()` / `this.socketClient()`; the client is bound to the element's auth
  context and the context is declared for it. `HttpClient.forContext` / `SocketClient.forContext`
  do the same outside an element (`src/HTTP_CLIENT.md` §0).
* **`npm run net-audit`** — fails the build on native `fetch` / `XMLHttpRequest` / `WebSocket` in
  browser code and on unguarded `fetch` / `WebSocket` in server code. Tile sources, the library
  fetch adapter and the session relay no longer fall back to the native `fetch`: without a
  per-source client they use the application's client, and without any client the request fails.
  Vega charts in menu pages load same-origin data only, and no remote data in secure mode.
* **Live dictation preview** — provisional text while the user is still speaking
  (`speech-to-text` `realtime.enabled`, off by default; needs `chat-openai`). The transcript is
  unchanged; consumers get `onLiveText` / `transcription-live` and the chat event `voice-partial`.
* **Batched WSI-Service tiles** — tiles of layers on the same WSI-Service load in one
  `/v3/files/batch/` request (any slide, level and position) instead of one request per layer and
  tile; each overlay stays its own layer. Services without the endpoint fall back after the first 404
  (`modules/rationai-wsi-tile-source/README.md` → *Tile batching*).

**Breaking changes**:

* Env fragments renamed or split: `demo/annotations-gl` → `annotations/gl`,
  `demo/annotations-pathology` → `annotations/fabric` + `annotations/quickdraw-keys` +
  `annotations/comments-global` + `pathology/foundation`, `chat/medgemma-vision` → `vision/medgemma`;
  new `tools/sam-segment`, `voice/chat-provider`. Removed: `chat/off`, `chat/all-providers`,
  `chat/byok`, `chat/standalone-optional` and the presets `synthetic`, `roles-dev-chat-cerit`,
  `roles-dev-vision`.
* The CERIT chat fragment is now `chat/openai-compatible`: rename `CERIT_API_KEY` / `CERIT_BASE_URL`
  in `env/.env` to `OPENAI_COMPATIBLE_API_KEY` / `OPENAI_COMPATIBLE_BASE_URL`.

**Bugfixes**:

* Measurements (both engines): an annotation over the slide edge no longer counts the backdrop as
  data (`renderRegionPixels({transparent})`; a coverage row says how much was measured); a cached
  number is shown only for the settings, shape and rendering it was measured with; crossing
  outlines are at distance 0; open shapes are not filled; refusals stay visible with their reason;
  scripting returns the call's own result and leaves the panel's settings alone. New measurement
  inspector (sampled render, mask, threshold, objects, histogram, overlay on the slide) and
  `modules/annotation-measurements/TESTING.md`.
* Storage: an update or delete queued behind a refused create is dropped (`io:dropped`) instead of
  leaving an item that can be neither saved nor deleted.
* Split slides: every background item is awaited before the split view opens; split errors reach
  the user.
* Measurements work in a rotated or flipped view; region links land on the right spot in a flipped
  viewport.


### 3.3.2

Usage and failure telemetry, and stricter MLflow session targets.

**Features**:

* **Telemetry** (`modules/telemetry`, experimental) — counts what is used and what fails (tiles,
  errors, failed sources and plugins, IO refusals, boot and slide-open times, shortcut / action /
  plugin usage), aggregates it in the browser and ships one small batch per interval through the
  client logging forwarder. A `format: "otlp"` log stream exports it to any OpenTelemetry backend.
  Off unless the deployment loads it (env fragment `telemetry/otlp`); users can opt out
  (`setUserOptOut`). Other elements report through `singletonModule("telemetry")?.count(...)` /
  `observe(...)` — attribute values must be categorical, never file names or patient identifiers.
* **Logging** — `APPLICATION_CONTEXT.logging.forwardLimits()` reports the current per-record and
  per-batch forwarding caps. Records queued while a batch is in flight are still sent when the page
  is hidden.
* **MLflow** — `allowUnsafeTargetPlaceholders` lets an operator allow `{slideName}`, `{resourceName}`,
  `{itemId}` or `{ext}` in session-chosen targets, at deployment level or on a single binding.
  Potentially unsafe; see the module README.

**Fixes**:

* The annotations toolbar "Mode options" panel has a width again.
* OTLP metric data points no longer carry the principal, client session or pid, which made every
  page load its own series; negative counter values are not exported as monotonic sums.
* Metric records sent from the browser are validated against their own schema on the server, so a
  lowered `logging.redact.maxItems` / `maxDepth` no longer truncates them silently.

**Breaking changes**:

* MLflow: a binding inherits the deployment's `allowUnsafeTargetPlaceholders`; set `[]` on the
  binding to refuse such targets there. A session target is checked for syntax when set, and each
  write decides with its own binding's config. `{direction}` cannot be allowed.


### 3.3.1

Unsaved-work tracking, storage that copes with large annotation sets, and saved annotation layers.

**Features**:

* **Unsaved changes** — the viewer knows which slides hold work that is not stored yet: Save is
  highlighted and leaving the page asks first. Plugins mark edits with `this.io.markDirty(viewer)`.
* **Saving data** — changes of any size reach the storage, sent in groups where the destination
  supports it (`createMany` / `updateMany` / `deleteMany`); the same slide open in several viewports
  is handled as one document (`ctx.viewportId`, `IO_PIPELINE.viewerFor(ctx)`).
* **Annotation layers** — layers are saved and restored with their names and order; click a layer to
  draw into it, select all with `Ctrl+A`, move a selection to a layer at once. Deployments whose
  storage cannot keep layers turn them off (`layers: false`).
* **Annotation classes** — one class picker in the side panel and the toolbar; `1`–`9` pick a class,
  `Shift+1`–`9` assign it to the selection.
* **Annotation tools** — magic wand works by strokes (drag to add, right-drag to remove); locked
  annotations can be drawn over and unlocked from their toolbar; a double-click is one action.
  Annotation modes provide their options as components (`customControls()`).
* **Viewport sync** — a synced viewport can be paused, adjusted and resumed with the new alignment;
  `Alt+L` links, `Alt+P` pauses.
* **Notifications** — a message can be shown inside the viewport it concerns (`Dialogs.forViewer`).
* **Auth** — `APPLICATION_CONTEXT.auth` raises `auth-settled` / `auth-changed` events.
* **Logging** — logs can be exported as OpenTelemetry (`format: "otlp"`).

**Breaking changes**:

* The leave-page prompt is on by default; `bypassCloseConfirmation: true` turns it off.
* `APPLICATION_CONTEXT.setDirty()` and `APPLICATION_CONTEXT.__cache.dirty` are deprecated (still work through
  the IO pipeline, warn once).
* Security: text given to menus, tabs, the status bar and `DropDown` titles is shown as text, and HTML
  strings given to panels and windows are sanitized — form controls, inline handlers, `style` and `id` are
  removed, and a `core.ui` warning names the caller once. Pass nodes or UI components instead
  (`ui/classes/README.md`). Annotation modes: `customHtml()` is removed, use `customControls()`.
* Removed internals that now warn once and do nothing (one release): the annotations plugin's
  `updatePresetsMouseButtons` (refreshes the class picker), `getPresetControlHTML`, `getMissingPresetHTML`,
  `RightSideMenuVisibleControls`; `DropDown.init` / `_toggle`; viewport sync `__ui`. Its `points` /
  `transforms` are read-only snapshots.
* Annotation records carry `layer: {id, name, position}` instead of `layerID` (still read on import),
  and one-by-one annotation storage receives `{layer}` updates.
* Scripting: zero-size annotations are not created — `createAnnotation()` throws for one,
  `createAnnotations()` leaves them out of the returned array; `createAnnotations(inputs, {report: true})`
  says which were skipped.
* `PolygonUtilities.simplify(points, imagePixelOnScreen, highestQuality)` takes the on-screen pixel size;
  the old `simplify(points, highestQuality)` still works with the focused viewer and warns once.
* GitHub / MLflow storage error codes are the bare HTTP status, or `W_IO_HTTP_NETWORK` for no answer.
* New default shortcuts `1`–`9`, `Shift+1`–`9`, `Ctrl+A`, `Alt+L`, `Alt+P`; all can be remapped.

**Bugfixes**:

* Storage: unanswered items are no longer counted as saved; discarded changes are not replayed after
  a reload; retries re-send only what failed.
* Recorder step edits are saved, and Export exports the recordings.
* EMPAIA: a failed annotation query is reported instead of looking like an empty slide.
* GitHub / MLflow: a timeout is reported as a network failure, not as "HTTP 500".
* Annotations no longer turn blocky when large, zoomed in or rotated; class and layer selection fixes.
* Viewport sync calibration and alignment fixes.
* Notifications no longer block clicks around the message.
* File browser slide listing (HTTP 422) and navigation tracker trail fixes.
* `npm run up` picker crash on an unset variable.


### 3.3.0

**Features**:

* **MLflow storage** — a session can choose the experiment, run and file its data goes to, if the
  deployment allows it (`params.ioSinks.mlflow.target`).
* **Per-sink session settings** — a `params.ioSinks.<id>` entry may be an object
  (`{enabled, ...settings}`) that the sink reads with `IO_PIPELINE.sessionSinkConfig(id)`;
  honoured only for sinks the deployment marks `sessionControllable`.
* **Slide placeholders** — `{slideHash}` / `{slideName}` in IO path templates name stored data by slide.
  `{slideHash}` is keyed by the operator secret `ENV.client.io.slideHashKey` and refuses without it;
  MLflow session targets reject `{slideName}` and any unknown placeholder.
* **`npm run up` without an image server** — the `default` preset, and every preset not named after an
  external system, now runs on a slide generated on first start. The former default is the `wsi-service`
  preset; `data/wsi-service` remains a layer you add on purpose.
* **`npm run up` picker** — start from a preset (Enter takes `default`) and keep layering data, login,
  assistant and other choices on top until done; it can also set up several named deployments in one go
  (`--deployment <id>=<layers>` on the command line). A fragment named after a preset replaces the
  preset's choice of the same kind: `npm run up -- default chat/byok`.
* **`npm run up` environment report** — before the server starts it lists every variable the chosen
  configuration reads, whether you set it or a default applies, what it is for, and any setup a layer needs.
* **Data formats** — one registry for import/export formats (`IO_PIPELINE.formats`). Any plugin or module
  can add a format for data it does not own, and convert without going through a save.
* **Formats per destination** — a storage sink says which format it takes, or a binding pins one, and one
  save serves each destination in its own format. File names and types follow the format. A sink that
  stores any format (GitHub, MLflow, HTTP) takes a `formats` option in its own config; unpinned, it stores
  the owner's configured default, never the user's download choice.
* **Annotations** — formats are detected from file content as well as file name; DICOM SR can be imported
  from a file; format options keep their values. `OSDAnnotations.Convertor` is deprecated but still works.
* **Focal planes with Ctrl + wheel** — Ctrl (⌘ on macOS) + wheel steps through focal planes, the same
  modifier that rotates with Ctrl + drag; Alt + wheel keeps working. Both can be remapped in the Keymap
  panel. A trackpad pinch still zooms.
* **Embedded viewers: click to use the wheel** — `scrollRequiresClick` (former `scrollRequiresCtrl`,
  still honoured; env variable `XOPAT_SCROLL_REQUIRES_CLICK`) lets the wheel scroll the host page until
  the viewer is clicked, instead of requiring Ctrl to zoom, so Ctrl + wheel means the same everywhere.
* **Focal-plane ruler** — slides with several focal planes get a ruler along the bottom of the viewport
  (drag, click, scroll, arrow keys). It replaces the slider in the navigator panel, so it stays available
  with the navigator closed and on phones, and shows the plane label or depth in µm when the slide has one.
* **Navigator quick adjustments** — the sliders open in a pop-over under the navigator and no longer
  resize it or push the panels below. It stays open while you pan and zoom the slide.
* **Un-docked global menu** — it opens with a click on the edge rail, `Alt+M` or a pinned quick action,
  and closes on Escape, a click on the slide, or shortly after the pointer leaves it. It no longer opens
  on hover or by itself while the viewer loads, and its edge rail is visually distinct from the viewer side menu.

**Bugfixes**:

* Fullscreen menu navigation: the selected entry now reaches the page it opens, and long entry names are
  capped and ellipsised instead of stretching the sidebar.
* A long slide name in the navigator header pushed its buttons out of view.
* The un-docked global menu's edge rail overlapped the side menu of the rightmost viewer.
* The un-docked global menu closed while the pointer was on one of its own dropdowns.
* Picking a format in the annotations download dialog no longer changes what storage sinks receive.
* Restoring annotations on slide change could wipe them when a second sink had nothing stored.
* The built-in HTTP storage never retried a failed request, and overwrote one document for every viewer
  and slide (its default address now includes the viewer and slide). **Breaking:** per-viewer and per-slide
  data now lives at `/bundles/{ownerId}/{key}`; set `bundlePath: "/bundles/{ownerId}"` in the sink's
  config to keep reading the old single document. Item creation is never retried (it could store an item
  twice), and the sink's own client no longer retries on top of the retry wrapper. Path template values
  are percent-encoded instead of rewritten, so ids such as `a:1` and `a_1` stay distinct, and
  `{slideHash}` / `{slideName}` resolve in its templates.
* Binary data downloaded as a file contained the text `[object Object]`.
* EMPAIA: regions of interest saved in bulk lost their ROI flag; a failed save could leave or repeat a record.
  Editing, undoing or deleting a stored annotation could lose it, duplicate it or leave it undeletable.
* Stored data that cannot be read (storage outage) is no longer treated as "nothing stored": saving for that
  slide is paused, with a Retry, instead of overwriting what was never loaded.
* Chat: one unsupported attachment no longer switches a model to non-streamed replies for good.
* Viewport sync state survives a scalebar rebuild (reset, reload).

**Security / maintenance**:

* Dependencies: `npm audit` is clean. `dcmjs` 0.30 → 0.52.3 (DICOM SR files are written byte-identically
  and read the same as before); `undici` and `zod`, used by the server-side chat providers, are on patched
  versions; overrides added for `adm-zip`, `uuid`, `sharp` and `glob` where the package that depends on
  them has not updated yet.
* npm 12 install scripts: `allowScripts` in `package.json` approves `esbuild` and denies the rest. The
  legacy Cypress suite needs its binary installed by hand (`npx cypress install`).
* Core bundles target ES2020 (was ES2019), which removes the BigInt build warnings.
* Docker: Node 24.22.3 (security release of 2026-11-10); the PHP image moved from Ubuntu 22.04 (PHP 8.1,
  no longer receiving security fixes) to 24.04 (PHP 8.3).
* Security fix in MLflow run lookup: run names can no longer alter the search query.
* Security fixes in scripting (internal helpers were callable by scripts, skipping consent, masking and
  review), in chat attachments (**breaking:** a remote URL is no longer fetched by the server; attachments
  must be inline data) and in the exported HTML session file.
* Pathology assistant: consent is asked for the model that actually receives the slide, and asked again
  when another one is named. `strictDefaultDrivers` refuses to fall back when the configured model is absent.
* MLflow: `strictSessionTarget` requires `runAllow` / `artifactPathPrefix` before a session may name a run
  or a file; `artifactPathPrefix` now matches whole path segments.


### 3.2.1

One server for many deployments, custom look and feel, and an assistant that knows the user interface.

**Features**:

* **Deployments** — one server can host several named configurations, selected per session, with
  server state isolated between them by default.
* **Theming** — deployments can ship their own themes and styles without changing the core.
* **Assistant** — new scripting API lets the assistant explore, open, highlight and invoke the UI;
  plugins and modules now describe their own scripting hints for it.
* **Annotations** — annotations can be styled by custom state (e.g. "processing") and the style
  persists across selection changes; mark as private is available in the annotation list menu.
* **Visualization** — editing layers no longer reloads the viewer; sources still in use are kept;
  filtering for fluorescence data; latest renderer with modular shaders.
* **Viewer controls** — plugins can add their own buttons to each viewer.

**Bugfixes**:

* The viewer now waits for a started login redirect instead of sending slide requests from a page
  that is being left.
* Security fixes in the visualization controls and the embedded (iframe) integration.
* More reliable visualization opening and clearer error reporting.
* Cached sessions and saved drafts stay with the deployment they belong to.
* Annotation selection and slide switcher layout fixes.
* Smaller Node Docker image.


### 3.1.2

Easier deployment, faster loading, and more control over annotations and saved data.

**Features**:

* **Packaging** — new standalone build tooling; server code in plugins/modules can use modern imports.
* **Performance** — server compresses assets and the viewer page; smaller logo.
* **Saving data** — storage destinations can be turned on/off per session, if the deployment allows it.
* **Logging** — logs can include attached files (off by default).
* **Annotations** — clearer locking: user locks vs. read-only annotations from analyses; lock/unlock
  from the annotation list; translated context menus.
* **Voice** — more reliable speech detection, faster first start.
* **Slides** — simpler authenticated slide sources; credentials are never sent to other servers
  unless configured.
* **Defaults** — standalone setup ships only stable plugins.

**Bugfixes**:

* Annotation lock and private-annotation export fixes.
* Voice start timing fix.
* Docker images updated for security fixes.
* Questionnaire plugin renamed; docs fixes.


### 3.1.1

Improvements across dictation, reporting, measurements, UI, rendering, web-tiff and security, with
broad fixes to speech-to-text reliability, session handling, storage, annotations and image data.

**Features**:

* **Chat & voice** — multilingual dictation with automatic language detection, Silero VAD, improved
  transcription prompts, transcript review/correction, and more reliable speech handling.
* **Reporting** — optional resume of earlier dictations, faster transcript-only sessions, and
  persistent provider/session recovery across server restarts.
* **Measurements** — tissue-mask derivation and tissue-ratio measurements from the panel, context menu
  and scripting, with improved mask selection, sampling and measurement UI.
* **UI** — appearance controls, configurable side-menu state, more compact context menus and
  improved transcript suggestions.
* **Rendering & data** — multichannel OME-TIFF and sparse/non-square MVT support, preview injection,
  and improved overlay scaling.
* **Security & tooling** — safer custom-page rendering and sanitization, plus new visualization and
  web-tiff integration improvements.

**Bugfixes**:

* **Chat & voice** — fixed transcription prompting, duplicate flushes, correction/lexicon handling,
  silent speech loss, VAD, archive and session recovery issues.
* **Proxy & storage** — fixed image-service proxy paths and trailing slashes; chat sessions now restore
  correctly without persisting secrets.
* **Annotations & UI** — fixed creation-helper interaction, mode switching, translation interpolation,
  menu layout and side-menu state handling.
* **Rendering & data** — fixed multichannel and JPEG/YCbCr TIFF handling, MVT positioning, preview
  integration, overlay rendering and single-tile failure detection.
* **Menus & security** — fixed custom/menu-page rendering, sanitizer upgrades and viewer-menu XSS paths.
* **Web-tiff** — re-vendored upstream fixes and added runtime bundle version reporting.


### 3.1.0

Hardening and infrastructure release. The headline items are a server-side storage and logging
architecture (bounded, operator-routable, cluster-aware), a single test runner covering core,
plugins and modules, a new WebAssembly TIFF reader, SAML and HTTP-Basic authentication, and a
broad pass over the Node server's security posture.

**Features**:

* **Server infrastructure** — pluggable `kv` / `log` / `blob` storage with `memory` / `file` /
  `tiered` drivers, retention policy and a secret gate (`server/STORAGE.md`); one bounded
  LRU/TTL cache engine replacing seven hand-rolled `Map`s; a logging broker with per-channel
  levels, redaction and a gated `sensitive` path (`server/LOGGING.md`); documented environment
  and secret handling (`server/ENVIRONMENT.md`); `XOPAT_SERVER.isDevMode(ctx)` as the canonical
  dev gate; multi-process deployment via `cluster-index.js` and `XOPAT_WORKERS`, with a
  `/ready` endpoint, graceful SIGTERM/SIGINT drain and deployment-wide budgets.
* **Testing** — one Playwright-based runner for core client, core server, plugins and modules,
  including elements linked in from their own repositories. Deployment differences (`secureMode`,
  `production`) are projects rather than flags; a synthetic DeepZoom slide removes the dependency
  on real WSI data; legacy suites run unmodified through an adapter (`test/README.md`).
* **Tile sources & rendering** — new `webtiff` module (libtiff, zlib-ng, libjpeg-turbo, libwebp
  and zstd compiled to WebAssembly, with a decode worker pool); GeoTIFF data rendering; DICOM
  segmentation and parametric-map overlays; float16 GPU rendering; a live render-debug panel;
  off-screen region rendering for scripting.
* **Authentication** — SAML support (`modules/saml-auth`); an HTTP Basic broker
  (`modules/basic-auth`); OIDC unified behind the core auth broker with contexts auto-declared
  from config; late context discovery so boot no longer races the login; degraded-session support.
* **Chat & voice** — an OpenAI provider; providers referenceable by id from config instead of
  generated ids; server-side conversation storage; stronger guardrails when a model narrates
  without executing; provider discovery suppressed when no API key is set; dictation captions and
  batched audio capture; a configurable default transcription model.
* **UI** — a reusable `Autocomplete` component (replacing the vendored BVSelect) and a
  `SuggestionEditor`; `AppBar.Actions` plus pinnable quick actions; a `MainLayout` with an overlay
  global menu; a `"…"` configuration overflow for menus; a keymap panel; explorer search and
  navigation improvements; mobile toolbar dropdown integration.
* **EMPAIA workbench** — analyses moved out of the fullscreen plugin menu into a dockable
  **Tools → Analyses** window with search, status/time filtering and a running-job app-bar badge.
  One eye per analysis now governs everything that run produced — annotations, pixel maps and
  scalar values alike — with *solo* and *hide all*, the newest completed run shown by default.
  Job state and output visibility became per-slide in `empaia-workbench`, and output is painted
  into the viewport actually showing the slide rather than the focused one.
* **Annotations & plugins** — read-only annotation support and a disposal API; preset API keyed by
  name; a comment indicator on annotations that carry one; questionnaire answers persisted through
  the IO pipeline; slide-info visited-slide tracking and improved switching; viewport registration
  (image alignment) running in a worker.
* **Core** — a request scheduler with a background lane so tile traffic never starves; z-depth
  fetch and sync generalization; explicit tile-source selection from a session; rotation via a
  modifier key; auto navigator sync; per-ENV session isolation; `npm run storage-audit`, and
  `i18n-audit` extended to plugins and modules.
* **Chat on AI SDK 7** — core `ai`, `@ai-sdk/provider` and every provider plugin moved onto one
  release line (system prompt as `instructions`, `file` content parts, the renamed stream/usage
  surfaces). Provider packages must now match core's specification major: the rule is documented
  in `modules/vercel-ai-chat-sdk/README.md`, enforced per model at runtime
  (`assertLanguageModelCompatible`) and per manifest in a unit test, because a mixed line installs
  cleanly and only fails once a user sends a turn.

**Bugfixes**:

* **Server security** — static file serving now resolves against an allowlist of roots instead of
  "any path that exists" (`env/env.json`, the storage root and `*.server.*` sources were reachable
  anonymously); every interpolation into an inline `<script>` goes through `jsonForScript()`, so a
  reflected `</script>` in the POST body can no longer execute on the viewer's origin; baseline
  security headers (`nosniff`, referrer policy, framing) with a `frameAncestors` allowlist for
  embedded deployments; `/dev_setup` and `/scheme*` gated behind dev mode or an explicit opt-in;
  the proxy forwards an allowlist of request headers (it previously handed the browser's `Cookie`,
  `Authorization` and CSRF token to third parties), strips `Set-Cookie` from upstream responses,
  follows redirects itself so operator credentials are dropped off-origin, and streams instead of
  buffering; constant-time CSRF and JWT-signature comparison; a configured JWT `issuer`/`audience`
  is now a requirement rather than a hint, and a token without `exp` is refused by default; request
  bodies are capped on every route; unhandled errors return a correlation id instead of the
  exception text. The same hardening was applied to the PHP renderer, which had none of it.
* **SSRF guard** — classified upstream errors with host-free public messages, a response-size
  ceiling, working timeouts (the old code silently dropped the timeout whenever the caller also
  passed a signal), and an operator allowlist (`XOPAT_SSRF_ALLOWED_HOSTS` / `_CIDRS`) for trusted
  internal backends that never relaxes the redirect or DNS-rebinding protections. The three modules
  that broker credentials (`saml-auth`, `oidc-server-ts`, `oidc-client-ts`) now fail closed when the
  guard is unavailable instead of falling back to a bare `fetch`; the check is at request time, so a
  deployment that configures no identity provider is unaffected.
* **Sessions** — split into a shareable identity half and a memory-only secret half, so a
  clustered deployment stops losing sessions at random; per-request writes merge instead of
  clobbering a concurrent login's state; expiry now notifies owners on every path, so per-session
  data (chat transcripts, BYOK keys) is purged rather than orphaned.
* **IO pipeline** — simplified, with hardening for the case where the server refuses a write;
  hydration guard against a double `importBundle` at boot; revert-on-refusal by default.
* **Rendering & data** — DICOM decode-path and concurrency performance, pixel handling, and ICC
  correction for every tile type; flex-renderer initialization crashes; deferred preview rendering;
  faulty tile-source initialization no longer takes the viewer down; scalebar re-render cost.
* **UI** — explorer paging no longer corrupts its own page cache (paging back re-rendered the
  wrong page, and slide prev/next inherited it); the autocomplete no longer discards the first
  character typed into a closed control; toggling a quick-action pin in Settings no longer rebuilds
  the list under the checkbox being clicked, which stole focus and reset the scroll position on
  every toggle; the global-menu edge rail updates its tooltip again; right-side menu header layout.
* **Robustness** — a crashed registration worker is now discarded instead of being handed back to
  the next caller, where its requests never settled and disposal refused to run; a malformed
  "Extra headers JSON" provider field is reported and skipped rather than surfacing as a 500; a
  DICOM palette descriptor with a bad entry count degrades to the grayscale path instead of
  painting black; auth diagnostics moved onto the `core.auth` logging channel; worker close and
  annotation-settle failures are logged rather than swallowed.
* **Server module bundler** — a plugin/module `*.server.ts` whose bundle failed to import used to
  report as `RPC_UNKNOWN_METHOD` on every one of its methods; two causes are fixed. CommonJS
  dependencies now get a real `require` in the ESM bundle (esbuild's shim otherwise throws
  `Dynamic require of "path" is not supported` at module scope), and the build cache is keyed on
  the toolchain and installed-dependency identity as well as source mtime — an `npm install`
  changes no `*.server.ts` mtime, so unedited elements silently kept running bundles with the
  previous major of a shared library inlined. Abandoned `.tmp-*` build directories are also swept
  now (`fs.rmSync({recursive})` silently no-ops on some Windows setups).
* **Misc** — `syncSessionToUrl` made fail-safe; `HttpClient` retries only when it can help and
  keeps per-slide contexts; safe file operations on the server; `env/` excluded from Docker build
  context so deployment secrets are not baked into image layers.

### 3.0.0

First stable v3 release (promoting `3.0.0-beta.1`). Focus areas since the beta: the AI chat
stack (streaming, voice, BYOK, security), a new pathology exploration API, annotation UX, and
rendering/loading robustness.

**Features**:

* **Chat & AI** — streaming RPC and a faster, more stable chat interface; voice input integration
  with hands-free controls and quicker speech recognition; bring-your-own-key (BYOK) provider
  secrets; a configurable default provider with consent remembering; region hotlinks in chat;
  friendly progress feedback during LLM computation; MedGemma integration; an experimental
  chat-based tester; by-default injection of basic viewer-context summary.
* **Pathology** — hierarchical pathology exploration API; generalized MLflow API + IO sink; a
  general slide-labelling plugin; sensitive-patient API support.
* **Scripting** — progress reporting and partial results; multi-viewport scripting; recorder
  scripting and importing; pathology scripting; magnification control.
* **Annotations** — replaced the ruler with a line tool; quick annotation-draw shortcuts;
  polyline works as a polygon in creation style; general UX polish.
* **Rendering & navigation** — synthetic preview image level for incomplete pyramids; z-stack
  (focal-plane) support promoted from the time-series shader to the core; base slide
  virtualization; scroll snapping to zoom levels; reverse scroll; joystick navigation mode.
* **Core** — central shortcut manager (hotkeys plugin removed); viewer virtual aliases; network
  status detection; branding configuration; global menu hover/overlay; do-not-ask-again API;
  streamlined auth configuration and integration API (legacy `oidc-auth` plugin removed);
  bundled third-party license notices; i18n audit script and localization detection.

**Bugfixes**:

* **Chat & voice** — security hardening (chat requires an active session); whisperer/speech
  transcription flexibility, stabilization, and WASM bugfixes; recorder listing; better global
  handling of uncaught errors; more robust chat request/error recovery.
* **Annotations** — border-width rendering and border updates; arrow cut/paste, arrow tool and
  factory stability; angle-arc rendering; polyline/polygon creation and viewport crop; IndexedDB
  serializers and hardened persistence; sink-API deletion propagation; toolbar UI/UX; HTML
  sanitization.
* **Rendering & data** — flex-renderer GeoJSON color parsing; DICOM integration and ICC usage;
  rationai-tile-source tile-size fix; bad-data viewer opening and slide-info behavior; playground
  duplicating shader entries.
* **Loading & build** — production bundling, asset inclusion, minification file serving, and
  handling of failed transpilation/minification; more stable core loading of modules and plugins
  with more metadata support; session env check on cached data.
* **Misc** — questionnaire fixed (now working); measurements plugin; explorer listing; renamed
  the security flag to `secureMode`; dialogs render safe HTML; translation and auth-context fixes;
  strengthened sanitization.

### 3.0.0-beta.1

xOpat v3 is a near-complete rewrite and is **partially backward-compatible with v2** —
but your old modules and plugins should be ported to the new APIs, especially the life-cycle timings
and multi-viewport support. The high-level changes are:

* **New rendering engine** — the WebGL `flex-renderer`, requiring OpenSeadragon v6.
* **Multi-viewport core** — a `VIEWER_MANAGER` can run several viewers on one page; most core events changed accordingly.
* **New UI system** — Van.js + DaisyUI components; Primer CSS, Material icons, and Bootstrap are deprecated.
* **Generic IO pipeline** — unified, pluggable persistence for sessions, annotations, and per-element state.
* **Server RPC & proxy auth** — server-side plugin/module methods and secured upstream proxying (Node; the PHP server supports the proxy).

And more, mostly new approach to most of the functionality to enable reusable functionality and providers,
consumed by generic users - pluggable and extendable. Check out the documentation!

---------------

### 2.3.1
**Features**: author annotation distinction.

**Bugfixes**: php image includes UI folder.

### 2.3.0

**Features**: added a way to set preferred annotation preset IDs for the GUI. Support for
annotation modes private and locked. Support for annotation comments. Implementation of ICC profiles.
Guidelines for WASM usage.
Annotation features: private / locked modes, comments support. Support for copy/move/delete
on right click.

**Bugfixes**: Fixed mjs module loading on servers.

**V3 Pull**: We are slowly adding code from v3 development that does not 
influence the v2 functionality, but allow using v3 features - UI and dev scripts.

### 2.2.2

**Bugfixes**: Fixed annotation visuals for point, line. Fix annotations rest IO, fix logics with refreshing token,
more robust behavior. Better behavior of tutorials. Better points rendering.

**Features**: annotation reconstruction from point array new API. Useful for convertors.
Using 'Unknown', non-exported annotation preset instead of creating new. Configurable data snapshots.

### 2.2.1
**Bugfixes**: faster zooming constant, disabled dynamic speed adjustment.

**Features**: experimental module & plugin sam-segmentation.

### 2.2.0
**NEW UI SYSTEM**. The UI now supports component system using Van.js library. A lightweight
way of re-using defined components, supported newly by tailwind css. The ui will be further
separated from the viewer core in the future. UI Components are not yet integrated, but the CSS Styles are.
There might be slight disturbances on collision of button / theme styling.

**Features:** new UI component system & developer UI tools. Server support for .mjs files - 
support for native JS modules. New annotation tool for multipolygons, new viewport segmentation
annotation tool. New event reacting on visualization rendering setting change.

**Bugfixes:** improved behavior for touchpad zooming.

### 2.1.1
**Features:** standalone wsi tile source module. Edge navigation optional.

**Bugfixes:** OIDC module popup method - await login.
Use session storage to store xOpat sessions as well.
Fixed scalebar magnification estimates. Annotations IO bugfixes.
Extend await event support.

### 2.1.0
**Features:** new system for module/plugin building, improvements of annotation listing features,
support for generic annotation visual style changes.

**Maintenance:** removed outdated plugins.

**Bugfixes:** plugins use also Cache API, annotation visuals updated also with history.
Fix oidc login with events.

### 2.0.4
**Features:** vertical magnification slider, allow 2x artificial zoom, annotation areas.

**Bugfixes:** OIDC module, magic wand annotation tool, stacktrace capture.

### 2.0.3
Bugifxes on annotations. Update font + change default weight. More
events propagated to modes (and recursively factories) to control.

### 2.0.2
New annotation features (edge mouse navigation, undo on manual creation steps, left click works
in navigation mode regardless of left mouse preset, ...). Fix PHP parsing: avoid converting
objects to arrays.

### 2.0.1
Improved annotations & bugfixes with storage API.

### 2.0.0
The version 2 brings:
* new UI features
  * servers: php & node & static
  * docker builds for php server
  * unified data & metadata storage logics
  * unified session config parsing
  * user interface: loading, events, bugfixes
  * maintenance & refactoring
* new modules & plugins
  * oAuth2 login capabilities
  * support for integration with Empaia WBS
  * YouTrack feedback form
  * pollyjs for traffic interception
