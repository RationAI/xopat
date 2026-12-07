// ── Generic IO/persistence pipeline types — ambient, visible in all files ───
// Canonical reference: src/IO_PIPELINE.md
//
// The pipeline lets modules/plugins declare what kinds of IO they support
// (bundle-level export/import, per-element CRUD), and lets administrators
// bind those capabilities to sinks (file download, HTTP, custom).
//
// Vocabulary: a *sink* is the runtime object that performs IO (writeBundle,
// readBundle, create/read/update/delete). Modules/plugins register their
// own sinks via `IO_PIPELINE.registerSink(...)`; admins route capabilities
// to sinks via `ENV.client.io.bindings`. Per-deployment overrides for a
// sink's options live in `ENV.client.io.sinkOverrides[sinkId]` and are
// merged by the *module* with its own defaults — the pipeline never
// composes sink options for the module.

/**
 * Direction of a single IO operation.
 *  - `export` / `import`     — whole-bundle traffic
 *  - `create` / `read` / `update` / `delete` / `list` — per-element CRUD
 *  - `pre-create` / `pre-update` / `pre-delete` — guard (pre-action) phase;
 *    runs before the corresponding CRUD direction so external handlers can
 *    veto the operation. Owners use `IOResource.create/update/delete` (which
 *    runs guards then dispatches) or call `IOResource.canCreate/…` for the
 *    guard-only check.
 *  - `pre-export` / `pre-import` / `pre-read` — the same veto phase for the
 *    directions that used to have none. `pre-export` runs before the owner's
 *    `exportBundle` hook is even called, `pre-import` before `importBundle`,
 *    `pre-read` before any sink read/query. This is what lets the rights layer
 *    gate bundle and read traffic centrally: a refusal happens before a payload
 *    is produced or a destination is contacted, so **sinks never implement
 *    authorization themselves**.
 *  - `kv-get` / `kv-set` / `kv-delete` / `kv-clear` / `kv-keys` — key/value store
 */
type IODirection =
    | "export"
    | "import"
    | "create"
    | "read"
    | "update"
    | "delete"
    | "query"
    | "pre-create"
    | "pre-update"
    | "pre-delete"
    | "pre-export"
    | "pre-import"
    | "pre-read"
    | "kv-get"
    | "kv-set"
    | "kv-delete"
    | "kv-clear"
    | "kv-keys";

/**
 * Kinds of capability a module/plugin can declare.
 *  - `bundle` — whole-set export/import (e.g. all annotations + presets at once)
 *  - `crud`   — per-element create/read/update/delete
 *  - `kv`     — namespaced key/value storage (replaces XOpatStorage.Cache/Cookies/Data;
 *               capability id convention is `kv:<namespace>` e.g. `kv:cache`,
 *               `kv:cookies`, `kv:data`, `kv:session` or any custom name)
 */
type IOCapabilityKind = "bundle" | "crud" | "kv";

/**
 * A capability declared by an owner. Owner = a plugin, a module, or "core".
 *
 *  - `id`     stable identifier, e.g. `"bundle-export"`, `"crud:annotation"`.
 *             For CRUD, the convention `"crud:<resourceName>"` lets the
 *             pipeline link the capability to a registered IOResource.
 *  - `kind`   `bundle` or `crud`.
 *  - `label`  optional human label for admin UIs / logs.
 *  - `schema` optional JSON Schema describing the payload shape.
 *  - `rights` controls rights/roles auto-derivation. See src/USER_ROLES.md.
 *             - `undefined` / `true` → derive (default allow) rights-capabilities
 *               and auto-register IO guards that refuse on deny. For `crud` this
 *               yields `<ownerId>.crud:<name>.create|update|delete` (and `.read`
 *               for future use). For `bundle` it yields `<ownerId>.bundle-*`.
 *               `kv` capabilities are NEVER auto-derived (transparent infra).
 *             - `false` → skip rights integration entirely for this capability.
 *             - object → fine-grained override.
 */
interface IOCapability {
    id: string;
    kind: IOCapabilityKind;
    label?: string;
    schema?: object;
    rights?: boolean | {
        /** Default state of derived rights-capabilities (default `"allow"`). */
        default?: "allow" | "deny";
        /** For `crud`: limit derivation to these directions (default all four). */
        directions?: Array<"create" | "read" | "update" | "delete">;
        /** Human-facing label propagated to all derived rights-capabilities. */
        label?: string;
    };
}

/**
 * Context passed through every IO call. Sinks inspect it to decide
 * how to route the payload; middleware can read/mutate `meta` freely.
 */
interface IOContext {
    direction: IODirection;
    capabilityId: string;
    /** Owner kind: "core", "plugin", or "module". */
    xoType: "core" | "plugin" | "module";
    /** Owner uid (the element's `uid`, or `"core"`). */
    ownerUid: string;
    /** Plugin/module id (for sinks keyed by id rather than uid). */
    ownerId: string;
    /** Set for CRUD; the resource collection name (e.g. `"annotation"`). */
    resourceName?: string;
    /** Set for read/update/delete; the item id within the resource. */
    itemId?: string;
    /**
     * Bundle key (legacy `exportKey`); empty string by default. For
     * `per-viewer-background` (or `all`) bundle dispatches the pipeline
     * composes this as `${viewerId}::${backgroundId}` so sinks that key
     * blob storage by `ctx.key` get a deterministic slot per slide.
     */
    key: string;
    /**
     * Set for viewer-scoped exports/imports. Despite the (legacy) name this is
     * SLIDE identity: the viewer's `uniqueId`, derived from the background id.
     * It names the DOCUMENT and is what `key` is built from — it does not name
     * a viewport, and two viewports showing the same slide share it.
     * `backgroundId` is the same axis. To get the viewer, call
     * `IO_PIPELINE.viewerFor(ctx)`.
     */
    viewerId?: string;
    /**
     * The viewport (`viewer.id`, e.g. `"osd-2"`) this dispatch addresses — the
     * only viewport identity in the context. Owners do not read it: they call
     * `IO_PIPELINE.viewerFor(ctx)`, which resolves it.
     *  - import: an owner that declares `perViewport` gets the document once
     *    for every viewport showing it, each call naming its viewport. Any
     *    other owner gets one delivery per document; the field then names the
     *    viewport the restore was triggered for, as information only.
     *  - export: a document is written once, from its primary viewport (the
     *    first one showing it); this names that viewport.
     * Unset only when the viewer is not known to the viewer manager. Never part
     * of `key`: slot ids do not survive a reload.
     */
    viewportId?: string;
    /**
     * Set for slide-scoped exports/imports (`bundleScope: "per-viewer-background"`
     * or `"all"`). Resolved via `UTILITIES.currentBackgroundIdFor(viewer)`
     * unless the caller passed an explicit `scope.backgroundId` (the
     * slide-change "flush before reset" / "restore after open" path used
     * by `viewer-open-pipeline`).
     */
    backgroundId?: string;
    /**
     * Which *route* the data is travelling on. Guards use it to answer two
     * independent questions rather than one conflated one — see
     * src/USER_ROLES.md "Two routes".
     *
     *  - `"sink"` (default) — a bound destination from `ENV.client.io.bindings`
     *    (`post-data`, `session-memory`, a remote store, …). Gated by the
     *    owner's own capabilities (`<ownerId>.bundle-export`, …).
     *  - `"local"` — the local-file escape hatch: the `file-download` last
     *    resort, the `file-upload` sink, and `IO_PIPELINE.importBundle` with a
     *    user-picked payload. Gated by the single core capability
     *    `core.io.local-file`, NOT by the owner's capabilities.
     *
     * The split is what makes "do not upload, but let me keep a copy"
     * expressible without inventing a per-owner destination axis. A guard that
     * ignores `route` sees every dispatch, exactly as before this field existed.
     */
    route?: "sink" | "local";
    /**
     * Who asked for this dispatch. Decides whether a refusal is worth
     * interrupting the user with.
     *
     *  - `"user"` (**default**) — the user did something: a gesture, a menu
     *    action, a file they picked. A refusal is an answer to them, and is
     *    surfaced through the notifier.
     *  - `"system"` — the pipeline's own orchestration: boot hydration, the
     *    restore after a slide opens, the flush of a slide being vacated. The
     *    user asked for none of it, so a refusal here raises `io:refused` and
     *    is logged, but never becomes a dialog.
     *
     * **Loud by default, on purpose.** A call site that forgets to declare
     * itself over-warns, which someone notices and fixes; a default of silence
     * would let a real refusal disappear, which nobody notices at all.
     */
    trigger?: "user" | "system";
    /**
     * The format this bundle travels in, when one is known.
     *
     * On export the pipeline resolves it per sink — a binding's `format`, else
     * the first registered format the sink says it takes (`IOSink.formats`) —
     * and calls `exportBundle` once per distinct format; `undefined` means "the
     * owner's own default". On import it is what the sink said it returned,
     * else the binding/sink format, else what `formats.detect` recognised.
     */
    format?: IOFormatDescriptor;
    /** Free-form metadata. On import it also carries what the sink returned as `IOResult.meta`. */
    meta: Record<string, unknown>;
}

/**
 * Result of any IO call. Either a success (optionally carrying a payload)
 * or a refusal with a reason. `userMessage` (when present) is what gets
 * surfaced via `Dialogs.show`; `reason` is what gets logged.
 */
