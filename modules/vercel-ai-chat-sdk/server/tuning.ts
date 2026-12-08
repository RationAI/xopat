/**
 * Chat server tuning — one place, sourced from the SERVER CONFIG, not the process
 * environment.
 *
 * Every knob here used to be its own `XOPAT_CHAT_*` env var. That made a
 * deployment un-self-describing (nothing in `env.json` said the chat turn budget
 * had been raised), un-templatable, and invisible to `requiredConfig`. Values now
 * come from the module's server config:
 *
 *   core.server.secure.modules["vercel-ai-chat-sdk"].tuning   (deployer)
 *   modules/vercel-ai-chat-sdk/server.json -> "tuning"        (author, empty by default)
 *
 * Precedence: CHAT_TUNING_DEFAULTS  <  deprecated env var  <  config.
 *
 * That order is what makes the migration non-breaking: a deployment still setting
 * `XOPAT_CHAT_MAX_RETRIES` keeps its value (with a one-time deprecation warning),
 * and only an explicit config entry — a decision someone made — overrides it. It
 * is also why `server.json` ships an EMPTY tuning block instead of restating the
 * defaults: a default written there would read as a decision and silently win.
 *
 * See modules/vercel-ai-chat-sdk/README.md.
 */

export interface ChatTuning {
    /** Whole-turn deadline, deliberately inside the RPC policy timeout. */
    turnBudgetMs: number;
    /** Per-attempt ceiling for a single upstream call. */
    attemptTimeoutMs: number;
    /** SDK retries for transport-level stalls (a clear error never retries). */
    maxRetries: number;
    /** Deprecated no-op: capability probing was removed (media support is learned from real turns). Still parsed so existing configs stay valid. */
    probeBudgetMs: number;
    /** Attachment bytes that may be inlined into a model message. */
    maxInlineAttachmentBytes: number;
    /** Output budget for one assistant turn (shared with reasoning tokens). */
    maxOutputTokens: number;
    /** Byte budget of the decoded-media cache. */
    decodedMediaCacheBytes: number;
    /**
     * Reasoning effort asked of the model (AI SDK 7's portable setting).
     * `provider-default` sends nothing, which for a thinking model means extended
     * thinking — correct answers, but minutes of silence on questions that did not
     * need it. Overridable per provider through instance/type metadata.
     */
    reasoning: 'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    /** Token streaming. `false` runs sendTurnStream buffered inside the envelope. */
    streaming: boolean;
    /** Session retention. */
    sessionTtlMs: number;
    maxSessions: number;
    maxMessagesPerSession: number;
    maxAttachmentsPerSession: number;
    /** Keep pre-principal (unowned) sessions on migration instead of dropping them. */
    keepLegacySessions: boolean;
    /**
     * Emit attachment BYTES on the transcript channel.
     *
     * The transcript itself is governed by the log channel
     * (`module.vercel-ai-chat-sdk:transcript`); this is the separate question of
     * whether the images and uploads go with it. On by default so a deployment
     * that turned the transcript on gets a readable one, and refusable here for
     * a deployment that wants the words without the pixels. The destination can
     * refuse them too — a `url` destination always does, having nowhere to put
     * them. See server/LOGGING.md.
     */
    transcriptAttachments: boolean;
}

const MODULE_ID = 'vercel-ai-chat-sdk';

export const CHAT_TUNING_DEFAULTS: ChatTuning = {
    turnBudgetMs: 540_000,
    attemptTimeoutMs: 300_000,
    maxRetries: 1,
    probeBudgetMs: 25_000,
    maxInlineAttachmentBytes: 512 * 1024,
    maxOutputTokens: 16384,
    decodedMediaCacheBytes: 64 * 1024 * 1024,
    reasoning: 'provider-default',
    streaming: true,
    sessionTtlMs: 72 * 60 * 60 * 1000,
    maxSessions: 2000,
    maxMessagesPerSession: 500,
    maxAttachmentsPerSession: 200,
    keepLegacySessions: false,
    transcriptAttachments: true,
};

