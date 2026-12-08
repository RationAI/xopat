type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

type CapabilityState = 'supported' | 'unsupported' | 'unknown';

type ModelCapabilities = {
    text: CapabilityState;
    images: CapabilityState;
    files: CapabilityState;
    /** Token-streaming verdict, learned lazily from the first streamed attempt (never probed up front). */
    streaming?: CapabilityState;
    /**
     * TODO: `systemMessages?: CapabilityState` — whether this model accepts SEVERAL system
     * messages, learned the same lazy way `streaming` is.
     *
     * Today that policy is an adapter allowlist (`SYSTEM_MERGING_ADAPTERS` in
     * `server/chat.server.ts`), which is a floor rather than a ceiling: it pins back a newer
     * openai-compatible model that would take the segmented prompt happily, and it never
     * learns. Learning it per model inverts the default — send the optimal (segmented, cache-
     * breakpointed) form and only demote a model that actually rejects it, mirroring
     * `cacheStreamingVerdict` → `registry.setModelCapabilities` plus a same-turn retry.
     * Blocked on matching the backend's 400 text ("System message must be at the beginning."
     * on vLLM/litellm) across providers, which wants real failures to calibrate against.
     */
    /** 'observed' = learned from a real turn (a model that accepted or rejected the media). 'probe' is legacy. */
    source: 'probe' | 'provider-metadata' | 'manual' | 'default' | 'observed';
    checkedAt?: string;
};

interface ChatPersonality {
    id: string;
    label: string;
    description?: string;
    systemPrompt: string;
}

interface ScriptMethodManifest {
    name: string;
    description?: string;
    params: Array<{ name: string; type: string }>;
    returns: string;
    tsSignature?: string;
    tsDeclaration?: string;
}

interface ScriptNamespaceManifest {
    namespace: string;
    methods: ScriptMethodManifest[];
    tsDeclaration?: string;
    description?: string;
    /** Namespace exposes identifying / patient-sensitive data — never auto-expanded by intent hints. */
    sensitive?: boolean;
    /**
     * Assistant hints the namespace declares about itself (core `ScriptApiMetadata.assistant`).
     * The chat renders these generically — it holds no per-namespace knowledge of its own.
     */
    assistant?: ScriptNamespaceAssistantHints;
}

interface ScriptNamespaceAssistantHints {
    /** Keyword routing to pre-expand the namespace; never present on sensitive namespaces. */
    intentPatterns?: Array<{ source: string; flags: string }>;
    /** `"full"` renders the namespace in full on every step. */
    promptTier?: 'full' | 'compact';
    /** Always-on block while the namespace is allowed. */
    framing?: string;
    /** Workflow block, travels with the namespace's full rendering. */
    guidance?: string;
    /** One-line usage examples for the recommended-patterns list. */
    examples?: string[];
}

interface AllowedScriptApiManifest {
    namespaces: ScriptNamespaceManifest[];
}

type ChatAttachmentKind = 'image' | 'file' | 'screenshot';

interface ChatAttachmentRecord {
    id: string;
    sessionId: string;
    kind: ChatAttachmentKind;
    name?: string;
    mimeType: string;
    sizeBytes: number;
    dataUrl?: string;
    createdAt: string;
    metadata?: Record<string, unknown>;
}

type ChatMessagePart =
    | { type: 'text'; text: string }
    | {
    type: 'image';
    attachmentId: string;
    mimeType: string;
    name?: string;
    /** Inline payload. Must be a `data:` URL: the server never fetches a remote source. */
    dataUrl?: string;
    metadata?: Record<string, unknown>;
}
    | {
    type: 'file';
    attachmentId: string;
    mimeType: string;
    name: string;
    /** Inline payload. Must be a `data:` URL: the server never fetches a remote source. */
    dataUrl?: string;
    metadata?: Record<string, unknown>;
}
    | {
    type: 'host-feedback';
    text: string;
    metadata?: Record<string, unknown>;
}
    | {
    /**
     * Host-injected capability announcement (e.g. a scripting namespace became
     * available mid-session). Rides on the user message so no extra system turn
     * is needed, but is NOT user-authored: hidden in user-friendly display mode.
     */
    type: 'capability-notice';
    text: string;
    metadata?: Record<string, unknown>;
}
    | {
    type: 'script-result';
    ok: boolean;
    script?: string;
    text: string;
    metadata?: Record<string, unknown>;
};

