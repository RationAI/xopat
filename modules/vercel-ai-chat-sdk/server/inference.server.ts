import { generateText, Output, NoObjectGeneratedError, jsonSchema as toJsonSchema } from 'ai';
import { ChatServerRegistry, resolveUserScope, normalizeContexts, isProviderAccessError, CHAT_ERR_UNKNOWN_PROVIDER, assertLanguageModelCompatible, type ResolvedTranscriptionModel } from './chatRegistry.server';
import type { TranscriptionModelV4 } from '@ai-sdk/provider';
import { createTimeoutLinkedSignal, errorText } from './abort-utils';
import { compareProviderCandidates, isOperatorRecord } from '../shared/providerRef';
// The biasing-prompt allowance (default 0 = dropped) and why: see the module's own doc.
// The shipped adapters copy `providerDefaults.transcriptionPromptMaxChars` into the
// type's `fixedConfig`; before that plumbing existed the key documented here reached
// nothing, and every deployment silently ran without a prompt.
import { promptCapFor } from '../shared/transcriptionPrompt';
import {
    chatLog, getInferenceBudget, getInferencePolicy, normalizeReasoningEffort, normalizeServiceTier,
    type InferenceBudgetKind, type ReasoningEffort, type ServiceTier,
} from './tuning';
import { logVisionCall } from './vision-log';

/**
 * The vision audit channel: one record + the reviewed image per remote call.
 *
 * Separate from `:llm` (which is about chat turns) and from `:transcript` (which
 * is the conversation) because it answers its own question — what did the
 * foundation model actually LOOK at. Records carry user-adjacent content and an
 * image of patient tissue, so they are `sensitive()`: off unless an operator
 * enabled the channel AND allowed payloads.
 *
 *   core.server.logging.channels: { "module.vercel-ai-chat-sdk:vision": "trace" }
 *
 * See server/LOGGING.md → "reconstruct a pilot session".
 */
const vision = chatLog('vision');

// Tolerant scope resolution: inference must keep working for callers without a
// user/session identity — no scope just means no BYOK secrets overlay.
function safeUserScope(ctx: any): string | null {
    try {
        return resolveUserScope(ctx);
    } catch {
        return null;
    }
}

/**
 * Stateless one-shot vision/text inference primitive.
 *
 * This is the deliberately-isolated entry point used by the `pathology`
 * foundation-model broker when it is configured with a `vercel`-type driver. It
 * reuses the chat provider registry purely to RESOLVE a model and run a single
 * `generateText` — it MUST NOT share any context with the chat agent:
 *
 *   - no session is created, hydrated, read, or written (the session store is
 *     never touched);
 *   - no chat history, personality, or system preamble from a conversation is
 *     loaded — the caller supplies the full `messages` content;
 *   - the caller passes its own `providerId`, so a dedicated pathology provider
 *     instance (its own model + secrets) keeps it separate from whatever model
 *     is driving the agent above.
 *
 * The agent calls the `pathology` namespace; the underlying request runs here in
 * a fresh context. The two never bleed into each other.
 */

// Large report schemas make extraction replies long; too low a cap truncates the
// JSON. 4096 is generous by default and env-tunable for models/prompts that need
// more headroom. (`readPositiveEnvInt` is a hoisted function declaration.)
const VISION_MAX_OUTPUT_TOKENS = readPositiveEnvInt('XOPAT_PATHOLOGY_VISION_MAX_OUTPUT_TOKENS', 4096);
/**
 * How far the output cap may be raised, once, when a reply came back EMPTY with the cap
 * exhausted: a reasoning model spends the budget thinking and returns no text at all —
 * observed as two 65 s corrector calls with 0 characters on glm-5.2. The caller-facing
 * cap above stays the normal budget; this is the ceiling of the one self-heal retry.
 */
const VISION_MAX_OUTPUT_TOKENS_CEILING = readPositiveEnvInt('XOPAT_PATHOLOGY_VISION_MAX_OUTPUT_TOKENS_CEILING', 16384);