type IOResult<T = unknown> =
    | {
          ok: true;
          payload?: T;
          /**
           * `readBundle` only: the format id of `payload`, when the sink knows
           * it (a sink that stores DICOM returns `"dicom"`). Reaches the owner
           * as `ctx.format`.
           */
          format?: string;
          /** `readBundle` only: decoder-side metadata, merged into the owner's `ctx.meta`. */
          meta?: Record<string, unknown>;
      }
    | {
          ok: false;
          refused: true;
          reason: string;
          userMessage?: string;
          code?: string;
          /**
           * Who the refusal was about. Optional and best-effort, but the only
           * way a caller can NAME what it could not persist: a flush pushes a
           * variable number of results per owner (0 when the hook returned
           * nothing, 1 on a veto, N across sinks, +1 on the local fallback),
           * so correlating by index is not possible. `IOContext` carries this
           * but stays local to the dispatch.
           */
          ownerId?: string;
          ownerUid?: string;
          capabilityId?: string;
      };

/**
 * Bundle payload envelope for owners whose state is BYTES, not JSON —
 * recordings, exported region images, anything already in a binary
 * container. An owner's `exportBundle` may return this instead of a string
 * or a plain object, and `importBundle` receives it back on the way in.
 *
 * Sinks that can store bytes natively (mlflow artifacts, github blobs) do so
 * without a JSON round-trip; sinks that cannot are free to refuse. Base64
 * inside a JSON bundle inflates by a third and reads as opaque in every
 * storage backend, which is why this exists as a first-class shape.
 */
interface IOBinaryPayload {
    bytes: Uint8Array | ArrayBuffer;
    /** MIME type recorded with the stored object. Default `application/octet-stream`. */
    contentType?: string;
    /** Extension a sink may append when it names the stored object. */
    fileExt?: string;
}

// ── formats ────────────────────────────────────────────────────────────────

/** A format's wire form: text, or bytes. */
type IOEncoded = string | Uint8Array | ArrayBuffer;

/** UI descriptor of one format option. `default` seeds the per-call value. */
interface IOFormatOptionDescriptor {
    /** Control kind (`"checkBox"`, `"select"`, `"numberInput"`, …) for a settings UI. */
    type: string;
    default?: unknown;
    [key: string]: unknown;
}

/** What a format's conversion call is told. */
interface IOFormatContext {
    /** Declared defaults overlaid with the caller's values. Per call — never stored on the format. */
    options: Record<string, unknown>;
    /** The dispatch this conversion serves, when the pipeline (or a sink) is the caller. */
    io?: IOContext;
    /**
     * Whatever the domain's owner hands its formats (the annotations module
     * passes the viewer's canvas wrapper). Optional: a format must also work
     * for a conversion that has no live view behind it.
     */
    context?: unknown;
    /** Name of the file the data came from, when decoding one. */
    fileName?: string;
}

interface IOFormatSniffHint {
    fileName?: string;
    contentType?: string;
    /** The data parsed as JSON, when it is JSON — so N formats do not parse it N times. */
    json?: unknown;
}

/**
 * A conversion between a domain's model and a wire representation.
 *
 * `domain` is the owner id of the data (`"annotations"`); the model is that
 * owner's plain in-memory shape. Register with `IO_PIPELINE.formats.register` —
 * from the owner or from anyone else. Every method is optional: a format may be
 * import-only, export-only, or item-level only.
 */
interface IOFormat<Model = any, Item = any> {
    domain: string;
    id: string;
    /** Resolved when shown, so it can be a translated string. */
    title: string | (() => string);
    description?: string | (() => string);
    /** File extensions, the first being the one written (`[".geojson", ".geo.json"]`). */
    extensions: string[];
    /** MIME type. Default `text/plain`, or `application/octet-stream` when `binary`. */
    contentType?: string;
    /** The wire form is bytes, not text. */
    binary?: boolean;
    /** Set when encoding loses information; the text says what. */
    lossy?: string | (() => string);
    options?: Record<string, IOFormatOptionDescriptor>;
    /** Domain-defined hints for the owner building the model (e.g. which properties to include). */
    traits?: Record<string, unknown>;
    /**
     * Which model of its domain this format speaks. Unset for formats written
     * before the domain's owner declared a model; a domain whose owner changed
     * its model installs a {@link IOFormatModelAdapter} that serves those
     * formats unchanged (see `formats.setModelAdapter`).
     */
    model?: string;

    /**
     * `undefined` means "this format has nothing to say for this context" (a
     * DICOM SR for a slide that is not DICOM) — the bundle is then simply not
     * part of the flush, which is different from throwing.
     */
    encode?(model: Model, fctx: IOFormatContext): IOEncoded | undefined | Promise<IOEncoded | undefined>;
    decode?(data: string | Uint8Array | ArrayBuffer, fctx: IOFormatContext): Model | Promise<Model>;
    /** One item ⇄ its wire shape, for per-item traffic and manual conversion. */
    encodeItem?(item: Item, fctx: IOFormatContext): unknown;
    decodeItem?(raw: unknown, fctx: IOFormatContext): Item | undefined;
    /** Confidence (0..1) that `data` is in this format. `0` is a definite no. */
    sniff?(data: string | Uint8Array | ArrayBuffer, hint: IOFormatSniffHint): number;
}

/** The format a dispatch travels in — `IOContext.format`. */
interface IOFormatDescriptor {
    domain: string;
    id: string;
    /** `false` when the id was named (by a binding, a sink, a stored tag) but nothing registered it. */
    registered: boolean;
    contentType: string;
    /** Without the leading dot; `""` when unknown. */
    fileExt: string;
    binary: boolean;
    /**
     * Option values set explicitly for this dispatch (the binding's
     * `formatOptions`), never the format's declared defaults — the registry
     * applies those at encode/decode, underneath whatever the owner passes.
     * An owner overlays these on its own (user-chosen) values, on export
     * and import alike.
     */
    options: Record<string, unknown>;
}

/**
 * Serves a domain's formats written against another model. Installed by the
 * domain's owner: a format whose `model` differs from `model` is stored as
 * `adapt(format)` — conversions wrapped around the original codec — so
 * formats other elements registered keep working when the owner's model changes.
 */
interface IOFormatModelAdapter {
    model: string;
    adapt(format: IOFormat): IOFormat;
}

interface IOFormatRegistryLike {
    register(format: IOFormat): IODisposer;
    /** Install (or with `null` remove) the model adapter of a domain; re-wraps registered formats. */
    setModelAdapter(domain: string, adapter: IOFormatModelAdapter | null): IODisposer;
    get(domain: string, id: string): IOFormat | undefined;
    has(domain: string, id: string): boolean;
    list(domain: string): IOFormat[];
    title(domain: string, id: string): string;
    descriptor(domain: string, id: string, options?: Record<string, unknown>): IOFormatDescriptor;
    resolveOptions(format: IOFormat | undefined, options?: Record<string, unknown>): Record<string, unknown>;
    /** Format id recognising `data` (file name first, then content), or `undefined`. */
    detect(domain: string, data: unknown, hint?: IOFormatSniffHint): string | undefined;
    encode(domain: string, id: string, model: unknown, fctx?: Partial<IOFormatContext>): Promise<IOEncoded | undefined>;
    /** `id` may be `"auto"`; the result says which format decoded it. */
    decode(domain: string, id: string, data: unknown, fctx?: Partial<IOFormatContext>): Promise<{ model: unknown; format: string }>;
    encodeItem(domain: string, id: string, item: unknown, fctx?: Partial<IOFormatContext>): unknown;
    decodeItem(domain: string, id: string, raw: unknown, fctx?: Partial<IOFormatContext>): unknown;
}

/**
 * Options for `IO_PIPELINE.formatPath`.
 *
 * The TEMPLATE is trusted (it comes from server-delivered config) and may
 * contain `/` in every mode. Only the SUBSTITUTED VALUES are treated as
 * untrusted.
 */
interface IOFormatOptions {
    /**
     * `"path"` (default) / `"name"` — each substituted value is reduced to
     *   ONE safe segment: charset `[A-Za-z0-9._-]`, never `.` or `..`,
     *   never empty, ≤128 chars. `"path"` is for storage paths, `"name"`
     *   for identifiers (MLflow experiment/run names); they share the
     *   charset rule and differ only in intent.
     * `"raw"` — no charset restriction; control characters (incl. CR/LF)
     *   are still stripped and the value is capped at 256 chars. For
     *   NON-ADDRESSING text only, e.g. a commit message.
     * `"uri"` — each value is percent-encoded (`encodeURIComponent`) into ONE
     *   URL segment, so distinct ids stay distinct (`a:1` ≠ `a_1`) and nothing
     *   is truncated; `.`/`..` are encoded too, so a value cannot climb a
     *   segment. Control characters are stripped. For REST paths whose
     *   server stores items under their raw ids.
     */
    mode?: "path" | "name" | "raw" | "uri";
    /** Substitute for values that sanitize to empty. Default `"_"`. */
    empty?: string;
    /** Extra placeholders, merged over the ctx-derived set. */
    extra?: Record<string, string | undefined>;
}