interface ChatMessage {
    id?: string;
    sessionId?: string;
    role: ChatRole;
    parts?: ChatMessagePart[];
    content?: string;
    createdAt?: Date | string | undefined;
    metadata?: Record<string, unknown>;
}

interface ChatProviderModelInfo {
    id: string;
    label?: string;
    description?: string;
    multimodal?: boolean;
    supportsFiles?: boolean;
    supportsImages?: boolean;
    supportsToolCalls?: boolean;
    capabilities?: ModelCapabilities;
}

type ChatProviderFieldInput = 'text' | 'password' | 'url' | 'textarea' | 'number' | 'boolean' | 'select';

interface ChatProviderFieldOption {
    value: string;
    label: string;
    description?: string;
}

interface ChatProviderConfigField {
    key: string;
    label: string;
    input: ChatProviderFieldInput;
    description?: string;
    placeholder?: string;
    required?: boolean;
    secret?: boolean;
    defaultValue?: unknown;
    options?: ChatProviderFieldOption[];
}

interface ChatProviderTypeRecord {
    id: string;
    label: string;
    description?: string;
    icon?: string;
    adapter: string;
    supportsUploads?: boolean;
    supportsFiles?: boolean;
    supportsImages?: boolean;
    supportsToolCalls?: boolean;
    defaultModelId?: string;
    requiresLogin?: boolean;
    contextId?: string | null;
    authType?: string | null;
    configSchema: ChatProviderConfigField[];
    fixedConfig?: Record<string, unknown>;
    fixedSecrets?: Record<string, unknown>;
    /**
     * Free-form metadata. Reserved keys:
     * - `hidden: true` marks the type as INTERNAL — registered and resolvable
     *   server-side (e.g. by runVisionInference) but excluded from the client
     *   `listProviderTypes` RPC, so it is never offered in the "add provider" UI.
     *   Use for models a plugin drives internally rather than as a chat agent.
     * - `contexts: string[]` restricts contextual availability to a named
     *   allow-list of auth/deployment contexts (SECURE-CONFIG ONLY). Absent/empty
     *   ⇒ unrestricted. Enforced at resolve time in getProviderRuntime and
     *   mirrored as a picker filter in `listProviderTypes`/`listProviders`. Each
     *   listed context MUST have a configured `server.secure.rpcVerifiers.<ctx>`
     *   entry, else the gate degrades closed and refuses to resolve.
     */
    metadata?: Record<string, unknown>;
    source?: 'builtin' | 'plugin' | 'user';
    createdAt?: string;
    updatedAt?: string;
}

type ChatProviderTypeClientRecord = Omit<ChatProviderTypeRecord, 'fixedSecrets'>;

interface CreateProviderTypeInput extends Omit<ChatProviderTypeRecord, 'createdAt' | 'updatedAt'> {}
interface UpdateProviderTypeInput extends Partial<Omit<ChatProviderTypeRecord, 'id' | 'createdAt' | 'updatedAt'>> {
    id: string;
}

interface ChatProviderInstanceRecord {
    id: string;
    typeId: string;
    label: string;
    description?: string;
    icon?: string;
    defaultModelId?: string | null;
    requiresLogin?: boolean;
    contextId?: string | null;
    authType?: string | null;
    supportsUploads?: boolean;
    supportsFiles?: boolean;
    supportsImages?: boolean;
    supportsToolCalls?: boolean;
    config: Record<string, unknown>;
    /**
     * Free-form metadata. Reserved keys:
     * - `hidden: true` marks the instance as INTERNAL — resolvable by id via
     *   getProviderRuntime (so runVisionInference / the pathology analyze driver
     *   keep working) but excluded from the client `listProviders` RPC that
     *   populates the chat provider picker. Managed-provider dedup still sees it,
     *   so it is not re-created on each boot.
     * - `contexts: string[]` restricts contextual availability to a named
     *   allow-list of verifier-backed contexts (SECURE-CONFIG ONLY). The runtime
     *   gate in getProviderRuntime reads this instance-level list first (falling
     *   back to the type's). Absent/empty ⇒ unrestricted.
     * - `managedByPlugin: string`, `managedKey: string`, `autoCreated: true`,
     *   `role: "default-provider"` are stamped by the managed-registration path
     *   (server/providerRegistration.server.ts). `managedKey` and
     *   `managedByPlugin` are the STABLE identity static config references,
     *   since `id` is re-minted on every server start (shared/providerRef.ts).
     *   Beware: these are stamped by the server only on the operator's own
     *   registration path — `createProviderInstance` spreads caller metadata, so
     *   a USER-created instance can carry forged copies of all four. Never treat
     *   them as proof of provenance; check `origin` below. That is exactly why
     *   reference resolution considers operator records only.
     */
    metadata?: Record<string, unknown>;
    /**
     * Trust tier, SERVER-ASSIGNED and never settable from RPC input.
     * - `"operator"` — registered through the server-internal path. Readable by
     *   everyone (this is what makes a service-provided key work), writable by no
     *   RPC. Only these instances receive the provider type's `fixedSecrets`.
     * - `"user"` — created by a caller; readable and writable only by that
     *   principal, and unusable until the user supplies their own key.
     *
     * Sharing used to be expressed as the *absence* of an owner, which meant one
     * bit carried two policies and the write policy defaulted open.
     */
    origin?: 'operator' | 'user';
    createdAt: string;
    updatedAt: string;
    hasSecretOverrides?: boolean;
    hasSecretDefaults?: boolean;
    secretKeys?: string[];
}