function readPositiveEnvInt(name: string, fallback: number): number {
    const raw = Number((globalThis as any)?.process?.env?.[name]);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

// Vision inference is slow on CPU-only backends (self-hosted MedGemma via Ollama
// can take minutes). The default was too low; make it generous and env-tunable.
// Keep client-side RPC timeouts (e.g. the pathology-medgemma driver) >= this so
// the server's result/timeout is what ends the call, not the client giving up.
const VISION_TIMEOUT_MS = Math.max(30_000, readPositiveEnvInt('XOPAT_PATHOLOGY_VISION_TIMEOUT_MS', 300_000));
// Deadline handed to the SDK, deliberately inside the RPC policy timeout above:
// whoever fires first wins, and we want that to be us, so the caller gets the
// real upstream error instead of the RPC layer's opaque 504.
const VISION_BUDGET_MS = Math.max(15_000, Math.floor(VISION_TIMEOUT_MS * 0.9));
// One retry, not the SDK's default 2. Retries share the budget above, so this
// only decides how the budget is spent — a hard-down upstream should not eat it
// three times over before reporting.
const VISION_MAX_RETRIES = 1;

const TRANSCRIBE_TIMEOUT_MS = Math.max(15_000, readPositiveEnvInt('XOPAT_STT_TRANSCRIBE_TIMEOUT_MS', 120_000));

/**
 * RPC runtime limits whose admission budget comes from operator config
 * (`inference.<kind>.{maxConcurrency,queueLimit}`, default 4 / 16).
 *
 * Getters, because the core runtime reads `policy.<method>.runtime` per request
 * (inside the request's deployment) while this module is loaded before its config
 * is consulted. The runtime copies the policy once per request and uses that copy
 * for both acquire and release, so they always agree. The budget is
 * deployment-wide and the runtime divides it by the worker count — do not
 * pre-divide it here.
 */
function budgetedRuntime(kind: InferenceBudgetKind, fixed: { timeoutMs: number; maxBodyBytes: number }) {
    return {
        ...fixed,
        get maxConcurrency() { return getInferenceBudget(kind).maxConcurrency; },
        get queueLimit() { return getInferenceBudget(kind).queueLimit; },
    };
}

export const policy = {
    runVisionInference: {
        // Requires a logged-in session like the other model-invoking RPCs, but
        // never reads or mutates chat sessions.
        auth: { public: false, requireSession: true },
        runtime: budgetedRuntime('vision', { timeoutMs: VISION_TIMEOUT_MS, maxBodyBytes: 12 * 1024 * 1024 }),
    },
    runTranscription: {
        auth: { public: false, requireSession: true },
        // Audio blobs are small; 25 MB covers a long utterance at webm/opus rates.
        runtime: budgetedRuntime('transcription', { timeoutMs: TRANSCRIBE_TIMEOUT_MS, maxBodyBytes: 25 * 1024 * 1024 }),
    },
    listTranscriptionProviders: {
        auth: { public: false, requireSession: true },
        runtime: { timeoutMs: 5_000, maxBodyBytes: 16 * 1024, maxConcurrency: 10, queueLimit: 20 },
    },
};

export interface RunVisionInferenceInput {
    /** A provider REFERENCE — instance id, managed key, plugin id or type id (see
     *  `shared/providerRef.ts`). Use a dedicated pathology provider, not the agent's. */
    providerId: string;
    /** Model id; defaults to the provider/type default when omitted. */
    model?: string | null;
    /** Optional system instruction for this one-shot call. */
    system?: string | null;
    /** User prompt / question. */
    prompt?: string | null;
    /** Base64 image (no data-URL prefix). */
    imageBase64?: string | null;
    /** Image media type, e.g. "image/png". */
    mediaType?: string | null;
    /**
     * What this image IS — logged, never sent to the model.
     *
     * The pathology broker knows which slide and which box it just rendered; this
     * server only receives pixels. Without it, a logged vision call is an
     * anonymous PNG and the audit trail cannot say what the model reviewed.
     *
     * Diagnostics only, and deliberately so: it must never reach the message
     * content, or enabling logging would change what the model is asked. Shape is
     * `pathology-foundation`'s `AnalysisContext` — carried loosely because module
     * server files do not import across element boundaries.
     */
    context?: Record<string, unknown> | null;
    /**
     * Optional per-call output cap. Clamps the server default DOWN (never up) so a caller
     * that knows the target model's context window (e.g. a small-context vision model) can
     * avoid the "max_tokens too large" rejection. Ignored if >= the server default.
     */
    maxOutputTokens?: number | null;
    /**
     * Ask the provider to constrain the reply to a JSON object.
     *
     * The JSON contract has always been carried in prose ("Return ONLY a JSON object…"),
     * which is why callers ship parse-repair machinery — fence stripping, per-entry
     * salvage, truncated-prefix repair — and why a weaker model still gets through it.
     * `gpt-oss-120b` returned `"{\n  }\n"` and `"{\n  {}\n}"` in the 9-10 reporting round;
     * the latter defeats both salvage strategies and costs the whole chunk.
     *
     * Best-effort by construction: not every adapter or model supports a response format,
     * so a provider that rejects it falls back to the prose contract rather than failing
     * the call. It narrows the failure rate; it does not replace the parser.
     */
    jsonMode?: boolean | null;
    /**
     * A JSON Schema the reply should satisfy. Implies JSON output. Sent to the provider
     * as its structured-output format (`text.format` / `response_format: json_schema`),
     * so a provider that supports constrained decoding cannot emit a key, enum value or
     * range outside it.
     *
     * Enforced is NOT verified: the reply is only parsed here, never validated against
     * the schema, and an endpoint may accept the format and ignore it. Keep the caller's
     * own checks on every path; `outputFormat` in the result is for measurement only.
     *
     * openai-compatible endpoints receive the schema only when the provider instance
     * sets `structuredOutputs: true`; otherwise the call runs in JSON mode and the result
     * says `outputFormat: "json"`. Strict mode is on by default there and on OpenAI:
     * list every property in `required`, set `additionalProperties: false`, and make an
     * optional key nullable instead of omitting it.
     *
     * Bounded at the boundary: a plain object, at most 64 KB serialized, and `$ref` only
     * to `#/…` inside itself.
     */
    jsonSchema?: Record<string, unknown> | null;
    /** Name for the schema where the provider wants one (OpenAI: `json_schema.name`). Default `reply`. */
    jsonSchemaName?: string | null;
    /**
     * Reasoning effort for this call (`none` … `xhigh`). Honoured only when the
     * operator lists it in `inference.allowedReasoningEfforts`; otherwise the
     * operator's `inference.defaultReasoningEffort` (if any) applies and the request
     * is not failed. Extraction rarely needs a reasoning model's full budget.
     */
    reasoningEffort?: string | null;
    /**
     * OpenAI service tier (`auto` | `flex` | `priority` | `default`). Honoured only
     * when listed in `inference.allowedServiceTiers` and the provider is the OpenAI
     * adapter; ignored otherwise.
     */
    serviceTier?: string | null;
}

/** What a vision/text inference returns, beside the text: why it stopped, what it cost, how many tries. */
export interface RunVisionInferenceResult {
    text: string;
    /** The provider's finish reason (`stop`, `length`, …) or null when it reported none. */
    finishReason: string | null;
    usage: { inputTokens: number | null; outputTokens: number | null; reasoningTokens: number | null };
    /** Characters of reasoning text the model emitted (0 when none/unreported). */
    reasoningChars: number;
    /** Calls made to the provider for this request (1 = no self-heal retry). */
    attempts: number;
    /** Reasoning effort actually sent (null = provider default). */
    reasoningEffort: string | null;
    /** Service tier passed to the provider (null = provider default). The OpenAI provider itself still drops a tier the model does not support, with a warning. */
    serviceTier: string | null;
    /**
     * The response format the successful attempt used: `schema` (the schema was sent),
     * `json` (JSON mode, including a schema the adapter could not send), `none`.
     * Says what was ASKED for, not what the reply satisfies.
     */
    outputFormat: OutputFormat;
}

type OutputFormat = 'schema' | 'json' | 'none';

/** Serialized cap on a caller schema: a 10-field reporting chunk with enums is 3–6 KB. */
const JSON_SCHEMA_MAX_BYTES = 64 * 1024;

/**
 * The caller's schema, admitted or refused. Refusal throws: a malformed schema is a
 * caller bug, not a provider limitation, and silently dropping it would hide it.
 */
export function admitJsonSchema(raw: unknown): Record<string, unknown> | null {
    if (raw == null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('jsonSchema must be a plain JSON object.');
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) throw new Error('jsonSchema must be a plain JSON object.');
    let serialized: string;
    try {
        serialized = JSON.stringify(raw);
    } catch {
        throw new Error('jsonSchema must be serializable JSON.');
    }
    if (Buffer.byteLength(serialized, 'utf8') > JSON_SCHEMA_MAX_BYTES) {
        throw new Error(`jsonSchema exceeds ${JSON_SCHEMA_MAX_BYTES} bytes.`);
    }
    // Neither the SDK nor any provider here resolves a reference, so this is defence in
    // depth: a schema that points outside itself is refused rather than forwarded.
    const walk = (node: unknown): void => {
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (!node || typeof node !== 'object') return;
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            if (k === '$ref' && (typeof v !== 'string' || !v.startsWith('#'))) {
                throw new Error('jsonSchema may only $ref within itself (#/…).');
            }
            walk(v);
        }
    };
    walk(raw);
    return JSON.parse(serialized);
}