/**
 * Declarative statement of what a sink can serve. The pipeline reads this
 * at *binding-resolution* time — before any data is at risk — and reports
 * `io:invalid-binding` for every admin binding the sink cannot honour.
 *
 * Prefer this over an imperative `accepts` for anything statically known.
 * A sink that only stores annotations should say
 * `{ kinds: ["bundle"], owners: ["annotations"] }` rather than
 * `accepts: ctx => ctx.ownerId === "annotations"`: the declarative form is
 * visible at boot, the imperative one only at dispatch, and a dispatch that
 * every bound sink declines is a data-loss event.
 *
 * All pattern fields are anchored globs where `*` matches any run of
 * characters (`IO_PIPELINE.matchesPattern`). An absent field means "any".
 */
interface IOSinkSupport {
    /** Capability kinds this sink implements. */
    kinds: IOCapabilityKind[];
    /** Patterns matched against `ctx.ownerId` OR `ctx.ownerUid`. */
    owners?: string[];
    /** Patterns matched against `ctx.capabilityId`. */
    capabilities?: string[];
    /** Patterns matched against `ctx.resourceName` (crud capabilities only). */
    resources?: string[];
}

/**
 * A sink declining one dispatch, with a reason. Returned from `accepts`
 * instead of a bare `false` when the sink can explain itself — the reason
 * is collected into the `W_IO_NO_SINK_ACCEPTED` refusal raised when *no*
 * bound sink took the call, so the user sees "DICOM sink only stores
 * annotations" rather than "no sink accepted export".
 */
interface IOAcceptDecision {
    accept: false;
    reason: string;
    userMessage?: string;
    /**
     * `true` when the sink declined on **policy** grounds ("this user//deployment
     * may not write here") rather than shape grounds ("I do not handle this
     * kind of payload").
     *
     * The distinction decides whether the local-file fallback may run. A shape
     * decline means nobody suitable was bound, and handing the user a local
     * copy is the right rescue. A policy decline means someone said *no* — and
     * silently downloading the same bytes would make that "no" meaningless.
     *
     * Authorization does not belong in a sink (see src/IO_SINK_AUTHORING.md);
     * this flag exists for sinks whose *upstream* refuses, so the refusal is
     * not misread as "no sink was interested".
     */
    policy?: boolean;
}

/**
 * Sink contract. Each sink implements only the methods relevant
 * to the capability kinds it advertises in `supports`.
 *
 * `accepts` is an optional fine-grained gate for genuinely *runtime*
 * conditions (missing config, wrong viewer state). Statically-known limits
 * belong in `supports` — see `IOSinkSupport`.
 *
 * Declining is quiet ONLY while another bound sink succeeds. If every sink
 * bound to a (owner, capability) declines or refuses, the pipeline raises
 * `io:fully-refused` and the dispatch resolves to a refusal — never to a
 * silent `{ok:true}`.
 *
 * Modules/plugins register sinks at runtime via `IO_PIPELINE.registerSink(...)`.
 * Sink options (URLs, repo paths, tokens, …) are composed by the module
 * itself; `IO_PIPELINE.sinkOverrides(sinkId)` returns ONLY the admin-supplied
 * override slot from `ENV.client.io.sinkOverrides[sinkId]`, which the module
 * merges with its own defaults inside its `getOptions` callback.
 */
interface IOSink {
    id: string;
    label?: string;
    /**
     * Either the legacy short form (kinds only) or the full descriptor.
     * The pipeline normalizes to `IOSinkSupport` on registration.
     */
    supports: IOCapabilityKind[] | IOSinkSupport;
    /**
     * Which route this sink is (`IOContext.route`, default `"sink"`). Set
     * `"local"` on a sink that moves data between the app and the user's own
     * machine — the pipeline then stamps `route: "local"` on its dispatch
     * context and checks it against the local-file policy rather than the
     * owner's capability, even when an admin has bound it explicitly.
     *
     * This is a statement of *what the sink is*, not of who may use it: policy
     * still lives in the guards (see src/IO_SINK_AUTHORING.md §0).
     */
    route?: "sink" | "local";
    /**
     * Does a successful `writeBundle` put the data somewhere the user can get it
     * back from after closing the page? Default `true`. In-page stores
     * (`session-memory`, `post-data`) declare `false`, so writing to them does
     * not clear the owner's unsaved-changes state ("Dirty state" in
     * src/IO_PIPELINE.md). Not the same question as "remote": a downloaded file
     * persists.
     */
    persists?: boolean;
    /**
     * Bundle formats this sink takes, per domain (owner id; `"*"` for any):
     * `{ annotations: ["dicom"] }`. The pipeline asks the owner for the first
     * one that is registered and hands the sink that payload, with
     * `ctx.format` describing it. A sink that stores bytes verbatim declares
     * nothing and receives whatever the binding (or the owner) chose.
     */
    formats?: Record<string, string[]>;
    /**
     * The format this sink's OWN operator config pins for a domain
     * (`modules["io-github-sink"].github.formats`, `sinkOverrides`, a
     * binding's `config`). Lets a plain binding (`["github"]`) select a format
     * without the `{sink, format}` object form. Resolution: binding `format`
     * → this → `formats` above → the owner's `defaultFormat`. Validated like a
     * binding pin: unregistered, or outside `formats`, declines the sink.
     * Read from trusted config only — never session input. Implement with
     * `IO_PIPELINE.pinnedFormatFrom(options, domain)`.
     */
    preferredFormat?(domain: string, ctx: IOContext): IOFormatPin | undefined;
    accepts?(ctx: IOContext): boolean | IOAcceptDecision;

    writeBundle?(ctx: IOContext, payload: unknown): Promise<IOResult> | IOResult;
    readBundle?(ctx: IOContext): Promise<IOResult> | IOResult;

    create?(ctx: IOContext, item: unknown): Promise<IOResult> | IOResult;
    read?(ctx: IOContext): Promise<IOResult> | IOResult;
    update?(ctx: IOContext, patch: unknown): Promise<IOResult> | IOResult;
    delete?(ctx: IOContext): Promise<IOResult> | IOResult;
    /**
     * Optional bulk forms of `create` / `update` / `delete`. When a bound sink implements
     * one, the resource outbox hands it a run of consecutive same-direction ops
     * (at most `maxBatch`) in ONE call instead of one call per op — the
     * difference between a 10 000-annotation import draining in seconds and
     * overflowing the outbox.
     *
     * Contract: return exactly one result per input, in input order. Each item
     * succeeds or is refused on its own (a refused item is reverted locally, the
     * rest stay). `ctxs[i]` is that item's own context (`itemId`,
     * `meta.localId`, `meta.clientOpId`, viewer scope) — a batch may span
     * viewers. A throw refuses the whole batch. Sinks without these methods are
     * called per item as before. `updateMany` gets one patch per ctx
     * (`ctxs[i].itemId`); a resource that coalesces never hands it two patches
     * of one item in a run, one that does not may — they are in issue order.
     *
     * The contract is enforced: a slot with no result object (no array, a
     * short one, a hole) is refused with `W_IO_BULK_RESULT` and reverted — it
     * is never read as success. A sink may implement the bulk form alone; a
     * lone op then arrives as a batch of one.
     */
    createMany?(ctxs: IOContext[], items: unknown[]): Promise<IOResult[]> | IOResult[];
    updateMany?(ctxs: IOContext[], patches: unknown[]): Promise<IOResult[]> | IOResult[];
    deleteMany?(ctxs: IOContext[]): Promise<IOResult[]> | IOResult[];
    /** Largest batch `createMany` / `updateMany` / `deleteMany` accept. Default 200. */
    maxBatch?: number;
    /**
     * Streamed parameterised read. The owner sends `params` (free-form,
     * domain-specific — bbox + zoom, page tokens, anything) and the
     * sink yields raw items as they arrive. The pipeline routes
     * `query` to the **first** bound sink whose method exists and
     * whose `accepts(ctx)` (if defined) passes; subsequent sinks
     * are not consulted. Authors typically write this with
     * `async function*` so they can `await` setup before the first
     * yield. Read `ctx.meta.signal` (an AbortSignal) for cancellation.
     */
    query?(ctx: IOContext, params: unknown): AsyncIterable<unknown>;
}

/**
 * KV driver — any object implementing the `localStorage` API. The pipeline
 * accepts `window.localStorage` directly; custom drivers (cookies, IndexedDB,
 * server-backed key-value, in-memory) follow the same shape.
 *
 * Drivers are registered with `IO_PIPELINE.registerKVDriver(...)`; admins
 * bind `kv:*` capabilities to them in `ENV.client.io.bindings`.
 *
 * `mode: "sync"` drivers expose the synchronous `localStorage` shape; values
 * are returned directly.
 * `mode: "async"` drivers return Promises from every method; only the async
 * KV handle (`mode: "async"`, used by `kv:data` and friends) accepts these.
 *
 * `shared: true` (default for `local-storage`, `cookies`, `memory`) means
 * the driver is shared across owners — the pipeline auto-prefixes keys with
 * `<ownerUid>::` to prevent collisions. `shared: false` dedicates the driver
 * to one owner; keys pass through unchanged (modulo sanitization).
 *
 * `contextAware: true` lets the driver receive the active `IOContext` as the
 * second arg of every method, so it can route by `ctx.ownerUid` /
 * `ctx.capabilityId` itself rather than relying on key prefixing.
 */