type ChatProviderClientRegistration = ChatProviderInstanceRecord;

/**
 * Per-caller BYOK secret status for one provider. Never carries secret
 * values — booleans and key names only. Returned by the
 * get/set/clearProviderUserSecrets RPCs.
 */
interface ProviderUserSecretsStatus {
    providerId: string;
    /** Caller has own stored secrets for this provider (in their user/session scope). */
    hasUserSecrets: boolean;
    /** Names of the caller's stored secret fields. */
    userSecretKeys: string[];
    /** Deployment/admin configured secrets exist (type fixedSecrets or instance overrides). */
    hasAdminSecrets: boolean;
    /** Secret field keys declared by the provider type's configSchema — BYOK-capable when non-empty. */
    secretSchemaKeys: string[];
    /** No admin key and no user key, but the schema declares secret fields. */
    needsKey: boolean;
}

interface SetProviderUserSecretsInput {
    providerId: string;
    /** Patch semantics: '' / null delete the stored field. */
    secrets: Record<string, string | null>;
}

interface CreateProviderInstanceInput {
    typeId: string;
    label: string;
    description?: string;
    icon?: string;
    defaultModelId?: string | null;
    contextId?: string | null;
    authType?: string | null;
    requiresLogin?: boolean;
    config?: Record<string, unknown>;
    secrets?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
}

interface UpdateProviderInstanceInput {
    id: string;
    label?: string;
    description?: string;
    icon?: string;
    defaultModelId?: string | null;
    contextId?: string | null;
    authType?: string | null;
    requiresLogin?: boolean;
    config?: Record<string, unknown>;
    secrets?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
}

interface ChatSession {
    id: string;
    title: string;
    providerId: string;
    providerTypeId?: string | null;
    modelId: string;
    personalityId: string | null;
    contextId: string | null; // provider/runtime context, not viewer context
    createdAt: string;
    updatedAt: string;
    summary: string;
    metadata?: Record<string, unknown> & {
        viewerContextId?: string | null;
        /**
         * The durable identity of `providerId`, stamped server-side at creation.
         * Provider instance ids are re-minted every boot, so this is what lets a
         * persisted session find its provider again. See shared/providerRef.ts.
         */
        providerRef?: { managedKey: string | null; managedByPlugin: string | null; typeId: string | null };
    };
    /**
     * Projection only, set by `listSessions` — never stored. True when nothing in
     * the current registry answers to this session's provider identity, so the
     * transcript is readable but a turn cannot be sent until a provider is picked.
     */
    providerUnavailable?: boolean;
}

interface ChatSessionHydration {
    session: ChatSession;
    messages: ChatMessage[];
    attachments: ChatAttachmentRecord[];
}

interface CreateSessionInput {
    providerId: string;
    modelId: string;
    title?: string;
    personalityId?: string | null;
    personalityPrompt?: string | null;
    contextId?: string | null; // provider/runtime context, not viewer context
    metadata?: Record<string, unknown> & { viewerContextId?: string | null };
}

/**
 * Snapshot of the live viewer state, composed client-side immediately before each
 * turn and rendered into the system prompt server-side. Lets the model answer
 * basic viewer-state questions (open slides, active viewer, zoom, capabilities)
 * without spending a script step on discovery, and defeats stale-viewer
 * hallucinations because it is recomputed on every send.
 */
interface LiveViewerContextZStack {
    /** Number of focal planes (always > 1 when present). */
    count: number;
    /** Currently displayed plane index (0-based). */
    index: number;
    /** Physical spacing between planes in micrometres, when known. */
    spacingUm?: number | null;
    labels?: string[] | null;
}