/** OpenAI's `json_schema.name` grammar: `[A-Za-z0-9_-]{1,64}`. */
function schemaName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) : '';
    return name || 'reply';
}

/** The SDK's own note that it sent JSON mode in place of the schema (openai-compatible without structured outputs). */
function schemaDowngraded(warnings: unknown): boolean {
    return Array.isArray(warnings) && warnings.some((w: any) => w?.type === 'unsupported' && w?.feature === 'responseFormat');
}

export async function runVisionInference(ctx: any, input: RunVisionInferenceInput): Promise<RunVisionInferenceResult> {
    const startedAt = Date.now();
    if (!input?.providerId) {
        throw new Error("runVisionInference requires a providerId (a dedicated pathology provider instance).");
    }
    const schema = admitJsonSchema(input.jsonSchema);
    // Spends a provider credential — require an identified caller at the call
    // site so a misconfigured `rpcVerifiers` cannot re-expose it.
    resolveUserScope(ctx);

    const registry = ChatServerRegistry.instance();
    // Reference-tolerant: this provider id comes from deployment config (e.g., a pathology driver's
    // `providerId`), and a managed instance id is
    // re-minted on every server start, so config can only name a provider by a stable reference.
    const runtime = await registry.resolveProviderRuntime(input.providerId, { ctx, userScope: safeUserScope(ctx) });
    const adapter = registry.getAdapter(runtime.type.adapter);
    if (!adapter) throw new Error(`Unknown provider adapter '${runtime.type.adapter}'.`);

    const modelId = input.model || runtime.instance.defaultModelId || runtime.type.defaultModelId || '';
    // Name what actually resolved, not the reference: '…provider "chat-openai-compatible" has no
    // default model' would send the operator hunting through the wrong config block.
    if (!modelId) throw new Error(`No model specified and provider '${runtime.instance.id}' has no default model.`);

    const model = await adapter.resolveModel({
        ctx,
        providerId: runtime.instance.id,
        providerTypeId: runtime.type.id,
        modelId,
        contextId: runtime.instance.contextId || null,
        type: runtime.type,
        instance: runtime.instance,
        config: runtime.config,
        secrets: runtime.secrets,
    });
    assertLanguageModelCompatible(model, runtime.type.adapter, runtime.instance.id);

    // Build a FRESH message — no conversation, no stored history.
    const content: any[] = [];
    if (input.prompt) content.push({ type: 'text', text: String(input.prompt) });
    if (input.imageBase64) {
        const mediaType = input.mediaType || 'image/png';
        // Pass raw bytes, NOT a `data:` URL string. A string image is treated as
        // a URL by the AI SDK; providers that don't accept image URLs then try to
        // download it, and Node's fetch rejects the `data:` scheme
        // ("URL scheme must be http or https, got data:"). Bytes are inlined
        // directly — the same path the chat screenshot flow uses.
        const bytes = new Uint8Array(Buffer.from(input.imageBase64, 'base64'));
        content.push({
            // AI SDK 7: the 'image' part is deprecated — an image is a 'file' part whose
            // mediaType says so.
            type: 'file',
            data: bytes,
            mediaType,
        });
    }
    if (!content.length) throw new Error("runVisionInference requires a prompt and/or an image.");

    // AI SDK 7 rejects system-role entries inside `messages` — the system prompt is
    // an `instructions` option now.
    const instructions = input.system ? String(input.system) : undefined;
    const messages: any[] = [{ role: 'user', content }];

    // Caller may clamp the cap DOWN for a known small-context model; never let it raise ours.
    const requested = Number(input.maxOutputTokens);
    let maxOutputTokens = Number.isFinite(requested) && requested > 0
        ? Math.min(VISION_MAX_OUTPUT_TOKENS, Math.floor(requested))
        : VISION_MAX_OUTPUT_TOKENS;

    const resolved = resolveCallOptions(ctx, input, runtime.type.adapter, modelId);
    // `let`: dropped (and the call retried once) if the provider rejects the reasoning
    // parameter — the operator default applies to every provider, and not every
    // endpoint accepts every effort (vLLM, models without thinking).
    let reasoningEffort = resolved.reasoningEffort;
    const serviceTier = resolved.serviceTier;
    let reasoningOption: { reasoning?: ReasoningEffort } = reasoningEffort ? { reasoning: reasoningEffort } : {};
    const tierOptions = serviceTier ? { openai: { serviceTier } } : null;

    const signal = createTimeoutLinkedSignal(ctx?.signal, VISION_BUDGET_MS);
    // Self-heal against models whose whole context is smaller than our output cap: the provider
    // rejects with a "max_tokens too large / context length" error. Halve and retry (bounded) so a
    // small-context vision model degrades gracefully instead of hard-failing every call.
    let result;
    // Dropped, and the call retried once, when the provider rejects the response format.
    // Support is per adapter AND per model, and neither is knowable here, so the only
    // honest test is to ask — a caller must never lose an extraction because it wanted
    // stricter output than the endpoint offers.
    // Steps down one level at a time (schema → json → none), never up, so every
    // fallback below is bounded by the number of levels.
    let format: OutputFormat = schema ? 'schema' : input.jsonMode ? 'json' : 'none';
    const stepDown = (): OutputFormat => (format === 'schema' ? 'json' : 'none');
    const outputOption = () => format === 'schema'
        ? { output: Output.object({ schema: toJsonSchema(schema!), name: schemaName(input.jsonSchemaName) }) }
        : format === 'json' ? { output: Output.json() } : {};
    // An EMPTY reply is a failure the SDK does not raise. A reasoning model that spends the
    // whole output budget thinking returns `finishReason: "length"` and no text; some also
    // answer nothing under `json_object`. Each condition gets exactly one bounded retry —
    // first more room, then the plain format — so a review is not silently unchecked.
    let raisedCap = false;
    let attempts = 0;
    for (let attempt = 0; ; attempt++) {
        try {
            attempts++;
            // The last finished step, kept for the JSON-parse fallback below: the
            // error carries text and usage but not the reasoning, which the audit
            // record and the empty-reply self-heal both need.
            let lastStep: any = null;
            try {
                result = await generateText({
                    onStepEnd: (step: any) => { lastStep = step; },
                    model,
                    instructions,
                    messages,
                    maxOutputTokens,
                    abortSignal: signal,
                    maxRetries: VISION_MAX_RETRIES,
                    ...reasoningOption,
                    ...(tierOptions ? { providerOptions: tierOptions } : {}),
                    // The SDK's own structured-output path: each provider maps it to
                    // its native switch (`text.format` on the OpenAI Responses API,
                    // `response_format` on Chat Completions and openai-compatible).
                    // A raw `providerOptions.openai.response_format` reached none of them.
                    ...outputOption(),
                });
            } catch (e) {
                // `Output.json()` parses eagerly and throws on a reply that is not
                // bare JSON (a fenced block, a truncated object). The caller has
                // always received raw text and owns the salvage parser — keep that
                // contract instead of losing the extraction to a stricter parse.
                if (format === 'none' || !NoObjectGeneratedError.isInstance(e)) throw e;
                vision.debug('reply under JSON mode did not parse; returning raw text', { modelId, finishReason: e.finishReason ?? null });
                result = {
                    text: e.text ?? lastStep?.text ?? '',
                    finishReason: e.finishReason ?? lastStep?.finishReason,
                    usage: e.usage ?? lastStep?.usage,
                    reasoningText: lastStep?.reasoningText,
                    warnings: lastStep?.warnings,
                } as any;
            }
            const replyText = typeof result?.text === 'string' ? result.text.trim() : '';
            if (!replyText && attempt < 6) {
                const finish = String((result as any)?.finishReason || '');
                const reasoned = reasoningChars(result) > 0;
                if (!raisedCap && (finish === 'length' || reasoned) && maxOutputTokens < VISION_MAX_OUTPUT_TOKENS_CEILING) {
                    raisedCap = true;
                    const next = Math.min(VISION_MAX_OUTPUT_TOKENS_CEILING, maxOutputTokens * 4);
                    vision.warn({ modelId, finishReason: finish || null, maxOutputTokens, next, reasoned }, 'empty reply with the output cap spent; retrying with a larger cap');
                    maxOutputTokens = next;
                    continue;
                }
                if (format !== 'none') {
                    const next = stepDown();
                    vision.warn({ modelId, finishReason: finish || null, maxOutputTokens, format, next }, 'empty reply under a response format; retrying with a looser one');
                    format = next;
                    continue;
                }
            }
            break;
        } catch (e: any) {
            // Flattened: the provider states the cap violation in `responseBody` or under
            // a `cause`, while the SDK's own `message` is generic — matching only the
            // latter turned a self-healing halve-and-retry into a hard failure.
            const msg = errorText(e).toLowerCase();
            const capTooLarge = (msg.includes('max_tokens') || msg.includes('max_completion_tokens'))
                && (msg.includes('too large') || msg.includes('context length') || msg.includes('maximum context'));
            if (capTooLarge && attempt < 4 && maxOutputTokens > 256) {
                maxOutputTokens = Math.max(256, Math.floor(maxOutputTokens / 2));
                continue;
            }
            if (format !== 'none' && (msg.includes('response_format') || msg.includes('text.format')
                || msg.includes('json_object') || msg.includes('json_schema') || msg.includes('responseformat'))) {
                const next = stepDown();
                vision.debug('provider rejected the response format; retrying with a looser one', { modelId, format, next });
                format = next;
                continue;
            }
            if (reasoningEffort && (msg.includes('reasoning') || msg.includes('thinking'))) {
                vision.warn({ modelId, reasoningEffort }, 'provider rejected the reasoning effort; retrying without it');
                reasoningEffort = null;
                reasoningOption = {};
                continue;
            }
            throw e;
        }
    }

    if (format === 'schema' && schemaDowngraded((result as any)?.warnings)) {
        vision.debug({ modelId }, 'adapter cannot send a JSON schema (structuredOutputs off); ran in JSON mode');
        format = 'json';
    }
    const outputFormat = format;
    const text = typeof result?.text === 'string' ? result.text : '';
    // Why the reply looks the way it does — what the client's trace needs to tell a cut-off
    // answer from a model that had nothing to say.
    const finishReason = typeof (result as any)?.finishReason === 'string' ? (result as any).finishReason : null;
    const u: any = (result as any)?.usage || {};
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const usage = {
        inputTokens: num(u.inputTokens ?? u.promptTokens),
        outputTokens: num(u.outputTokens ?? u.completionTokens),
        reasoningTokens: num(u.reasoningTokens ?? u.outputTokenDetails?.reasoningTokens),
    };
    const reasoning = reasoningChars(result);
    // The audit trail: this image and this question, kept where they can be
    // reviewed. `input.context` says which slide and box it is; it is logged and
    // never added to the model's message, so enabling logging cannot change what
    // the model was asked.
    logVisionCall(
        ctx?.requestId && typeof vision.with === 'function' ? vision.with({ requestId: ctx.requestId }) : vision,
        String(ctx?.requestId || `vc${++visionCallSeq}`),
        input,
        { providerId: runtime.instance.id, model: modelId, text, durationMs: Date.now() - startedAt, finishReason, usage, reasoningChars: reasoning, attempts, reasoningEffort, serviceTier, outputFormat },
    );
    return { text, finishReason, usage, reasoningChars: reasoning, attempts, reasoningEffort, serviceTier, outputFormat };
}