/** Lower bounds — a config typo must not produce a 0ms budget. */
const FLOORS: Partial<Record<keyof ChatTuning, number>> = {
    turnBudgetMs: 30_000,
    attemptTimeoutMs: 15_000,
    maxRetries: 0,
    probeBudgetMs: 5_000,
    maxInlineAttachmentBytes: 16 * 1024,
    maxOutputTokens: 256,
    decodedMediaCacheBytes: 4 * 1024 * 1024,
    sessionTtlMs: 60_000,
    maxSessions: 1,
    maxMessagesPerSession: 1,
    maxAttachmentsPerSession: 0,
};

/** Deprecated env var -> tuning key. Removed once deployments have migrated. */
const LEGACY_ENV: Record<string, keyof ChatTuning> = {
    XOPAT_CHAT_TURN_TIMEOUT_MS: 'turnBudgetMs',
    XOPAT_CHAT_SENDTURN_TIMEOUT_MS: 'turnBudgetMs',
    XOPAT_CHAT_ATTEMPT_TIMEOUT_MS: 'attemptTimeoutMs',
    XOPAT_CHAT_MAX_RETRIES: 'maxRetries',
    XOPAT_CHAT_PROBE_TIMEOUT_MS: 'probeBudgetMs',
    XOPAT_CHAT_MAX_INLINE_ATTACHMENT_BYTES: 'maxInlineAttachmentBytes',
    XOPAT_CHAT_MAX_OUTPUT_TOKENS: 'maxOutputTokens',
    XOPAT_CHAT_DECODED_MEDIA_CACHE_BYTES: 'decodedMediaCacheBytes',
    XOPAT_CHAT_SESSION_TTL_MS: 'sessionTtlMs',
    XOPAT_CHAT_MAX_SESSIONS: 'maxSessions',
    XOPAT_CHAT_MAX_MESSAGES_PER_SESSION: 'maxMessagesPerSession',
    XOPAT_CHAT_MAX_ATTACHMENTS_PER_SESSION: 'maxAttachmentsPerSession',
    XOPAT_CHAT_STREAMING: 'streaming',
    XOPAT_CHAT_KEEP_LEGACY_SESSIONS: 'keepLegacySessions',
};

const warnedEnv = new Set<string>();

function xs(): any {
    return (globalThis as any).XOPAT_SERVER;
}

/** The module's own logger; falls back to console when core is older. */
export function chatLog(sub?: string): any {
    const api = xs();
    const channel = sub ? `module.${MODULE_ID}:${sub}` : `module.${MODULE_ID}`;
    if (api?.log) return api.log(channel);
    const prefix = `[${channel}]`;
    return {
        trace: () => {}, // no broker ⇒ no place for trace-level records
        debug: (...a: any[]) => console.debug(prefix, ...a),
        info: (...a: any[]) => console.log(prefix, ...a),
        warn: (...a: any[]) => console.warn(prefix, ...a),
        error: (...a: any[]) => console.error(prefix, ...a),
        sensitive: () => {},
        // No broker ⇒ nowhere to put bytes either. Present so a caller never has
        // to feature-detect the logger it was handed.
        attachment: () => {},
        isEnabled: () => false,
        child: () => chatLog(sub),
        time: () => () => undefined,
    };
}

function readBool(value: unknown, fallback: boolean): boolean {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
    return fallback;
}