interface LiveViewerContextSlide extends LiveViewerContextViewportFields {
    /**
     * Opaque per-session viewer handle ("viewer-1", …) under the default `anonymizeViewerContext`
     * posture, or the real viewer uniqueId when anonymization is off. Used verbatim as the
     * join key for tool calls (setActiveViewer / getGlobalInfo / viewer.* / annotations*).
     */
    contextId: string;
    /**
     * Explicit operator-set slide name, or the contextId. Never a filename/path (identifying).
     * Masked to the handle under the `full` anonymization posture and restored for the local user.
     */
    imageName: string;
    isActive: boolean;
    /** Viewer/background handle (or real background id when anonymization is off). */
    background?: string | null;
    /** Compact marker that a cached pathology overview index exists for this slide. */
    pathologyOverview?: LiveViewerContextOverview | null;
}

/**
 * The volatile half of {@link LiveViewerContextSlide}: everything the user changes by
 * panning, zooming or stepping focal planes. Split out because it is re-read on every
 * compose (cheap) while the rest of the slide entry is memoized (not cheap).
 *
 * The raw OpenSeadragon viewport zoom is deliberately NOT here: it is meaningless to the
 * model, cannot be passed to any setter (they all take optical magnification), and reads
 * as an alternative magnification to quote — which is exactly the mistake this shape exists
 * to prevent.
 */
interface LiveViewerContextViewportFields {
    /** What the scalebar shows RIGHT NOW (e.g. 1.5 for 1.5×). Null on an uncalibrated slide. */
    currentMagnification?: number | null;
    /** The slide's native objective power (e.g. 40) — a constant of the slide, not of the view. */
    nativeMagnification?: number | null;
    /** `currentMagnification` rendered as the UI renders it ("20x", "0.5x") — quote it verbatim. */
    magnificationLabel?: string | null;
    /** The literal caption on the on-screen scale bar ("500 μm"), i.e. what the user can read. */
    scalebarText?: string | null;
    /** Focal-plane (z-stack) state; null for single-plane slides. */
    zStack?: LiveViewerContextZStack | null;
    /** The visualization currently drawn over this slide's data; null when none is active. */
    visualization?: LiveViewerContextVisualization | null;
    /**
     * Shader types configured on the BACKGROUND (the scan itself). `["identity"]` for the
     * usual case — the renderer's implicit pass-through, i.e. the raw scan.
     */
    backgroundShaderTypes?: string[] | null;
}

/**
 * What the user is actually looking at, layer-wise. Carried every turn because the
 * alternative — a script round-trip through `application.getGlobalInfo()` — was being
 * paid on every appearance question, and because without it an agent asked to "improve
 * the visualization" has no idea whether one even exists.
 *
 * Deliberately shallow: types and data bindings, not `params`. Choosing new params
 * requires the schema and the data's value range anyway (visualization.getSchema() /
 * probeData), so shipping current param values every turn would cost prompt budget
 * without shortening the work.
 */
interface LiveViewerContextVisualization {
    /** Index into `config.visualizations`, or null when the entry is not persisted there. */
    index: number | null;
    /** Author-set visualization name. Omitted under the `full` anonymization posture. */
    name?: string | null;
    /** One entry per shader layer, in config order. */
    layers: Array<{
        id: string;
        type: string;
        /** Indices into `config.data` this layer renders, when declared in persisted form. */
        dataReferences?: number[] | null;
    }>;
}

/**
 * Compact per-slide marker that a hierarchical pathology overview was built (via
 * pathology.buildOverview) and is cached — a hint that the agent can answer broad
 * "regions with X" queries from pathology.getOverview() instead of re-sweeping.
 * Deliberately tiny: the full tree is fetched on demand, not carried every turn.
 */