/**
 * The reasoning effort and service tier this call may use: the request's value
 * when the operator allow-lists it, else the operator default, else none (the
 * request as it was before these existed). A refused value is logged, never
 * thrown — a caller must not lose an extraction for asking.
 */
function resolveCallOptions(ctx: any, input: RunVisionInferenceInput, adapterId: string, modelId: string): {
    reasoningEffort: ReasoningEffort | null;
    serviceTier: ServiceTier | null;
} {
    const policy = getInferencePolicy(ctx);

    let reasoningEffort: ReasoningEffort | null = policy.defaultReasoningEffort;
    if (input?.reasoningEffort != null && input.reasoningEffort !== '') {
        const asked = normalizeReasoningEffort(input.reasoningEffort);
        if (asked && policy.allowedReasoningEfforts.includes(asked)) reasoningEffort = asked;
        // debug, not warn: a client that always asks would otherwise add a warn record per call.
        else vision.debug({ modelId, requested: String(input.reasoningEffort).slice(0, 64) }, 'reasoning effort not allowed by inference.allowedReasoningEfforts; ignored');
    }

    let serviceTier: ServiceTier | null = null;
    if (input?.serviceTier != null && input.serviceTier !== '') {
        const asked = normalizeServiceTier(input.serviceTier);
        if (!asked || !policy.allowedServiceTiers.includes(asked)) {
            vision.debug({ modelId, requested: String(input.serviceTier).slice(0, 64) }, 'service tier not allowed by inference.allowedServiceTiers; ignored');
        } else if (adapterId !== 'openai') {
            // Only `@ai-sdk/openai` declares the option; an openai-compatible
            // endpoint would receive an unknown camelCase key.
            vision.debug({ modelId, adapter: adapterId }, 'service tier is OpenAI-only; ignored for this adapter');
        } else {
            serviceTier = asked;
        }
    }
    return { reasoningEffort, serviceTier };
}