interface IOKVDriver {
    id: string;
    mode: "sync" | "async";
    label?: string;
    shared?: boolean;
    contextAware?: boolean;

    getItem(key: string, ctx?: IOContext): string | null | Promise<string | null>;
    setItem(key: string, value: string, ctx?: IOContext): void | Promise<void>;
    removeItem(key: string, ctx?: IOContext): void | Promise<void>;
    key(index: number, ctx?: IOContext): string | null | Promise<string | null>;
    readonly length: number;
    clear(ctx?: IOContext): void | Promise<void>;
}

/**
 * Façade returned from `IO_PIPELINE.kv(...)` (and underlying
 * `XOpatStorage.Cache/Cookies/Data`). When `mode === "sync"` the basic
 * methods return values directly; the async equivalents are still available.
 * When `mode === "async"` the basic methods return `Promise`s.
 */
interface IOKVHandle {
    readonly mode: "sync" | "async";
    readonly ownerUid: string;
    readonly capabilityId: string;

    // localStorage-shaped (sync mode returns sync values; async mode returns Promises)
    getItem(key: string): string | null | Promise<string | null>;
    setItem(key: string, value: string): void | Promise<void>;
    removeItem(key: string): void | Promise<void>;
    keys(): string[] | Promise<string[]>;
    clear(): void | Promise<void>;

    // xOpat conveniences (mirror XOpatStorage.Cache/Data shape)
    get<T = any>(key: string, defaultValue?: T): T | string | boolean | null | Promise<T | string | boolean | null>;
    set(key: string, value: any): void | Promise<void>;
    delete(key: string): void | Promise<void>;

    /**
     * The same namespace with keys confined to the served deployment
     * (`src/classes/app/deployment-key.ts`). Browser storage is origin-wide and
     * one origin may serve many deployments: use this for anything carrying a
     * decision or data (consents, remembered providers, drafts, slide ids).
     */
    deploymentScoped(): IOKVHandle;
}

/**
 * Per-resource hooks supplied by the owner. All hooks are optional — the
 * pipeline runs without them, but `validate` is the canonical way to
 * refuse incoming items, and `serialize` / `deserialize` let the owner
 * keep its in-memory shape decoupled from the wire shape.
 */
interface IOResourceDef<T = unknown> {
    name: string;
    schema?: object;
    validate?(item: T, ctx: IOContext): IOResult;
    serialize?(item: T, ctx: IOContext): unknown;
    deserialize?(raw: unknown, ctx: IOContext): T;
    /**
     * Extract a stable identity key from a local item, used by the outbox
     * queue to recognize ops on the same logical entity for coalescing.
     * Required when `coalesce: true` is set; otherwise creates use a
     * unique synthetic id and never coalesce.
     */
    identityOf?(item: T): string;
    /**
     * Enable rewrite rules on the per-resource outbox queue:
     *  - `create X` then `delete X` (same identity, both unstarted): both removed.
     *  - `delete X` then `create X`: both removed.
     *  - Multiple `update X`: keep only the latest; when `merge` is provided the
     *    earlier patch is folded in first (`merge(prevPatch, nextPatch)`).
     *  - `update X` then `delete X`: drop the update, keep the delete.
     *  - `create X` then `update X`: merge `update`'s patch into the
     *    `create`'s payload via `merge` (only applied if `merge` is provided).
     * In-flight ops never coalesce — only entries with `started === false`
     * are candidates. Rollback ops (from `rollbackOnAsyncRefuse`) participate
     * in coalescing like any normal op.
     *
     * Guarantees: a coalesced-out op always settles with
     * `{ ok: true, payload: { coalesced: true } }` (awaiting callers never
     * hang), and a surviving op keeps its predecessor's queue slot, so the
     * relative order of ops on *different* identities is never disturbed.
     */
    coalesce?: boolean;
    /**
     * Shallow-merge function for the `create + update` and `update + update`
     * coalescing rules.
     * Receives the previous payload and the next patch; returns the merged
     * payload that supersedes the original create.
     */
    merge?(prevPayload: unknown, nextPatch: unknown): unknown;
    /**
     * Enable a persistent outbox for this resource (Phase 10). When `true`,
     * every queued op is mirrored into IndexedDB before sink dispatch
     * and removed after settle. Pending ops survive page reloads and
     * replay automatically on next boot. Requires `serialize` /
     * `deserialize` that round-trip through JSON.
     *
     * **What "requires" costs if you skip it.** Without `serialize` the RAW
     * item is what gets written — and what gets dispatched. Anything the
     * structured-clone algorithm refuses (a DOM node, a canvas, a `File`, a
     * function, a class instance you care about the prototype of) then fails
     * the IndexedDB write on *every* operation, and this resource silently has
     * no crash-recovery at all: the dispatch still succeeds, so nothing looks
     * broken. The same raw payload also cannot cross a worker or `postMessage`
     * boundary, so a sink that does will fail too.
     *
     * `modules/annotations` (raw fabric objects) and `modules/recorder` (a live
     * `<img>` screenshot) both shipped this way. Neither had a symptom until
     * someone read the console.
     */
    persistOutbox?: boolean;
    /**
     * Maximum entries kept in the persistent outbox at a time. Default 5000.
     * It bounds what is *stored*, not what is accepted: ops past it keep their
     * place in the queue and get their crash-recovery record as the head
     * drains. Until then `hasUnsavedWork()` is true — a reload would lose them.
     * Counted as ops still owed to a destination, so it applies only while one
     * is bound (or bound and not registered yet).
     */
    persistMaxEntries?: number;
    /**
     * Most ops the queue holds at all, persisted or not, before new ones are
     * refused with `code: "W_IO_OUTBOX_FULL"` (and reverted). A memory ceiling,
     * not a pacing device. Default 1 000 000; never below `persistMaxEntries`.
     */
    maxPending?: number;
    /**
     * Drop persisted entries older than this (ms) on boot. Default 7 days.
     * Stale ops are unlikely to be
     * acceptable to the server anyway.
     */
    persistMaxAgeMs?: number;
}

/**
 * Options accepted by `IOResource.create / update / delete`.
 *
 *  - `meta`         free-form `IOContext.meta` carried into validate/guards/sinks.
 *                   Reserved keys (set by the pipeline, sinks/guards may read):
 *                   - `clientOpId: string` — stable per-call UUID minted by the
 *                     resource. Servers should dedup on this id when retries hit.
 *                   - `fromUndo: true` / `fromRedo: true` — auto-history replay flag.
 *                   - `fromReplay: true` — boot-time persistent-outbox replay flag.
 *                   - `phase: 'post-commit'` — set on the queued dispatch context
 *                     (so sinks / `io:refused` listeners can tell sync local
 *                     commit apart from async server outcome).
 *                   - `session: { isLocal: boolean; sourceUserId?: string; sessionId?: string }`
 *                     — set by session-aware owners when a mutation comes from
 *                     a remote peer's DELTA (`isLocal: false`) vs a local user
 *                     action (`isLocal: true`). sinks filter via
 *                     `accepts(ctx) => !!ctx.meta.session?.isLocal` so only the
 *                     originating peer fires upstream — the server sees ONE op
 *                     per logical action even when the live-collab session has
 *                     multiple peers. See src/IO_PIPELINE.md "Session-aware sinks".
 *  - `apply`        owner-supplied local commit. **Synchronous**. Runs in the
 *                   caller's frame, after sync guards pass. If it throws, the
 *                   call refuses with code `W_IO_APPLY_THREW` and the queued
 *                   dispatch is not started.
 *  - `inverseApply` owner-supplied local rollback. **Synchronous**. When
 *                   provided alongside `apply`, the resource auto-pushes a
 *                   history entry. Also used by the post-commit rollback path
 *                   when `rollbackOnAsyncRefuse: true` and the queued dispatch
 *                   resolves to refusal — the resource runs THIS call's
 *                   `inverseApply` once and invalidates its history entry
 *                   (it does not go through `history.undo()`, which would
 *                   undo whatever happens to be on top of the stack).
 *  - `inversePayload`
 *                   wire payload the *inverse* op carries when auto-history
 *                   replays this mutation. `inverseApply` fixes local state;
 *                   this fixes what the sink receives. Supply it whenever
 *                   `apply` + `inverseApply` are given and the forward
 *                   direction is:
 *                   - `delete` — the inverse `create` needs the full item
 *                     snapshot, otherwise the record is resurrected empty.
 *                   - `update` — the inverse `update` needs the *reverting*
 *                     patch, otherwise the forward patch is re-applied.
 *                   Ignored for `create` (the inverse `delete` needs only the
 *                   id, which the resource derives itself). A thunk defers the
 *                   snapshot to undo time. Omitting it where required logs a
 *                   warning and dispatches the inverse op without a body.
 *  - `skipGuards`   bypass the guard phase.
 *  - `skipHistory`  bypass the auto-history push for this single call.
 *  - `rollbackOnAsyncRefuse`
 *                   **Default `true`.** When the queued dispatch ultimately
 *                   refuses, the resource runs *this call's* `inverseApply`
 *                   and invalidates the history entry it pushed — the
 *                   destination is authoritative, so a change it refused must
 *                   not stay on screen. It reverts exactly this op: not
 *                   `history.undo()`, which pops whatever is on top of the
 *                   stack (rarely the refused op, since dispatch is queued) and
 *                   can be intercepted by a `HistoryProvider`. Already-undone
 *                   ops are skipped, so a revert never double-applies.
 *                   Set `false` where flicker is worse than divergence (e.g. a
 *                   geometry swap mid-edit); the user is then informed via the
 *                   `io:refused` toast and the owner reacts manually. Reverting
 *                   requires `inverseApply` — without it the resource warns
 *                   once and leaves local state alone. See src/IO_PIPELINE.md.
 *
 * Which fields matter, by direction:
 *
 * | Forward op | `inverseApply` reverts | `inversePayload` carries |
 * |---|---|---|
 * | `create` | the local removal | — (inverse `delete` is addressed by id) |
 * | `update` | the local patch      | the reverting patch |
 * | `delete` | the local removal    | the full item snapshot |
 *
 * `apply` + `inverseApply` together (and no `skipHistory`) are what make the
 * resource push a history entry. Pass `apply` alone when an outer
 * `history.push` already owns undo for a group — but then also pass
 * `inverseApply` + `skipHistory: true` if you want per-item revert-on-refusal
 * without a second history entry.
 */