interface LiveViewerContextOverview {
    /** Number of described regions across the tree. */
    regionsDescribed: number;
    /** How many levels deep the walk went, counted from 1 (a flat overview is 1). */
    levels: number;
    /** Tissue coverage the overview reported (0..1), over whatever `coverageScope` names. */
    slideCoverage: number;
    /**
     * What the cached walk actually covered. "whole-slide" is a slide-wide map; anything
     * else means it was restricted to one area, and both `slideCoverage` and the tree
     * describe that area only. Carried here because the marker is what decides whether the
     * agent reuses the cached run — reusing a viewport-scoped walk to answer a slide-wide
     * question is exactly the mistake this field exists to prevent.
     */
    coverageScope: 'whole-slide' | 'current-view' | 'region';
    /**
     * False when the cached walk did not EXAMINE the tissue — some question was left
     * unanswered or was only ever met at too coarse a resolution. Not a statement about the
     * render (the overview reports that separately as `surveyComplete`): a cached run with
     * this false is one to continue or redo, never one to answer from.
     */
    isComplete: boolean;
    /** True when a budget cap stopped the walk early (the map is partial). */
    truncated: boolean;
    /** ISO timestamp the overview was built (freshness). */
    builtAtIso: string;
    /**
     * The feature the overview hunted for, if any. Free-form assistant text, so it is
     * clamped to 512 characters on the wire (the cached overview keeps the full string).
     */
    query?: string | null;
    /** One-line gist of the highest-interest finding (tissue description only). */
    gist?: string | null;
    /**
     * True when the overview knew the slide's stain and/or specimen site. False means the
     * walk ran blind and its findings are structure-only — the agent should ask the user
     * for those before trusting it. Deliberately a BOOLEAN: the values themselves are
     * clinical payload and stay out of the every-turn live context.
     */
    contextKnown: boolean;
    /** Count of caveats on the overview (unparsed scores, unknown context, truncation). */
    warningCount?: number;
    /**
     * How many questions the cached run actually asked. Together with `checklistSource`
     * this is what decides whether the cached overview answers the kind of question being
     * asked now, or whether a new one is worth paying for.
     *
     * Counts only — the feature LABELS are clinical payload and stay out of the
     * every-turn live context, exactly like the stain and site values above.
     */
    checklistFeatures?: number;
    /**
     * Where those questions came from. `"fallback"` means the run had no specific query
     * to derive them from and scored regions generically — a reason to re-run with a
     * precise query rather than to answer from it.
     */
    checklistSource?: 'explicit' | 'derived' | 'fallback' | null;
    /** Questions the run settled at an adequate resolution. */
    featuresResolved?: number;
    /**
     * Questions no region was ever read closely enough to answer. These must never be
     * reported as negative findings.
     */
    featuresUnderResolved?: number;
    /** True when part of the tissue was never surveyed — absence of a finding is not evidence. */
    surveyIncomplete?: boolean;
}

interface LiveViewerContextNamespace {
    name: string;
    granted: boolean;
}

interface LiveViewerContextDriver {
    id: string;
    label: string;
    local: boolean;
    features: string[];
}

interface LiveViewerContext {
    composedAt: string;
    activeViewerId: string | null;
    viewerCount: number;
    viewers: LiveViewerContextSlide[];
    loadedNamespaces: LiveViewerContextNamespace[];
    pathologyDrivers?: LiveViewerContextDriver[];
}

// Re-exported node/result types are defined in the pathology-foundation module; the
// chat SDK only carries the compact LiveViewerContextOverview marker above.

/**
 * Parsed payload of an in-chat region link (`[label](#xopat-region?viewer=..&x=..&y=..&w=..&h=..)`) —
 * the assistant's clickable "go there" affordance. Coordinates are level-0 image pixels
 * (parent-global for virtual-region splits), x/y the top-left corner. `viewer` carries the
 * model-facing contextId (an anonymization handle under the default posture) and is resolved
 * back to the real viewer uniqueId by the chat module before navigating.
 */
interface ChatRegionLinkPayload {
    viewer?: string | null;
    x: number;
    y: number;
    w?: number | null;
    h?: number | null;
    /** Focal-plane (z-stack) index to switch to before framing; only for z-stack slides. */
    z?: number | null;
}