/** Length of the model's reasoning text, across the AI SDK's names for it (0 when absent). */
function reasoningChars(result: any): number {
    if (!result) return 0;
    const r = result.reasoningText ?? result.reasoning;
    if (typeof r === 'string') return r.length;
    if (Array.isArray(r)) return r.reduce((n: number, part: any) => n + (typeof part?.text === 'string' ? part.text.length : 0), 0);
    return 0;
}

/** Monotonic fallback when a call arrives without a request id. */
let visionCallSeq = 0;

// ---- Speech-to-text -------------------------------------------------------

export interface RunTranscriptionInput {
    /**
     * A provider REFERENCE — instance id, managed key, plugin id or type id (see
     * `shared/providerRef.ts`) — whose adapter supports transcription (resolveTranscriptionModel).
     *
     * OPTIONAL. Omit it to let the server pick the transcription-capable provider itself
     * ({@link pickTranscriptionProvider}); deployment config then needs no provider reference at
     * all, which matters because the ids of managed instances are re-minted on every server start.
     */
    providerId?: string | null;
    /** Transcription model id; defaults to the provider/type transcription default or "whisper-1". */
    model?: string | null;
    /** Base64 audio (no data-URL prefix). */
    audioBase64: string;
    /** Audio media type, e.g. "audio/webm". */
    mediaType?: string | null;
    /** Optional BCP-47 language hint. */
    language?: string | null;
    /**
     * Optional domain/vocabulary biasing hint (OpenAI Whisper `prompt`). Free
     * text; length-capped server-side before it is forwarded to the endpoint.
     */
    prompt?: string | null;
}