interface IOResourceMutateOptions {
    meta?: Record<string, unknown>;
    apply?: () => void;
    inverseApply?: () => void;
    inversePayload?: unknown | (() => unknown);
    skipGuards?: boolean;
    skipHistory?: boolean;
    rollbackOnAsyncRefuse?: boolean;
}

/**
 * Sync result returned from `IOResource.create / update / delete`. The `ok`
 * field reports the outcome of the local pipeline (validate + sync guards +
 * apply + history push). The `settled` Promise resolves with the eventual
 * outcome of the queued sink dispatch (or `{ ok: true }` when nothing
 * is bound). Callers that want server confirmation `await result.settled`;
 * fire-and-forget callers ignore it.
 */
type IOSyncResult<T = unknown> = IOResult<T> & { settled: Promise<IOResult<T>> };

/**
 * Façade returned from `XOpatElement.defineResource(...)`. CRUD calls are
 * inert (return `{ ok: true }`) when no sink is bound to the matching
 * `crud:<name>` capability, so resource declarations are free.
 *
 * `create / update / delete` run validate + guards + apply + dispatch in
 * that order. `canCreate / canUpdate / canDelete` run validate + guards
 * only — useful when the caller wants to gate a local commit and run the
 * persistence step separately (with `{ skipGuards: true }`).
 */
interface IOResource<T = unknown> {
    readonly name: string;
    /** Sync local commit; queued sink dispatch resolved on `.settled`. */
    create(item: T, options?: IOResourceMutateOptions): IOSyncResult<{ id: string }>;
    /** Read remains async — fetch from a bound sink. */
    read(itemId: string, meta?: Record<string, unknown>): Promise<IOResult<T>>;
    update(itemId: string, patch: Partial<T>, options?: IOResourceMutateOptions): IOSyncResult;
    delete(itemId: string, options?: IOResourceMutateOptions): IOSyncResult;
    /** Run validate + sync guards for `pre-create`. No sink calls. */
    canCreate(item: T, meta?: Record<string, unknown>, options?: IOGuardProbeOptions): IOResult;
    /** Run validate + sync guards for `pre-update`. No sink calls. */
    canUpdate(itemId: string, patch: Partial<T>, meta?: Record<string, unknown>,
              options?: IOGuardProbeOptions): IOResult;
    /** Run sync guards for `pre-delete`. No sink calls. */
    canDelete(itemId: string, meta?: Record<string, unknown>, options?: IOGuardProbeOptions): IOResult;
    /**
     * Wait for the per-resource outbox queue to drain. Resolves with the
     * aggregate results of every queued op once all of them have settled
     * (success, refusal, or coalesced-out). Useful for "before closing
     * the page, wait for sync to finish" workflows.
     */
    flush(): Promise<IOResult[]>;
    /**
     * How many more ops fit under the persisted cap (`persistMaxEntries`), i.e.
     * are reload-safe as soon as they are written. `Infinity` for a resource
     * without `persistOutbox`, and while no destination is bound (the cap
     * counts ops owed to one). Advisory: ops past it are still accepted and
     * dispatched, they are just not crash-safe until the queue drains.
     */
    headroom(): number;
    /**
     * Backpressure for bulk producers: resolves `true` once `count` more ops
     * fit (immediately when they already do; `count` is clamped to the cap).
     * Resolves `false` when they do not fit and the queue cannot drain right
     * now (offline, or the bound sink has not registered) — never hangs.
     */
    whenHeadroom(count?: number): Promise<boolean>;
    /**
     * Ops owed to a destination that would be lost if the page closed now:
     * pending ops of a resource without `persistOutbox` (or whose IndexedDB
     * store is unavailable), or of a persisted one whose queue is stalled.
     * Feeds `IO_PIPELINE.isDirty()`.
     */
    hasUnsavedWork(): boolean;
    /**
     * Abandon any pending (unstarted) ops in the outbox queue. Their
     * `.settled` Promises resolve to a refusal with `code: "W_IO_QUEUE_DROPPED"`.
     * Started ops continue and are not interrupted. Use for hard-shutdown.
     */
    drop(): void;
    /**
     * Stream items matching `params` from the first bound sink that
     * implements `query`. Per-item `deserialize` is applied; per-item
     * `validate` failures are logged and skipped (do not break the
     * stream). Returns an empty async iterable when nothing is bound or
     * no bound sink has a `query` method. Pass `meta.signal` for
     * cancellation.
     */
    query(params: Record<string, unknown>, meta?: Record<string, unknown>): AsyncIterable<T>;
}

/**
 * Direction(s) a guard listens to.
 *
 * `"*"` matches every **CRUD write** phase (`pre-create` / `pre-update` /
 * `pre-delete`) and nothing else. It deliberately does NOT cover `pre-export`,
 * `pre-import` or `pre-read`: those phases were added after `"*"` was already
 * in use, and widening it would silently turn every existing write guard into a
 * veto over exports and reads it was never written to judge. The new phases
 * must be named explicitly.
 */
type IOGuardDirection =
    | "pre-create" | "pre-update" | "pre-delete"
    | "pre-export" | "pre-import" | "pre-read"
    | "*";

/**
 * A registered guard handler. Guards are not routed (they don't appear in
 * `ENV.client.io.bindings`); they're vetoes that run in the pre-action phase
 * of every matching call.
 *
 *  - `ownerId`   who registered. If listed in `ENV.client.io.disabled`, all
 *                guards from that owner are silenced (consistent with how
 *                sink/capability disable already works).
 *  - `resource`  matches `IOContext.resourceName`. `"*"` = any resource, and is
 *                the only value that matches a BUNDLE context (bundle traffic
 *                carries no `resourceName`).
 *  - `direction` one `IOGuardDirection`; see the note on `"*"` above.
 *  - `priority`  higher first; default 0.
 *  - `handler`   returns `{ ok: true }` to allow or `{ ok: false, refused: true, … }`
 *                to abort. First refusal short-circuits the call. Per-viewer
 *                logic lives inside the handler — read `ctx.viewerId`.
 *  - `label`     optional human label for admin/debug surfaces.
 */
interface IOGuardSpec {
    ownerId: string;
    resource: string | "*";
    direction: IOGuardDirection;
    priority?: number;
    /**
     * Sync-only handler. Returns `{ ok: true }` to allow or
     * `{ ok: false, refused: true, … }` to abort. First refusal short-circuits.
     *
     * There is no async guard registry — a guard runs *before* the local
     * commit, and nothing can await there without letting the UI commit first.
     * A check that needs a round trip belongs in one of two places:
     *  - at the **call site**, resolved before `create/update/delete` is called
     *    (e.g. `await Dialogs.confirm(...)`), or
     *  - in the **sink**, refusing during dispatch — the resource then reverts
     *    the local commit through `inverseApply` (`rollbackOnAsyncRefuse`,
     *    on by default).
     */
    handler: (ctx: IOContext, payload?: unknown) => IOResult;
    label?: string;
}

/**
 * Per-owner bundle hooks. Owners pass these via `initIO(...)` so the
 * pipeline can request a bundle payload during a flush (export) and apply
 * a bundle payload after a read (import).
 */
interface IOOwnerBundleHooks {
    exportBundle?(ctx: IOContext): Promise<unknown> | unknown;
    importBundle?(ctx: IOContext, data: unknown): Promise<void> | void;
    /**
     * The format id (registered under this owner's domain) that a sink taking
     * any format stores when neither the binding nor the sink's own config
     * pins one. Deployment-derived only — a user preference here would make
     * what is stored change with a UI choice. The exception is `ctx.route ===
     * "local"`: a file the user downloads may follow the user's own choice.
     */
    defaultFormat?(ctx?: IOContext): string | undefined;
}

/**
 * A format pinned in a sink's own operator config: an id, or an id with the
 * format's option values. See `IOSink.preferredFormat` / `IO_PIPELINE.pinnedFormatFrom`.
 */