interface SendTurnInput {
    sessionId: string;
    /**
     * Sent in full only when the server does not already hold this manifest —
     * otherwise `allowedScriptApiHash` addresses it. See shared/manifest-handle.ts.
     */
    allowedScriptApi?: AllowedScriptApiManifest;
    /**
     * Content hash of `allowedScriptApi` (shared `hashScriptApiManifest`). With no
     * inline manifest the server resolves it from its bounded per-principal cache;
     * a miss answers `CHAT_MANIFEST_MISS` and the client retries once inline.
     */
    allowedScriptApiHash?: string;
    personalityId?: string | null;
    personalityPrompt?: string | null;
    executionMode?: 'host' | 'viewer-script' | 'plain';
    maxRecentMessages?: number;
    maxInputMessages?: number;
    liveViewerContext?: LiveViewerContext;
    /**
     * Namespaces the model already discovered this session (used/described/hinted).
     * The server renders them with FULL signatures in a stable system block placed
     * before the volatile live-context block, and persists the merged set into the
     * session metadata. Sorted + monotonic client-side for prompt-cache stability;
     * server-side the list is bounded and intersected with `allowedScriptApi`.
     */
    expandedNamespaces?: string[];
    /**
     * Namespaces to render in FULL unconditionally (deployment knob, static meta
     * `fullPromptNamespaces`). Prompt-shaping only; server bounds it and intersects
     * with `allowedScriptApi`. Absent → the server's default core set.
     */
    fullPromptNamespaces?: string[];
    /**
     * Not-yet-synced messages folded into the turn request — replaces the separate
     * appendMessages RPC per assistant-loop step. Every message MUST carry a client
     * id: the store dedups by id, which is what makes a retried turn (whose earlier
     * attempt persisted the delta but failed later) idempotent.
     */
    messagesDelta?: ChatMessage[];
    /**
     * Client-proposed id for the assistant reply (`msg_<8-64 [A-Za-z0-9-]>`).
     * Streaming convergence anchor: on a client cutoff (fence early-exit, stop)
     * the server persists the partial under this id while the client synthesizes
     * the same message locally — the next turn's delta + store id-dedup converge
     * both sides on one record. Invalid values are ignored.
     */
    assistantMessageId?: string;
    /**
     * Per-turn override of the script-emission surface. `'fence'` suppresses the
     * `run_viewer_script` tool for THIS turn only, forcing a plain ```xopat-script block —
     * a host escalation after a corrupted or repeated script. It is NEVER cached as a
     * capability verdict: the model's tool support is unchanged, only this one request.
     */
    scriptTransport?: 'auto' | 'fence';
    /**
     * Client-observed damage to the model's own output for this session — a short census phrase
     * such as ``every `]` is missing``. Sent once, when the client concludes it is not a one-off.
     * The server clamps it, stores it on the session, and from then on renders a standing advisory
     * and keeps the turn on the fence surface, so the verdict survives a page reload.
     *
     * Prompt-shaping only: it can restrict how the model is asked to answer, never what the caller
     * is allowed to do.
     */
    transportDamage?: string;
}

interface ChatTurnResult {
    message: ChatMessage;
    session: ChatSession;
    /**
     * Token usage for THIS upstream model call — one step of an assistant loop, not the
     * whole user message. Grouping into "what did my last message cost" happens on the
     * client, which is the only side that knows where one message ends.
     *
     * Every field is optional: a provider that reports no cache accounting omits the
     * cache keys entirely, which must render as "not measured" rather than as zero.
     */
    usage?: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        /** Prompt tokens NOT served from cache — the denominator of a hit rate. */
        noCacheTokens?: number;
        /** Prompt tokens served from cache, billed at a large discount. */
        cacheReadTokens?: number;
        /** Prompt tokens written into the cache, billed at a premium. */
        cacheWriteTokens?: number;
    };
    capabilities?: ModelCapabilities;
    /** How many messagesDelta entries are persisted server-side (echoed so the client advances its sync cursor). */
    persistedDeltaCount?: number;
    /**
     * The server is holding this turn's scripting manifest and will resolve it
     * from `allowedScriptApiHash` next time. Absent/false means keep sending it
     * inline — a deployment with no cache must not be handed a handle it will
     * always miss.
     */
    manifestCached?: boolean;
}

/**
 * How a turn ended. `rendered` says whether the user got a message out of it; a turn
 * that ends with nothing rendered and no stop behind it is a bug, not an outcome.
 */
interface ChatTurnOutcome {
    kind: "answered" | "stopped" | "error";
    /** Which exit fired — carried into the console, the diagnostic bubble and the turn event. */
    reason: string;
    rendered: boolean;
}

/** Where a turn came in from. Free-form so external drivers can label themselves. */
type ChatTurnSource = "user" | "voice" | "api" | (string & {});

/** Payload of the `turn-start` module event. */
interface ChatTurnStartPayload {
    sessionId: string | null;
    userText: string;
    source: ChatTurnSource;
}

/** Payload of the `turn-complete` module event — raised once per turn, on EVERY terminal path. */
interface ChatTurnCompletePayload extends ChatTurnStartPayload {
    outcome: ChatTurnOutcome;
    /** Snapshot of the client transcript at the moment the turn ended. */
    messages: ChatMessage[];
    /** Present when the turn ended by throwing rather than by a loop outcome. */
    error?: unknown;
}