/** A usable string, or '' — never a stringified object. */
function trimmedString(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * Provider instances whose adapter can transcribe and whose auth context (if any) admits this
 * caller. The single source of truth for both {@link listTranscriptionProviders} and the auto
 * selection in {@link pickTranscriptionProvider} — a picker that could choose a provider the
 * listing does not show (or the reverse) would be undiagnosable from the operator's side.
 *
 * `metadata.hidden` is deliberately NOT filtered: hidden means "out of the chat picker", and a
 * dedicated transcription provider is typically exactly that. Context narrowing stays
 * degrade-open, mirroring the chat picker; the real gate is `getProviderRuntime` at use time.
 */
async function transcriptionCandidates(registry: any, ctx: any): Promise<any[]> {
    const all = await registry.listProviderInstances({ ownerPrincipal: safeUserScope(ctx) });
    const ctxContextId = typeof ctx?.contextId === 'string' && ctx.contextId ? ctx.contextId : null;
    return all.filter((p: any) => {
        const type = registry.getProviderType(p.typeId);
        const adapter = type ? registry.getAdapter(type.adapter) : undefined;
        if (typeof adapter?.resolveTranscriptionModel !== 'function') return false;
        const allowed = normalizeContexts(p?.metadata?.contexts ?? type?.metadata?.contexts);
        return !allowed.length || !ctxContextId || allowed.includes(ctxContextId);
    });
}

/** Candidate sets already warned about, so an ambiguity is reported once, not per utterance. */
const warnedAutoPicks = new Set<string>();

/**
 * Pick a transcription provider when the caller named none — the zero-config path for the
 * speech-to-text `vercel` driver. The knowledge of which providers can transcribe already lives
 * in the registry; making deployment config restate it is redundant and, for managed instances
 * (random ids re-minted every boot), impossible to write durably.
 *
 * Only OPERATOR-registered records are eligible, for the same reason the alias tiers of
 * `shared/providerRef.ts` are: a user-created instance must never be able to capture
 * deployment-wide routing and receive the audio. Ranking reuses `compareProviderCandidates`, so
 * "which provider does an ambiguous reference mean" and "which provider does no reference mean"
 * are answered by one order — nominate a dedicated one with `metadata.role: 'transcription-default'`.
 *
 * A candidate-less registry throws UNTAGGED, i.e. retryable: provider plugins register during
 * server-module load, so "none yet" may simply be a boot race, and latching the client driver dead
 * (see TRANSCRIPTION_CONFIG_ERROR_TAG) would disable cloud transcription for the whole session. An
 * explicitly named but unresolvable provider stays permanent — that is a config mistake, not timing.
 */
async function pickTranscriptionProvider(registry: any, ctx: any): Promise<string> {
    const candidates = (await transcriptionCandidates(registry, ctx)).filter((p: any) => isOperatorRecord(p));
    if (!candidates.length) {
        throw new Error(
            'No transcription-capable provider is registered. Register a provider whose adapter ' +
            'supports transcription (e.g. chat-openai-compatible, chat-openai), or name one ' +
            'explicitly via the speech-to-text `vercel.providerId` option.');
    }
    const sorted = [...candidates].sort(compareProviderCandidates);
    const winner = sorted[0];
    if (sorted.length > 1) {
        const key = sorted.map((p: any) => String(p.id)).join(',');
        if (!warnedAutoPicks.has(key)) {
            warnedAutoPicks.add(key);
            chatLog('transcription').warn(
                `${sorted.length} transcription-capable providers are registered and none was named; ` +
                `using '${winner.id}' and ignoring ${sorted.slice(1).map((p: any) => `'${p.id}'`).join(', ')}. ` +
                `Pin the choice with the speech-to-text 'vercel.providerId' option or by tagging one ` +
                `provider with metadata.role: 'transcription-default'.`);
        }
    }
    return String(winner.id);
}

/**
 * Stateless speech-to-text primitive, deliberately isolated like
 * {@link runVisionInference}. It resolves an AI SDK transcription model through
 * the provider registry (same access/context chokepoint as chat and vision) and
 * calls the versioned TranscriptionModelV4 spec directly — `doGenerate` accepts
 * the exact `mediaType` the client captured, which `experimental_transcribe`
 * would discard in favor of byte-sniffing.
 *
 * Transcription is an OPTIONAL adapter capability: a provider whose adapter
 * does not implement `resolveTranscriptionModel` fails here with an explicit
 * error naming the adapter — there is no fallback transport. The error
 * propagates through the RPC layer to the client driver, which surfaces it via
 * the speech-to-text module's `transcription-error` event.
 *
 * SSRF CONTRACT — the primary egress guard lives in the adapter, but this
 * function keeps a best-effort backstop: when the resolved config exposes a
 * transcription endpoint URL (`baseUrl`/`baseURL`) it pre-vets it via
 * `validateUpstreamUrl` before the adapter runs, so a config-supplied private/
 * metadata destination is refused even if a future adapter forgets to. It still
 * resolves an opaque `TranscriptionModelV4` and only forwards a timeout-linked
 * abort signal; the model may carry its own HTTP client this function never
 * sees, so the adapter remains responsible for connect-time egress. Every
 * `resolveTranscriptionModel` implementation that hands a config-supplied
 * endpoint to an HTTP transport MUST still enforce AGENTS.md §4 itself:
 * validate the baseUrl (HTTPS-only, no embedded credentials, operator origin
 * allowlist via `validateUpstreamUrl`) and egress through `XOPAT_SERVER.safeRequest`
 * / `safeFetch` (connect-time private/metadata-IP rejection, no-redirect). The
 * shipped openai-compatible adapter satisfies this through the reusable
 * transcription shim; a native `@ai-sdk` provider that brings its own `fetch` must
 * pre-vet its endpoint the same way before returning the model. There is no
 * core-level backstop, so an adapter that skips this uploads audio unguarded.
 */
/**
 * Wire sentinel prefixed onto every NON-RECOVERABLE transcription CONFIG error (wrong/unknown
 * adapter, non-transcription provider, unsupported model spec, no matching provider). It is the
 * cross-RPC contract the speech-to-text vercel driver keys on to mark a binding permanently
 * unavailable — matching this stable token instead of brittle english phrases means a reworded
 * message never silently downgrades a permanent failure to a retried-forever transient one.
 * MUST stay in sync with the same literal in modules/speech-to-text/drivers/vercelTranscribe.ts.
 */
export const TRANSCRIPTION_CONFIG_ERROR_TAG = '[stt-config-error]';
/**
 * A PERMANENT misconfiguration. The speech-to-text driver latches on this tag and
 * marks the binding dead until a page reload (see
 * modules/speech-to-text/drivers/vercelTranscribe.ts), so never tag a recoverable
 * failure with it — an auth-context denial clears the moment the user logs in and
 * must stay retryable. Those propagate as ChatProviderAccessError instead.
 */
function transcriptionConfigError(message: string): Error {
    return new Error(`${TRANSCRIPTION_CONFIG_ERROR_TAG} ${message}`);
}

export async function runTranscription(ctx: any, input: RunTranscriptionInput): Promise<{
    text: string; language?: string; durationInSeconds?: number;
    /** Whisper decode verdicts summarized by the adapter (verbose_json only) — see openaiCompatibleTranscription.server.ts. */
    noSpeechProb?: number; avgLogprob?: number; compressionRatio?: number; responseFormat?: string;
}> {
    if (!input?.audioBase64) throw new Error('runTranscription requires audioBase64.');
    // Spends a provider credential — require an identified caller at the call
    // site so a misconfigured `rpcVerifiers` cannot re-expose it.
    resolveUserScope(ctx);

    const registry = ChatServerRegistry.instance();
    const requestedProviderId = typeof input?.providerId === 'string' ? input.providerId.trim() : '';
    const providerId = requestedProviderId || await pickTranscriptionProvider(registry, ctx);
    const runtime = await resolveTranscriptionRuntime(registry, ctx, providerId);
    const adapter = registry.getAdapter(runtime.type.adapter);
    if (!adapter) throw transcriptionConfigError(`Unknown provider adapter '${runtime.type.adapter}'.`);
    if (typeof adapter.resolveTranscriptionModel !== 'function') {
        throw transcriptionConfigError(
            `Provider '${providerId}' (adapter '${runtime.type.adapter}') does not support transcription. ` +
            `Bind the speech-to-text vercel driver to a transcription-capable provider ` +
            `(see listTranscriptionProviders).`
        );
    }

    // Transcription-specific keys come FIRST: a provider shared with the chat agent carries a chat
    // `defaultModelId` (e.g. "gpt-4o-mini"), which is a wrong — and upstream-rejected — transcription
    // model. `defaultTranscriptionModelId` was already the convention inside the chat-openai adapter;
    // resolving it here makes it work for every adapter, including the openai-compatible shim.
    // Every source is coerced: `config`/`metadata` are operator-shaped but free-form maps, and a
    // non-string there must not reach the multipart `model` field as "[object Object]".
    const modelId = trimmedString(input.model)
        || trimmedString(runtime.config?.defaultTranscriptionModelId)
        || trimmedString(runtime.instance.metadata?.transcriptionModelId)
        || trimmedString(runtime.instance.defaultModelId)
        || trimmedString(runtime.type.defaultModelId)
        || 'whisper-1';
    if (!requestedProviderId) {
        chatLog('transcription').debug({
            providerId,
            adapter: runtime.type.adapter,
            modelId,
        }, 'auto-selected transcription provider');
    }

    // Core egress backstop (degrade closed): if the resolved config carries a
    // transcription endpoint URL, pre-vet it here before the adapter builds a
    // model over it. Adapters MUST still validate + egress via the SSRF guard
    // themselves (the opaque model may bring its own HTTP client this function
    // never sees), but this ensures a config-supplied baseUrl is rejected for a
    // private/metadata destination even if a future adapter forgets to.
    const server: any = (globalThis as any).XOPAT_SERVER;
    const cfgBaseUrl = String(runtime.config?.baseUrl || runtime.config?.baseURL || '').trim();
    if (cfgBaseUrl && typeof server?.validateUpstreamUrl === 'function') {
        await server.validateUpstreamUrl(cfgBaseUrl);
    }

    const resolved = await adapter.resolveTranscriptionModel({
        ctx,
        providerId: runtime.instance.id,
        providerTypeId: runtime.type.id,
        modelId,
        contextId: runtime.instance.contextId || null,
        type: runtime.type,
        instance: runtime.instance,
        config: runtime.config,
        secrets: runtime.secrets,
        // Operator-configured request budget (XOPAT_STT_TRANSCRIBE_TIMEOUT_MS). Adapters whose
        // model performs its own HTTP (e.g. the openai-compatible shim's safeRequest) must apply
        // this as their per-request timeout — otherwise the shim's own 120s default caps the
        // request below a raised env value even though the abort signal is linked to it.
        transcribeTimeoutMs: TRANSCRIBE_TIMEOUT_MS,
    });
    const { model, providerOptionsName } = (resolved && typeof resolved === 'object' && 'model' in resolved)
        ? resolved as ResolvedTranscriptionModel
        : { model: resolved as TranscriptionModelV4, providerOptionsName: undefined };
    // v3 and v4 of the transcription spec are structurally identical (same
    // doGenerate call options and result) — only the discriminant differs, so
    // both are accepted; provider packages on either provider-spec major work.
    const specVersion = (model as any)?.specificationVersion;
    if (!model || (specVersion !== 'v3' && specVersion !== 'v4')) {
        throw transcriptionConfigError(
            `Transcription model for provider '${providerId}' has an unsupported ` +
            `specification version '${String(specVersion)}' (expected 'v3' or 'v4').`
        );
    }

    // Whisper-style hints travel as provider-namespaced options; the adapter
    // names the namespace its SDK package reads (defaults to model.provider).
    const hints: Record<string, unknown> = {};
    if (input.language) hints.language = String(input.language);
    const promptCap = promptCapFor(runtime.config);
    const requestedBias = String(input.prompt ?? '').trim();
    const bias = requestedBias.slice(0, promptCap);
    if (bias) hints.prompt = bias;
    else if (requestedBias) {
        chatLog('transcription').debug({ providerId, requestedChars: requestedBias.length, promptCap },
            'biasing prompt dropped: provider allows none (transcriptionPromptMaxChars)');
    }

    const result = await model.doGenerate({
        audio: new Uint8Array(Buffer.from(input.audioBase64, 'base64')),
        mediaType: input.mediaType || 'audio/webm',
        providerOptions: Object.keys(hints).length
            ? { [providerOptionsName || model.provider]: hints } as any
            : undefined,
        abortSignal: createTimeoutLinkedSignal(ctx?.signal, TRANSCRIBE_TIMEOUT_MS),
    });

    // Decode verdicts, when the adapter reports them (`providerMetadata.xopat`).
    // Forwarded as plain numbers so the client's `normalizeResult` picks them up.
    const meta: any = (result as any)?.providerMetadata?.xopat || {};
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
        text: typeof result?.text === 'string' ? result.text : '',
        ...(result?.language ? { language: String(result.language) } : {}),
        ...(typeof result?.durationInSeconds === 'number' ? { durationInSeconds: result.durationInSeconds } : {}),
        ...(num(meta.noSpeechProb) !== undefined ? { noSpeechProb: num(meta.noSpeechProb) } : {}),
        ...(num(meta.avgLogprob) !== undefined ? { avgLogprob: num(meta.avgLogprob) } : {}),
        ...(num(meta.compressionRatio) !== undefined ? { compressionRatio: num(meta.compressionRatio) } : {}),
        ...(typeof meta.responseFormat === 'string' ? { responseFormat: meta.responseFormat } : {}),
    };
}