type IOFormatPin = string | { id: string; options?: Record<string, unknown> };

/**
 * App-level IO config (lives in `ENV.client.io`).
 * Bindings keyed by owner id (plugin/module id) and capability id.
 *
 * Resolution order (highest to lowest):
 *   1. `disabled[ownerId]` set → IO inert
 *   2. `bindings[ownerId][capabilityId]` defined → that exact list
 *   3. a runtime `claimBinding(...)` from a module → the merged claims
 *   4. include.json `io.defaultBindings[capabilityId]` defined → that list
 *   5. capability kind === `"kv"` → inherit `bindings.core[capabilityId]`
 *   6. built-in fallback: slide-aware bundle → `["session-memory", "post-data"]`,
 *      any other bundle → `["post-data"]` (legacy HTML-form session export),
 *      `"kv"` → the namespace default, `"crud"` → `[]` (inert)
 */
/**
 * One entry in a binding list: either a bare sink id (the legacy form, still
 * fully supported) or a sink id plus configuration for that sink *in this
 * position*.
 *
 * This is the answer to "one sink, many different outputs". `sinkOverrides`
 * is keyed by sink id alone, so a deployment binding both `annotations` and
 * `recorder` to `github` had to share one `pathTemplate` — and could not
 * register a second github instance, because sink ids are hardcoded by the
 * module that registers them. Per-binding config gives each (owner,
 * capability) its own slot, including the values no path placeholder can
 * express: `repo`, `branch`, `proxy`, `auth`.
 *
 * Precedence in the sink's own option composition (highest first):
 *   binding `config` → `sinkOverrides[sink]` → include.json block → module defaults.
 *
 * The pipeline never interprets `config`; it normalizes, freezes and hands it
 * back through `IO_PIPELINE.bindingConfig(...)`.
 *
 * Trust: `ENV.client.io` is server-delivered and is NOT reachable from URL
 * params or an imported session bundle, so `config` carries the SAME trust
 * level as `sinkOverrides` — endpoint- and credential-selecting keys are
 * legitimate here. If bindings ever become contributable by a less trusted
 * source, that invariant has to be re-litigated before this stays true.
 *
 * For `kv:*` capabilities the entry names a KV DRIVER, and `config` is
 * currently ignored (drivers have no option-composition hook).
 */
type IOBindingTarget =
    | string
    | {
          /** Registered sink id (or KV driver id for `kv:*` capabilities). */
          sink: string;
          /** Per-(owner, capability) sink options. Frozen by the pipeline. */
          config?: Record<string, unknown>;
          /** Optional human label for admin/debug surfaces. */
          label?: string;
          /**
           * Bundle format this destination receives (a registered format id of
           * the owner's domain). Overrides what the sink would pick itself; must
           * be one the sink takes when it declares `formats`.
           */
          format?: string;
          /** Values for that format's options. */
          formatOptions?: Record<string, unknown>;
      };

/** Normalized binding entry, as returned by `bindingTargetsFor`. */
interface IOResolvedBinding {
    sink: string;
    /** Always an object (`{}` when the binding carried none). Frozen. */
    config: Readonly<Record<string, unknown>>;
    label?: string;
    format?: string;
    formatOptions?: Readonly<Record<string, unknown>>;
}

interface IOConfigBlock {
    /** Owner ids (or uids) for which IO is fully inert. Highest precedence. */
    disabled?: string[];
    /**
     * Operator secret keying `{slideHash}` (HMAC-SHA256 of the slide's data
     * entry). Without it, a template using `{slideHash}` refuses
     * (`W_IO_SLIDE_HASH_KEY`) — an unkeyed hash of a guessable slide path is
     * reversible by whoever holds the stored data. Inject it from the server
     * environment (`<% XOPAT_SLIDE_HASH_KEY %>`); it reaches the browser, so it
     * protects stored data from third parties, not from viewer users. Changing
     * it re-addresses every slide-keyed record. Never session-controllable.
     */
    slideHashKey?: string;
    /**
     * Per-(owner, capability) disable. Each tuple is `[ownerId, capabilityId]`
     * (matches by `ownerId` OR `ownerUid`). Resolved at the same precedence
     * as `disabled`: if a tuple matches, `bindingsFor` returns `[]` for that
     * specific (owner, capability). Useful for live-collab scenarios where
     * the session controller wants to silence a single CRUD capability
     * (e.g. `[plugin.annotations, crud:annotation]` for guests during a
     * shared session) without disabling the whole owner. Future-proof slot
     * for the session-aware sync described in src/IO_PIPELINE.md.
     */
    disabledCapabilities?: Array<[string, string]>;
    /**
     * Routing decisions: `{ ownerId: { capabilityId: IOBindingTarget[] } }`.
     * Each entry is a sink id, or `{ sink, config }` to give that sink
     * per-(owner, capability) options — see {@link IOBindingTarget}.
     */
    bindings?: Record<string, Record<string, IOBindingTarget[]>>;
    /**
     * Per-deployment overrides for a sink's options, keyed by sink id.
     * The module that registered the sink decides how to merge this slot
     * with its own defaults (typically inside the sink factory's
     * `getOptions` callback). The pipeline does NOT compose options on the
     * module's behalf — `IO_PIPELINE.sinkOverrides(id)` returns this slot
     * verbatim (or `{}` when missing). Use this for secrets and
     * deployment-specific values (repo URL, baseURL, token, …).
     */
    sinkOverrides?: Record<string, Record<string, unknown>>;
    /**
     * Per-sink availability, keyed by sink id — "is this destination plugged in".
     *
     * Operator policy, so it lives here and not in `setup.*`: `setup` is readable
     * and overridable through a session / POST_DATA / URL, and whether a session may
     * redirect data at all is not a session's decision to make. Omitting the block
     * is therefore the hard pin: the sink behaves exactly as it always has and
     * nothing but ENV can change it.
     *
     * A sink that is registered but disabled is filtered out of its binding
     * list. If that empties the list, resolution does NOT fall through to
     * lower-precedence rules: a bundle capability lands on the built-in local
     * sinks instead of stalling, anything else resolves to no sinks. That is
     * deliberately NOT the same state as a sink which has not registered yet
     * (that one holds writes and refuses with `W_IO_SINK_NOT_READY`).
     *
     * @see IOPipelineLike.setSinkEnabled
     */
    sinks?: Record<string, {
        /** Operator baseline. @default true */
        enabled?: boolean;
        /**
         * May a session (`params.ioSinks`) or runtime caller
         * (`IO_PIPELINE.setSinkEnabled`) change `enabled`? @default false
         */
        sessionControllable?: boolean;
    }>;
}

/**
 * `io` block in a module/plugin `include.json`.
 *  - `false`     hard-disable IO for this owner (irrespective of admin config).
 *  - `true`      participate; capabilities discovered from runtime calls only.
 *  - object form — declarative capability list + optional default bindings.
 */
type IOIncludeBlock =
    | boolean
    | {
          capabilities?: Array<IOCapability | string>;
          defaultBindings?: Record<string, IOBindingTarget[]>;
      };

/**
 * Options for the guard-only probes (`canCreate` / `canUpdate` / `canDelete`).
 *
 * A probe is a question, so it stays silent by default — UI that greys out a
 * control by asking "may I delete this?" must not toast on every render. Pass
 * `surface: true` from the one place that aborts an actual user gesture on the
 * answer; that is where the user should hear the reason.
 */
interface IOGuardProbeOptions {
    /** @default false */
    surface?: boolean;
}

type IODisposer = () => void;

/**
 * Public shape of the `IO_PIPELINE` singleton (also aliased at
 * `APPLICATION_CONTEXT.io`).
 */
interface IOPipelineLike {
    /** Format registry and conversion service — see {@link IOFormat}. */
    readonly formats: IOFormatRegistryLike;

    // ── capability registry ─────────────────────────────────────────────
    registerCapability(ownerUid: string, cap: IOCapability): IODisposer;
    listCapabilities(ownerUid?: string): Array<{ ownerUid: string; capability: IOCapability }>;

    // ── sink registry ───────────────────────────────────────────────────
    registerSink(s: IOSink): IODisposer;
    /** Every registered sink, switched on or not — pair with {@link isSinkEnabled}. */
    listSinks(): IOSink[];
    getSink(id: string): IOSink | undefined;

    // ── sink availability ───────────────────────────────────────────────
    /**
     * Is this sink plugged in? `ENV.client.io.sinks.<id>.enabled` is the baseline
     * (default `true`); a session value overrides it only where the operator set
     * `sessionControllable`.
     */
    isSinkEnabled(sinkId: string): boolean;
    /**
     * Plug a sink in or unplug it at runtime, on a session's behalf.
     *
     * Refused (returns `false`) unless the operator marked the sink
     * `sessionControllable` — that is what makes a deployment's choice a pin
     * rather than a default. A disabled sink stays registered but resolves as if
     * no binding named it, so writes continue to whatever else is bound (or to the
     * built-in local sinks) instead of stalling behind it.
     */
    setSinkEnabled(sinkId: string, enabled: boolean): boolean;
    /**
     * The session's settings for one sink — the object form of
     * `params.ioSinks.<id>` (`{enabled?, ...settings}`) without `enabled` — or
     * `undefined`. Returned only for sinks the operator marked
     * `sessionControllable`. Opaque to core and untrusted: the sink validates
     * every field it reads and keeps its own trusted limits (allowlists) in ENV.
     * Each call returns a fresh plain-JSON copy.
     */
    sessionSinkConfig(sinkId: string): Record<string, unknown> | undefined;