/**
 * Payload of the `utterance-appended` module event — raised when a user
 * utterance is appended to the transcript WITHOUT running an assistant turn
 * (transcript-only mode / `appendTranscriptUtterance`). Real turns raise
 * `turn-start`/`turn-complete` instead; `messages-changed` fires for both.
 */
interface ChatUtteranceAppendedPayload {
    sessionId: string | null;
    text: string;
    source: ChatTurnSource;
    message: ChatMessage;
    /** False when the server-side persist failed and the message is session-local only. */
    persisted: boolean;
}

/** Payload of the `messages-changed` module event. */
interface ChatMessagesChangedPayload {
    sessionId: string | null;
    messages: ChatMessage[];
    /** What moved the transcript: a single append, a full hydration, or a reset. */
    change: "append" | "replace" | "clear";
    /** The appended message, for `change === "append"` only. */
    message?: ChatMessage;
}

/** Payload of the `session-changed` module event. */
interface ChatSessionChangedPayload {
    sessionId: string | null;
    session: ChatSession | null;
    reason: "created" | "loaded" | "cleared";
}

/**
 * Payload of the `voice-partial` module event: provisional live text of the
 * utterance being spoken. Display only — never the transcript.
 */
interface ChatVoicePartialPayload {
    /** The utterance in progress, as heard so far. Replaces the previous partial. */
    text: string;
    provisional: true;
    /** True once the live recognizer closed this utterance; the next partial starts a new one. */
    settled: boolean;
    /** Index the next `voice-segment` of this capture will carry. */
    segmentIndex: number;
}

/** Payload of the `voice-segment` module event. */
interface ChatVoiceSegmentPayload {
    text: string;
    /** Turn index within the current continuous capture; `-1` for one-shot dictation. */
    index: number;
    /** Whether the segment passed the noise/language gates and will be submitted. */
    accepted: boolean;
    /**
     * "once" = one-shot dictation, "continuous" = hands-free segment,
     * "flush" = a segment salvaged from a shutdown path that could not append it
     * to the transcript (`accepted: true`, `index: -1`) — accepted speech that
     * never became a chat message. A flush emits one event PER SEGMENT, matching
     * the texts already reported in `continuous` mode, so an observer buffering
     * speech can recognise the repeat instead of banking it twice.
     *
     * "discarded" = a RETRACTION (`accepted: false`, `index: -1`): the user threw
     * away a held draft, so speech already reported as accepted must be taken back
     * out of any buffer that banked it. Also emitted per piece, with the same texts
     * as the original `continuous` events, so the match is exact. It is the only
     * mode that asks an observer to REMOVE text rather than add it.
     */
    mode: "once" | "continuous" | "flush" | "discarded";
    /**
     * What the segment was made of and what it cost, when the recognizer reported it
     * (`continuous` mode only — a flush or a retraction re-reports existing text and
     * has no capture of its own).
     *
     * This is what separates a BAD MODEL from BAD AUDIO in a session trace. Without it
     * a three-word transcript of ten seconds of speech and a three-word transcript of a
     * three-word utterance are the same event, which is why attributing the
     * whisper-large-v3 segment collapse needed the source rather than the dump.
     */
    metrics?: {
        /** Wall-clock length of the captured segment, silence included. */
        audioMs?: number;
        /** Detected voiced duration within it. `audioMs` >> `voicedMs` = mostly silence. */
        voicedMs?: number;
        /** False when Web Audio was unavailable, so the two above are absent, not zero. */
        tracked?: boolean;
        /** Encoded audio actually sent to the driver. */
        bytes?: number;
        /** Driver round-trip for this segment. */
        latencyMs?: number;
        /** First to last detected speech (ms) — the ratio rule's denominator. */
        speechSpanMs?: number;
        /** Loudest sample 0..1; 0 is digital silence, which is never uploaded. */
        maxPeak?: number;
        /** The trailing-silence window that cuts a segment (ms). */
        silenceMs?: number;
        /** Audio this recording shared with its successor (ms); trimmed at the seam after transcription. */
        overlapMs?: number;
        /** Audio duration the backend measured (ms), when it reports one. */
        reportedDurationMs?: number;
        /** Rolling-context characters the decoder was primed with. */
        contextChars?: number;
        /** The driver/model that ANSWERED — never the configured one. */
        driverId?: string;
        model?: string;
        /** Whisper's own decode verdicts (verbose_json backends). */
        noSpeechProb?: number;
        avgLogprob?: number;
        compressionRatio?: number;
        /** Text filters that altered the raw decode. */
        filtered?: string[];
        probe?: boolean;
        failOpen?: boolean;
        flush?: boolean;
    };
}