const REASONING_EFFORTS: ChatTuning['reasoning'][] =
    ['provider-default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/** A misspelled effort must fall back, not reach the SDK as an invalid literal. */
function readReasoning(value: unknown, fallback: ChatTuning['reasoning']): ChatTuning['reasoning'] {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const match = REASONING_EFFORTS.find((effort) => effort === text);
    if (text && !match) {
        chatLog().warn(`Ignoring unknown tuning.reasoning '${value}'; expected one of ${REASONING_EFFORTS.join(', ')}.`);
    }
    return match || fallback;
}

function readNumber(value: unknown, fallback: number, floor?: number): number {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw < 0) return fallback;
    const rounded = Math.floor(raw);
    return floor === undefined ? rounded : Math.max(floor, rounded);
}

function legacyEnvOverrides(): Partial<Record<keyof ChatTuning, unknown>> {
    const env = (globalThis as any)?.process?.env || {};
    const out: Partial<Record<keyof ChatTuning, unknown>> = {};
    for (const [name, key] of Object.entries(LEGACY_ENV)) {
        const raw = env[name];
        if (raw === undefined || raw === null || raw === '') continue;
        // `XOPAT_CHAT_STREAMING=on` is the documented "leave it alone" value; only
        // an explicit off is an override worth warning about.
        if (name === 'XOPAT_CHAT_STREAMING') {
            out.streaming = String(raw).toLowerCase() !== 'off';
        } else if (name === 'XOPAT_CHAT_KEEP_LEGACY_SESSIONS') {
            out.keepLegacySessions = String(raw) === '1';
        } else {
            out[key] = raw;
        }
        if (!warnedEnv.has(name)) {
            warnedEnv.add(name);
            chatLog().warn(
                `${name} is DEPRECATED and will be removed. Move it to ` +
                `core.server.secure.modules["${MODULE_ID}"].tuning.${key} — see modules/${MODULE_ID}/README.md.`
            );
        }
    }
    return out;
}

let cached: { signature: string; value: ChatTuning } | null = null;

/**
 * The effective tuning.
 *
 * Pass a request `ctx` when you have one (live per-request config); without it the
 * published config snapshot is used, which is what makes this usable from lazily
 * constructed state (stores, caches) that has no request in scope.
 */
export function getChatTuning(ctx?: any): ChatTuning {
    const api = xs();
    let configured: any = {};
    try {
        configured = (ctx && api?.getSecureModuleConfig
            ? api.getSecureModuleConfig(ctx, MODULE_ID)
            : api?.getStaticModuleConfig?.(MODULE_ID)) || {};
    } catch {
        configured = {};
    }
    const tuning = (configured.tuning && typeof configured.tuning === 'object') ? configured.tuning : {};
    const legacy = legacyEnvOverrides();
    // Config wins over the deprecated env vars — an operator who migrated a value
    // must not be silently overridden by a leftover variable in a compose file.
    const merged: Record<string, unknown> = { ...legacy, ...tuning };

    const signature = JSON.stringify(merged);
    if (cached && cached.signature === signature) return cached.value;

    const d = CHAT_TUNING_DEFAULTS;
    const value: ChatTuning = {
        turnBudgetMs: readNumber(merged.turnBudgetMs, d.turnBudgetMs, FLOORS.turnBudgetMs),
        attemptTimeoutMs: readNumber(merged.attemptTimeoutMs, d.attemptTimeoutMs, FLOORS.attemptTimeoutMs),
        maxRetries: readNumber(merged.maxRetries, d.maxRetries, FLOORS.maxRetries),
        probeBudgetMs: readNumber(merged.probeBudgetMs, d.probeBudgetMs, FLOORS.probeBudgetMs),
        maxInlineAttachmentBytes: readNumber(merged.maxInlineAttachmentBytes, d.maxInlineAttachmentBytes, FLOORS.maxInlineAttachmentBytes),
        maxOutputTokens: readNumber(merged.maxOutputTokens, d.maxOutputTokens, FLOORS.maxOutputTokens),
        decodedMediaCacheBytes: readNumber(merged.decodedMediaCacheBytes, d.decodedMediaCacheBytes, FLOORS.decodedMediaCacheBytes),
        reasoning: readReasoning(merged.reasoning, d.reasoning),
        streaming: readBool(merged.streaming, d.streaming),
        sessionTtlMs: readNumber(merged.sessionTtlMs, d.sessionTtlMs, FLOORS.sessionTtlMs),
        maxSessions: readNumber(merged.maxSessions, d.maxSessions, FLOORS.maxSessions),
        maxMessagesPerSession: readNumber(merged.maxMessagesPerSession, d.maxMessagesPerSession, FLOORS.maxMessagesPerSession),
        maxAttachmentsPerSession: readNumber(merged.maxAttachmentsPerSession, d.maxAttachmentsPerSession, FLOORS.maxAttachmentsPerSession),
        keepLegacySessions: readBool(merged.keepLegacySessions, d.keepLegacySessions),
        transcriptAttachments: readBool(merged.transcriptAttachments, d.transcriptAttachments),
    };
    cached = { signature, value };
    return value;
}