    // ── runtime binding claims ──────────────────────────────────────────
    /**
     * A sink-providing module claims the right to serve `(owner, capability)`
     * in this deployment, for cases where the module IS the backend and
     * requiring an operator-written binding would leave the feature inert.
     *
     * Resolves as Rule 2.5: below `ENV.client.io.bindings` (an explicit
     * operator binding always wins) and above the capability owner's own
     * `include.json` `io.defaultBindings`. `disabled` / `disabledCapabilities`
     * still silence it. Multiple claims for one pair are merged, de-duplicated
     * and reported.
     *
     * @param owner ownerId or ownerUid of the CAPABILITY's owner, not the claimant
     * @param capabilityId e.g. `"crud:annotation"`
     * @param targets sink ids or `{sink, config}` entries, same shape as ENV bindings
     * @param claimantUid uid of the claiming element, for diagnostics
     */
    claimBinding(
        owner: string,
        capabilityId: string,
        targets: IOBindingTarget[],
        claimantUid: string,
    ): IODisposer;
    listBindingClaims(): Array<{
        owner: string; capabilityId: string; claimantUid: string; targets: IOBindingTarget[];
    }>;

    // ── owner registry (for bundle hooks + ownerId↔uid mapping) ─────────
    registerOwner(
        ownerUid: string,
        info: {
            ownerId: string; xoType: "core" | "plugin" | "module";
            /** See `initIO`'s `bundleScope`. Default `"global"`. */
            bundleScope?: "global" | "per-viewer" | "per-viewer-background" | "both" | "all";
            /** Bundle state is held per viewport — see `initIO`'s `perViewport`. */
            perViewport?: boolean;
        } & IOOwnerBundleHooks,
    ): IODisposer;

    // ── binding resolution ──────────────────────────────────────────────
    /** Resolved sink ids, in binding order. */
    bindingsFor(ownerUid: string, capabilityId: string): string[];
    /** The same list, with each entry's per-binding config attached. */
    bindingTargetsFor(ownerUid: string, capabilityId: string): IOResolvedBinding[];
    /**
     * True when a **configured** binding names sinks that are not registered yet.
     *
     * Distinguishes the two situations an empty `bindingsFor` cannot: nothing is
     * bound (inert by design, normal) versus the operator bound a destination
     * whose module has not finished starting up. Writes are held while this is
     * true rather than dispatched into nothing — see `IOResource.flush`, which
     * answers `W_IO_SINK_NOT_READY` instead of blocking on entries that may never
     * settle.
     */
    bindingsPending(ownerUid: string, capabilityId: string): boolean;
    /**
     * Per-binding config for one (owner, capability, sink) triple, or `{}`.
     * Sinks call this from their own `getOptions(ctx)` — nothing is threaded
     * through the dispatch sites, so runtime `.mjs` sinks work unchanged.
     */
    bindingConfig(
        ownerUid: string,
        capabilityId: string,
        sinkId: string,
    ): Readonly<Record<string, unknown>>;
    isEnabled(ownerUid: string, capabilityId?: string): boolean;
    /**
     * Re-check every resolved binding against its sink's declared
     * `IOSinkSupport`, reporting `io:invalid-binding` for each mismatch.
     * Runs automatically (debounced) on sink/driver/owner registration.
     */
    validateBindings(): void;
    /**
     * Returns the admin-supplied override slot for a sink, or `{}`. The
     * module that registered the sink is responsible for merging this with
     * its own defaults. The pipeline does not interpret the contents.
     */
    sinkOverrides(sinkId: string): Record<string, unknown>;

    // ── orchestration ───────────────────────────────────────────────────
    /**
     * Trigger bundle export for matching owners. `backgroundId`, when
     * provided alongside `viewerId`, pins the dispatch to that single
     * `(viewer, background)` slot — used by `viewer-open-pipeline`
     * before resetting a viewer to a different slide. Owners whose
     * `bundleScope` is not `per-viewer-background` (or `all`) ignore
     * `backgroundId` and are dispatched per their own scope semantics.
     */
    /**
     * Trigger bundle export for matching owners.
     *
     * Options:
     *  - `skipFileFallback` (default `false`): when every bound sink for a
     *    bundle-export refuses, the pipeline normally hands the payload to the
     *    `file-download` sink so the user always walks away with their data.
     *    The user-facing **Save** action sets this to `true` so a remote
     *    refusal surfaces as an error toast instead of producing an unwanted
     *    file. **Export** (the explicit "give me a file" action) leaves it
     *    `false`.
     *  - `capabilityId`: restrict the flush to ONE outbound bundle capability.
     *    Owners that declare several (session state vs. a submission, say) use
     *    it to drive one from a button without pushing the others.
     */
    flushBundleExport(scope?: {
        ownerUid?: string;
        capabilityId?: string;
        viewerId?: string;
        /**
         * The viewport leaving the slide (`viewer.id`), for a slide-leave flush:
         * only its hydration is re-armed. The document itself is still written
         * from its primary viewport — see {@link IOContext.viewportId}.
         */
        viewportId?: string;
        backgroundId?: string;
        skipFileFallback?: boolean;
        /**
         * `"system"` when the pipeline itself drove this (a slide-leave flush),
         * so a refusal is logged rather than shown. Default `"user"` — see
         * {@link IOContext.trigger}.
         */
        trigger?: "user" | "system";
    }): Promise<IOResult[]>;
    /**
     * Hand caller-supplied data (a user-picked file) to owners' `importBundle`
     * on the local route. `viewerId` / `backgroundId` address it like a restore
     * would; a per-viewer owner ignores an import that names no viewer.
     */
    importBundle(
        rawData: unknown,
        scope?: {
            ownerUid?: string; viewerId?: string; backgroundId?: string;
            /** The viewport to import into (`viewer.id`) — see {@link IOContext.viewportId}. */
            viewportId?: string;
            /** Format id of `rawData`; detected (from `fileName` and content) when omitted. */
            format?: string;
            fileName?: string;
        },
    ): Promise<IOResult[]>;
    dispatch(ctx: IOContext, payload?: unknown): Promise<IOResult>;
    /**
     * `dispatch` for a run of same-owner, same-capability, same-direction ops.
     * One result per input, in order. Uses a sink's `createMany` / `deleteMany`
     * where present and falls back to its per-item method otherwise.
     */
    dispatchMany(ctxs: IOContext[], payloads: unknown[]): Promise<IOResult[]>;
    /** Largest run the outbox may hand to `dispatchMany` (1 = no bound sink batches). */
    batchLimit(ownerUid: string, capabilityId: string, direction: IODirection): number;

    /**
     * Drain every registered CRUD resource's outbox. Awaits each
     * `IOResource.flush()` so callers can be sure all in-flight `create` /
     * `update` / `delete` operations have settled with their sinks before
     * proceeding. Used by `UTILITIES.save()` so a Save click never returns
     * before pending edits are persisted.
     */
    flushAllResources(): Promise<IOResult[]>;

    /**
     * True if a **user-recoverable** sink is bound for an outbound bundle
     * capability — a real persistence destination, as opposed to the local-file
     * fallback or the in-page / in-session dicts the resolver falls back to
     * (see `NON_REMOTE_BUNDLE_SINKS`).
     *
     * This is the honest form of "is anything actually configured?". An empty
     * flush result is NOT: every bundle capability resolves to `post-data` when
     * nothing is bound, so a write always looks like it went somewhere.
     *
     * The Save UI calls it to decide between a remote flush and degrading to
     * Export. Pass `capabilityId` when an owner has several outbound channels
     * (session state vs. a submission) and you mean one of them — asking about
     * the owner as a whole would answer "yes, somewhere" and let the unbound
     * channel report success.
     */
    hasRemoteBundleSinks(ownerUid?: string, capabilityId?: string): boolean;

    // -- dirty state (unsaved changes) ---------------------------------
    /**
     * Record unsaved changes of `ownerUid` for one document: a viewer (resolved
     * to the slide it shows), an explicit `{viewerId, backgroundId}`, or
     * nothing for the owner's global state. Cleared automatically when a
     * bundle export for that document reaches a sink with `persists !== false`,
     * or by the file Export. Ignored while the pipeline hydrates the owner.
     */
    markDirty(ownerUid: string, where?: IODirtyWhere): void;
    /** Forget unsaved changes: all of them, an owner's, or one document's. */
    markClean(ownerUid?: string, where?: IODirtyWhere): void;
    /** Anything unsaved? Includes CRUD resources with at-risk queued ops. */
    isDirty(filter?: { ownerUid?: string } & IODirtyScope): boolean;
    /** What is unsaved, for UI that names it. */
    dirtyEntries(): IODirtyEntry[];
    /** Owners with a failure and no successful write among `results`; `undefined` if a failure names no owner. */
    ownersLeftOut(results?: IOResult[]): Set<string> | undefined;
    /** Current dirty generation; pair with {@link markCleanUpTo}. */
    dirtyMark(): number;
    /**
     * Clear everything marked at or before `mark`, except owners named by a
     * refusal in `results`. For a save that is not a sink write (file Export).
     */
    markCleanUpTo(mark: number, results?: IOResult[]): void;
    /**
     * Stream raw items from the first bound sink whose `query` method
     * exists and `accepts(ctx)` (if defined) passes. `ctx.direction` is
     * expected to be `"query"`. The pipeline does not deserialize —
     * `IOResource.query` does that. Emits `io:rejected-by-accepts` /
     * `io:fully-refused` to surface misconfigured bindings.
     */
    queryStream(ctx: IOContext, params: unknown): AsyncIterable<unknown>;