/** Payload of the `voice-transcribing` module event (segment transcription start/end). */
interface ChatVoiceTranscribingPayload {
    /** True when transcription begins; false when it ends (success or failure). */
    active: boolean;
}

/** Payload of the `voice-error` module event (transcription failed outright). */
interface ChatVoiceErrorPayload {
    message: string;
    /** True for a driver-configuration error that will keep failing until fixed. */
    permanent: boolean;
    code?: string;
    /**
     * The voice layer is already recovering from this and capture is expected to
     * come back on its own (e.g. a stalled session being re-opened in place).
     * A consumer should show it as a transient notice — not a failure, and never a
     * sticky error: the dictation has not ended and nothing has been lost.
     */
    recoverable?: boolean;
}

/**
 * Payload of the `voice-state` module event. Fired on every voice on/off
 * transition (manual dictation start/stop, hands-free arm/disarm, and every
 * self-shutoff: inactivity, watchdog, session end, Send-flush) so an external
 * observer can track the shared capture instead of polling a one-time flag.
 */
interface ChatVoiceStatePayload {
    /** True while any capture (manual or hands-free) is running. */
    listening: boolean;
    /** True while hands-free (conversation) mode owns the microphone. */
    auto: boolean;
    /**
     * True while hands-free is armed but the microphone is released because the user
     * is editing the composer draft (`auto: true`, `listening: false`). Sending — or
     * emptying the box — resumes capture; nothing said meanwhile is dropped, it is
     * parked and queued with the resume.
     */
    paused: boolean;
}

/**
 * Payload of the `voice-hold` module event.
 *
 * Hands-free capture keeps listening while the assistant computes. Speech that
 * completes after the assistant has been busy longer than `voice.busyHoldMs` is no
 * longer assumed to be addressed to it — instead of being auto-submitted with the
 * next message it is HELD as an editable composer draft until the user sends it
 * (Enter / Send / a spoken confirm phrase) or drops it. `active: false` fires on
 * both endings; a discard additionally reports the words as `mode: "discarded"`
 * `voice-segment`s, so an observer that already banked them takes them back out.
 * A discard also resumes the microphone when it was paused for editing.
 */
interface ChatVoiceHoldPayload {
    active: boolean;
    /** The held text as transcribed, when opening/extending the hold. */
    text: string;
}

/**
 * A phase of the chat panel that makes the user wait. Every indicator (header progress bar,
 * status line, disabled controls, session picker) derives from the set of running phases —
 * see `ui/ChatBusy.ts`. Ordered by priority: the first running one supplies the status text.
 */
type ChatBusyKind =
    | "turn"
    | "session-load"
    | "session-create"
    | "login"
    | "attachment"
    | "models"
    | "sessions"
    | "provider"
    | "boot";

/** Payload of the `busy-changed` module event. Both fields are empty exactly when idle. */
interface ChatBusyChangedPayload {
    /** Distinct running phases, highest priority first. */
    kinds: ChatBusyKind[];
    /** The phase whose text the status line is showing. */
    primary: ChatBusyKind | null;
}

interface SessionListResult {
    sessions: ChatSession[];
}

interface ProviderTypeListResult {
    providerTypes: ChatProviderTypeClientRecord[];
}

interface ProviderListResult {
    providers: ChatProviderClientRegistration[];
}

interface ProviderModelListResult {
    providerId?: string;
    providerTypeId?: string;
    models: ChatProviderModelInfo[];
    /**
     * The catalogue is empty because a required credential is configured nowhere
     * (no operator key, no BYOK key) — the server made NO upstream call. Distinct
     * from a discovery failure, which rejects.
     */
    needsKey?: boolean;
    missingSecretKeys?: string[];
}

type ScriptNamespaceConsentState = Record<string, { title: string; granted: boolean; description?: string; sensitive?: boolean }>;

/**
 * Chat scripting-access posture: grant every non-sensitive namespace (default), grant everything
 * including the patient namespace, or curate per-namespace grants explicitly.
 */
type ScriptConsentMode = 'all-but-sensitive' | 'all' | 'custom';

type ChatConfigShape = {
    personalities?: ChatPersonality[];
    defaultPersonalityId?: string;
};