/**
 * List provider instances whose adapter supports transcription. Unlike the
 * chat `listProviders`, `metadata.hidden` providers are INCLUDED (hidden means
 * "out of the chat picker"; dedicated transcription providers are typically
 * exactly those) — the flag is passed through instead. Context restrictions
 * narrow the list degrade-open, mirroring the chat picker; the real gate stays
 * `getProviderRuntime` at transcription time.
 */
export async function listTranscriptionProviders(ctx: any): Promise<{
    providers: Array<{
        id: string;
        typeId: string;
        label: string;
        description?: string;
        defaultModelId: string | null;
        hidden?: boolean;
    }>;
}> {
    const registry = ChatServerRegistry.instance();
    const providers = (await transcriptionCandidates(registry, ctx))
        // Non-secret projection only — never config/secrets/secretKeys.
        .map((p: any) => ({
            id: String(p.id),
            typeId: String(p.typeId),
            label: String(p.label || p.id),
            ...(p.description ? { description: String(p.description) } : {}),
            defaultModelId: p.defaultModelId ?? null,
            ...(p?.metadata?.hidden === true ? { hidden: true } : {}),
        }));
    return { providers };
}

/**
 * Resolve a transcription provider from a reference, tagging the config-error case.
 *
 * The reference resolution itself now lives in `ChatServerRegistry.resolveProviderRuntime`
 * (shared with `runVisionInference`, algorithm in `shared/providerRef.ts`). What remains here is
 * transcription-specific: an unresolvable reference is a PERMANENT deployment mistake, so it must
 * carry the `[stt-config-error]` tag that makes `speech-to-text` latch the binding dead instead of
 * retrying every utterance forever. Note this also fixes an exact-but-dead `vercel.providerId`,
 * which previously threw untagged from `getProviderRuntime` and was retried indefinitely.
 *
 * An ownership or auth-context refusal is NOT re-tagged: it clears the moment the user logs in and
 * must stay retryable. Recognised by `.code`, never `instanceof` — each `*.server.ts` entry is
 * bundled independently, so the class object here is not the one chatRegistry threw.
 */
async function resolveTranscriptionRuntime(registry: any, ctx: any, providerId: string): Promise<any> {
    try {
        return await registry.resolveProviderRuntime(providerId, { ctx, userScope: safeUserScope(ctx) });
    } catch (e: any) {
        if (isProviderAccessError(e)) throw e;
        if (e?.code === CHAT_ERR_UNKNOWN_PROVIDER) {
            throw transcriptionConfigError(
                `No transcription provider matches '${providerId}' ` +
                `(tried exact id, managed key, plugin id, and type id).`);
        }
        throw e;
    }
}