    // ── Guards (abortable CRUD pre-action hooks) ────────────────────────
    /** Register a sync guard handler. Returns a Disposer. */
    registerGuard(spec: IOGuardSpec): IODisposer;
    /** Run all matching guards in priority order, synchronously. First
     *  refusal wins; emits `io:refused` and toasts on refusal unless
     *  `options.surface === false`. Returns `{ ok: true }` if no guards or
     *  all passed. */
    runGuards(ctx: IOContext, payload?: unknown, options?: { surface?: boolean }): IOResult;
    /** All currently registered guards (for admin/debug UIs). */
    listGuards(): IOGuardSpec[];

    // ── resource registry (for flushAllResources) ───────────────────────
    /**
     * Track a CRUD resource so the pipeline can drain its outbox from
     * `flushAllResources()`. Called by `XOpatElement.defineResource(...)`.
     */
    registerResource(resource: IOResource<any>): IODisposer;

    // ── KV (key/value storage) ──────────────────────────────────────────
    registerKVDriver(d: IOKVDriver): IODisposer;
    listKVDrivers(): IOKVDriver[];
    getKVDriver(id: string): IOKVDriver | undefined;
    /**
     * Returns a KV handle for `(ownerUid, capabilityId)`. Throws on
     * sync/async mismatch (sync handle bound to async drivers).
     * `capabilityId` follows the convention `kv:<namespace>` (e.g.
     * `kv:cache`, `kv:cookies`, `kv:data`, `kv:session`).
     */
    kv(ownerUid: string, capabilityId: string, options?: { sync?: boolean }): IOKVHandle;
    /**
     * Sanitize a user-supplied key to the safe charset `[A-Za-z0-9._-]`.
     * Used internally before key prefixing on shared drivers.
     */
    sanitizeKey(s: string): string;

    // ── templating ──────────────────────────────────────────────────────
    /**
     * Interpolate `{placeholder}` tokens from an `IOContext`, sanitizing
     * every substituted value. This is THE sink-side templating helper —
     * sinks must not hand-roll their own, both because the placeholder sets
     * drift and because the values are attacker-influenceable (a session
     * bundle chooses `viewerId` / `backgroundId`, a live-collab peer chooses
     * `itemId`).
     *
     * Placeholders:
     *   `{ownerId}` `{ownerUid}` `{xoType}` `{direction}` `{capabilityId}`
     *   `{capabilityGroup}` `{viewerId}` `{backgroundId}` `{key}`
     *   `{resourceName}` `{itemId}` `{slideHash}` `{slideName}`
     *
     * `{slideHash}` / `{slideName}` describe the slide behind `backgroundId`
     * (`UTILITIES.slideIdentityFor`). `{slideHash}` (16 hex of HMAC-SHA256 of
     * the slide's data entry, keyed by `ENV.client.io.slideHashKey`) is stable
     * across sessions and explicit background ids — use it to address
     * per-slide data. Without the key it throws `W_IO_SLIDE_HASH_KEY` (a sink
     * pass reports that as a refusal) whenever a slide is behind the context.
     * `{slideName}` is the file name: readable, but two folders with the same
     * file name collide, and it may carry a case number. Unresolvable:
     * `{slideHash}` → `_any` (like `{backgroundId}`), `{slideName}` → `empty`.
     *
     * `{capabilityId}` is direction-DEPENDENT (`bundle-export` on the way
     * out, `bundle-import` on the way back) and is therefore NOT round-trip
     * safe. Use `{capabilityGroup}` — both collapse to `bundle` — for
     * anything that must address the same slot in both directions.
     *
     * Unknown tokens are replaced with `options.empty` and warned about once.
     */
    formatPath(template: string, ctx: IOContext, options?: IOFormatOptions): string;

    /**
     * Read a sink config's format pin for one domain:
     * `formats: { annotations: "geo-json" | { id, options }, "*": … }`.
     * The shared parser for `IOSink.preferredFormat`, so format-agnostic sinks
     * agree on the config shape. `undefined` when nothing (valid) is pinned.
     */
    pinnedFormatFrom(config: unknown, domain: string): IOFormatPin | undefined;

    /**
     * Anchored glob match (`*` = any run of characters). Used for
     * `IOSinkSupport` patterns; exposed so sinks can reuse one dialect for
     * their own allowlists (mlflow's `experimentAllow`, …) instead of
     * inventing a second one.
     */
    matchesPattern(value: string, patterns: string[] | null | undefined): boolean;

    /**
     * Slide slots whose stored state could not be read; exports to bound sinks
     * are refused for them (`W_IO_NOT_HYDRATED`) until a restore succeeds.
     */
    unreadableSlots(): Array<{ ownerUid: string; viewerId: string; backgroundId?: string }>;
    /**
     * Read an unreadable slot again. Success imports the stored state (which
     * replaces what is on screen) and reopens the slot; failure changes nothing.
     */
    retryRestore(scope: { ownerUid?: string; viewerId: string; backgroundId: string }): Promise<IOResult[]>;

    // ── events: 'io:refused', 'io:reverted', 'io:fully-refused', 'io:restore-unreadable', … ──
    addHandler(eventName: string, handler: (e: any) => void): void;
    removeHandler(eventName: string, handler: (e: any) => void): void;

    // ── host-only surface ───────────────────────────────────────────────
    // Declared because core calls these and a typed reference should not have
    // to cast, but they are NOT part of the plugin/module contract: they drive
    // pipeline lifecycle rather than moving anyone's data.

    /**
     * @internal Read every readable bundle sink and feed the payloads to the
     * owners' `importBundle`. Driven by boot and by `viewer-open-pipeline` on
     * slide change; owners get their own catch-up from `initIO`.
     */
    tryRestoreImport(scope?: {
        ownerUid?: string;
        viewerId?: string;
        /**
         * The viewport this restore is for (`viewer.id`). Omitted, a
         * `perViewport` owner gets the document for every viewport showing
         * `viewerId`, each at most once; any other owner gets it once.
         */
        viewportId?: string;
        backgroundId?: string;
        /**
         * `"system"` for boot hydration and the restore after a slide opens —
         * every shipped caller. Default `"user"`, so a new caller has to decide
         * rather than inherit silence. See {@link IOContext.trigger}.
         */
        trigger?: "user" | "system";
    }): Promise<IOResult[]>;
    /** @internal Apply an element's `include.json` `io` block at load time. */
    applyIncludeBlock(ownerUid: string, block: IOIncludeBlock | undefined): void;
    /** @internal Drop every memoized binding resolution. */
    invalidateAll(): void;
    /** @internal Boot restore finished; late owners may now catch up per-viewer. */
    markBootRestoreComplete(): void;
    /**
     * The viewer a dispatch is about: the viewport named by `ctx.viewportId`,
     * else the first one showing `ctx.viewerId`. Owners and sinks resolve their
     * viewer through this instead of reading either id.
     */
    viewerFor(ctx: Pick<IOContext, "viewerId" | "viewportId"> | undefined): OpenSeadragon.Viewer | undefined;
    /** @internal Forget hydration marks for a viewer — uniqueIds are data-derived and get reused. */
    clearHydratedFor(viewerId: string, viewportId?: string): void;
    /** @internal Surface a post-commit refusal. Used by `IOResource`; owners should not call it. */
    surfaceRefusal_(ctx: IOContext, r: Extract<IOResult, { ok: false }>, toast?: boolean): void;
    /** @internal Emit one of the `io:queue-*` / `io:outbox-*` events. */
    emitQueueEvent_(name: string, payload: Record<string, unknown>): void;
    /** @internal The shared POST_DATA dictionary the `post-data` sink writes into. */
    readonly POST_DATA: Record<string, any>;
    /**
     * Retry decorator for sinks, attached at bootstrap so runtime-loaded
     * `.mjs` sinks can reach it without an import:
     * `IO_PIPELINE.registerSink(IO_PIPELINE.withRetry(mySink, { attempts: 3 }))`.
     */
    withRetry?(inner: IOSink, options?: Record<string, unknown>): IOSink;
}

/** A document an owner's unsaved changes belong to. */
interface IODirtyScope {
    viewerId?: string;
    backgroundId?: string;
}

/** Where an owner's changes live: a viewer (its current slide), or an explicit scope. */
type IODirtyWhere = IODirtyScope | OpenSeadragon.Viewer;

/** One unsaved item, as listed by `IO_PIPELINE.dirtyEntries()`. */
interface IODirtyEntry {
    ownerUid: string;
    viewerId?: string;
    backgroundId?: string;
    /** Set for a CRUD resource whose queued ops are at risk. */
    resourceName?: string;
}