// ---------------------------------------------------------------------------
// One-shot inference (`runVisionInference` / `runTranscription`)
// ---------------------------------------------------------------------------

/** A reasoning effort AI SDK 7 accepts (`provider-default` = send nothing). */
export type ReasoningEffort = ChatTuning['reasoning'];

/** The effort named by `value`, or null for anything AI SDK 7 does not accept. */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort | null {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return REASONING_EFFORTS.find((effort) => effort === text) || null;
}

/** OpenAI `service_tier` values the `@ai-sdk/openai` provider accepts. */
export const SERVICE_TIERS = ['auto', 'flex', 'priority', 'default'] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** Server admission budget for one inference RPC (deployment-wide; the runtime divides it per worker). */
export interface InferenceBudget {
    maxConcurrency: number;
    queueLimit: number;
}

export type InferenceBudgetKind = 'vision' | 'transcription' | 'realtime';

/** Today's hardcoded budgets — the defaults, so an unconfigured deployment is unchanged. */
export const INFERENCE_BUDGET_DEFAULTS: Readonly<Record<InferenceBudgetKind, InferenceBudget>> = Object.freeze({
    vision: Object.freeze({ maxConcurrency: 4, queueLimit: 16 }),
    transcription: Object.freeze({ maxConcurrency: 4, queueLimit: 16 }),
    // Open live-transcription sockets (`transcribe-live`). A socket does not
    // queue — over the cap it is refused — so `queueLimit` is unused here.
    realtime: Object.freeze({ maxConcurrency: 4, queueLimit: 0 }),
});

const BUDGET_BOUNDS = { maxConcurrency: [1, 256], queueLimit: [0, 4096] } as const;

function readBudgetValue(value: unknown, fallback: number, [min, max]: readonly [number, number], label: string): number {
    if (value === undefined || value === null || value === '') return fallback;
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw < min) {
        chatLog().warn(`Ignoring invalid ${label} '${String(value)}'; expected a number >= ${min}. Using ${fallback}.`);
        return fallback;
    }
    return Math.min(max, Math.floor(raw));
}

/** Last parsed budget per kind, keyed by its config block — a re-parse (and its warnings) only on change. */
const budgetLast: Record<InferenceBudgetKind, { signature: string; value: InferenceBudget } | null> = {
    vision: null,
    transcription: null,
    realtime: null,
};

/**
 * Admission budget for an inference RPC, from
 * `core.server.secure.modules["vercel-ai-chat-sdk"].inference.<kind>`.
 *
 * Read per request, for the request's own deployment: the core runtime copies a
 * method's policy once per request and hands that copy to both acquire and
 * release, so the two always agree without a process-wide memo. With named
 * deployments, a per-deployment override applies to that deployment's requests,
 * but the gate's in-flight count is per method and shared by every deployment of
 * the process — an override is a cap on the shared count, not a private pool.
 */
export function getInferenceBudget(kind: InferenceBudgetKind): InferenceBudget {
    const fallback = INFERENCE_BUDGET_DEFAULTS[kind];
    let block: any = {};
    try {
        const configured = xs()?.getStaticModuleConfig?.(MODULE_ID) || {};
        const candidate = configured?.inference?.[kind];
        if (candidate && typeof candidate === 'object') block = candidate;
    } catch {
        block = {};
    }
    const signature = JSON.stringify([block.maxConcurrency ?? null, block.queueLimit ?? null]);
    const last = budgetLast[kind];
    if (last && last.signature === signature) return last.value;
    const value: InferenceBudget = Object.freeze({
        maxConcurrency: readBudgetValue(block.maxConcurrency, fallback.maxConcurrency, BUDGET_BOUNDS.maxConcurrency, `inference.${kind}.maxConcurrency`),
        queueLimit: readBudgetValue(block.queueLimit, fallback.queueLimit, BUDGET_BOUNDS.queueLimit, `inference.${kind}.queueLimit`),
    });
    budgetLast[kind] = { signature, value };
    return value;
}

/**
 * Operator policy for what a `runVisionInference` caller may ask for.
 *
 * The request may name a reasoning effort or a service tier, but only one the
 * operator listed: both change cost and latency on the operator's account, and
 * the caller is a browser (AGENTS.md §7 — the allow-list is server config, never
 * session config). Empty lists (the default) mean the request fields are ignored.
 */
export interface InferencePolicy {
    allowedReasoningEfforts: ReasoningEffort[];
    /** Applied when the request names none (or a refused one). Null = send nothing (today). */
    defaultReasoningEffort: ReasoningEffort | null;
    allowedServiceTiers: ServiceTier[];
}

function readList<T extends string>(value: unknown, normalize: (v: unknown) => T | null, label: string): T[] {
    if (!Array.isArray(value)) return [];
    const out: T[] = [];
    for (const entry of value) {
        const v = normalize(entry);
        if (v) { if (!out.includes(v)) out.push(v); }
        else chatLog().warn(`Ignoring unknown ${label} entry '${String(entry)}'.`);
    }
    return out;
}

/** The tier named by `value`, or null for anything the OpenAI provider does not accept. */
export function normalizeServiceTier(value: unknown): ServiceTier | null {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return (SERVICE_TIERS as readonly string[]).includes(text) ? (text as ServiceTier) : null;
}

let policyLast: { signature: string; value: InferencePolicy } | null = null;

/**
 * The inference policy for this request (live per-request config when `ctx` is
 * given). Parsed only when the config block changes, so an operator typo warns
 * once per change rather than on every request.
 */
export function getInferencePolicy(ctx?: any): InferencePolicy {
    const api = xs();
    let block: any = {};
    try {
        const configured = (ctx && api?.getSecureModuleConfig
            ? api.getSecureModuleConfig(ctx, MODULE_ID)
            : api?.getStaticModuleConfig?.(MODULE_ID)) || {};
        if (configured?.inference && typeof configured.inference === 'object') block = configured.inference;
    } catch {
        block = {};
    }
    const signature = JSON.stringify([
        block.allowedReasoningEfforts ?? null, block.defaultReasoningEffort ?? null, block.allowedServiceTiers ?? null,
    ]);
    if (policyLast && policyLast.signature === signature) return policyLast.value;
    const efforts = readList(block.allowedReasoningEfforts, normalizeReasoningEffort, 'inference.allowedReasoningEfforts')
        .filter((e) => e !== 'provider-default');
    const def = normalizeReasoningEffort(block.defaultReasoningEffort);
    const value: InferencePolicy = Object.freeze({
        allowedReasoningEfforts: efforts,
        defaultReasoningEffort: def && def !== 'provider-default' ? def : null,
        allowedServiceTiers: readList(block.allowedServiceTiers, normalizeServiceTier, 'inference.allowedServiceTiers'),
    });
    policyLast = { signature, value };
    return value;
}
