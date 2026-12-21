import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

/**
 * Server host for the `pathology-medgemma` plugin.
 *
 * MedGemma (Google's medical vision-language model) is served self-hosted over
 * the OpenAI-compatible wire format (Ollama / vLLM / TGI). So there is nothing
 * MedGemma- or Ollama-specific to implement here: we reuse the chat SDK's
 * provider registry (`ensureManagedPluginProvider`) with an OpenAI-compatible
 * adapter and hand the resulting provider instance to the pathology-foundation
 * `analyze` driver (registered client-side, see index.workspace.js).
 *
 * The provider is a DEDICATED pathology provider — deliberately separate from
 * any chat-agent provider — so pathology inference never shares model, secrets,
 * or context with the conversation agent.
 *
 * All endpoint config (`baseUrl`, `apiKey`, `defaultModelId`) is server-only
 * secure config (`server.json` author tier / `core.server.secure.plugins`
 * deployer tier); it never reaches the browser.
 */

export const policy = {
    ensureMedGemmaProvider: {
        auth: { public: false, requireSession: true },
        runtime: { timeoutMs: 3_000, maxBodyBytes: 32 * 1024, maxConcurrency: 10, queueLimit: 20 },
    },
} as const;

function pick<T>(...values: T[]): T | undefined {
    for (const value of values) {
        if (value !== undefined && value !== null) return value;
    }
    return undefined;
}

/** Coerce a `string | string[]` allow-list into a de-duped, trimmed string[]. */
function normalizeContexts(value: unknown): string[] {
    const raw = Array.isArray(value) ? value : (value == null ? [] : [value]);
    const out: string[] = [];
    for (const entry of raw) {
        const id = typeof entry === "string" ? entry.trim() : "";
        if (id && !out.includes(id)) out.push(id);
    }
    return out;
}

function buildHeaders(config: Record<string, unknown>, secrets: Record<string, unknown>): Record<string, string> {
    const headers: Record<string, string> = {};
    const apiKey = typeof secrets.apiKey === "string" && secrets.apiKey ? String(secrets.apiKey) : "";
    const headerName = typeof config.apiKeyHeader === "string" && config.apiKeyHeader ? String(config.apiKeyHeader) : "Authorization";
    if (apiKey) {
        headers[headerName] = headerName.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
    }
    const headersJson = typeof config.headersJson === "string" ? config.headersJson.trim() : "";
    if (headersJson) {
        // Free-text operator/BYOK field: malformed JSON degrades to "no extra
        // headers" instead of throwing a SyntaxError out of the RPC as a 500.
        let extra: unknown = null;
        try {
            extra = JSON.parse(headersJson);
        } catch (e: any) {
            (globalThis as any).XOPAT_SERVER?.log?.("plugin.pathology-medgemma")
                ?.warn(`Ignoring malformed 'headersJson' provider config: ${e?.message || e}`);
        }
        if (extra && typeof extra === "object") {
            for (const [key, value] of Object.entries(extra)) {
                if (value != null) headers[key] = String(value);
            }
        }
    }
    return headers;
}

function buildProviderType(input: {
    id: string;
    label: string;
    description?: string;
    defaultModelId?: string;
    contextId?: string | null;
    authType?: string | null;
    requiresLogin?: boolean;
    fixedConfig?: Record<string, unknown>;
    fixedSecrets?: Record<string, unknown>;
    contexts?: string[];
}): CreateProviderTypeInput {
    return {
        id: input.id,
        label: input.label,
        description: input.description || "Self-hosted MedGemma (OpenAI-compatible) vision model",
        adapter: "openai-compatible-vision",
        // MedGemma-4b-it is multimodal — advertise image support so the model
        // picker / capability layer treat it as vision-capable.
        supportsUploads: true,
        supportsImages: true,
        supportsFiles: false,
        supportsToolCalls: false,
        defaultModelId: input.defaultModelId,
        requiresLogin: input.requiresLogin,
        contextId: input.contextId ?? null,
        authType: input.authType ?? null,
        fixedConfig: input.fixedConfig,
        fixedSecrets: input.fixedSecrets,
        source: "plugin",
        // Internal-only: MedGemma is an inference backend used by the pathology
        // `analyze` driver via runVisionInference, NOT a user-facing chat agent.
        // `hidden` keeps it out of the chat provider/type pickers while it stays
        // resolvable by id server-side. An optional `contexts` allow-list further
        // restricts resolution to named verifier-backed contexts.
        metadata: { hidden: true, ...(input.contexts && input.contexts.length ? { contexts: input.contexts } : {}) },
        configSchema: [
            { key: "baseUrl", label: "Base URL", input: "url", required: true, placeholder: "http://xopat-medgemma-ollama:11434/v1" },
            { key: "apiKey", label: "API key", input: "password", secret: true, description: "Stored server-side only. Ollama needs none; leave blank." },
            { key: "apiKeyHeader", label: "API key header", input: "text", defaultValue: "Authorization" },
            { key: "headersJson", label: "Extra headers JSON", input: "textarea" },
        ],
    };
}

/**
 * The ONLY non-secure input this registration accepts: the plugin's own
 * DEPLOYMENT metadata (include.json merged with ENV plugins.<id>), read
 * server-side from ctx.core.PLUGINS.
 *
 * The RPC input is ignored entirely. It used to carry {contextId, authType,
 * requiresLogin} plus config/secrets/metadata straight into the operator's
 * managed provider record — i.e. the CLIENT told the server what its own auth
 * requirements were, and could repoint the operator's endpoint while the
 * operator's fixedSecrets still flowed. There is no safe version of that
 * (AGENTS.md §7: RPC input is strictly less trusted than getOption), and
 * ignoring it is simpler than validating it.
 */
function deploymentAuthInput(ctx: any, pluginId: string): any {
    const meta = (ctx?.core?.PLUGINS || {})[pluginId] || {};
    const authType = typeof meta.authMode === "string" && meta.authMode ? meta.authMode : "none";
    return {
        authType,
        requiresLogin: authType !== "none",
        contextId: typeof meta.authContext === "string" && meta.authContext ? meta.authContext : undefined,
    };
}

export async function ensureMedGemmaProvider(ctx: any, _clientInput: any = {}) {
    const XS = globalThis.XOPAT_SERVER;
    if (!XS) throw new Error("XOPAT_SERVER helpers are not available.");

    const pluginId = ctx?.itemId || "pathology-medgemma";
    // RPC input is ignored — see deploymentAuthInput above.
    const input = deploymentAuthInput(ctx, pluginId);
    const secure = XS.getSecurePluginConfig(ctx, pluginId);
    const defaults = secure?.providerDefaults || {};

    const ensureManagedPluginProvider = await XS.importServerExport(
        ctx,
        "module:vercel-ai-chat-sdk/server/providerRegistration.server.ts",
        "ensureManagedPluginProvider"
    );
    const { validateUpstreamUrl } = XS;

    const typeId = pick(defaults.id, input.typeId, "medgemma")!;
    const label = pick(defaults.label, input.label, "MedGemma (self-hosted)")!;
    const description = pick(defaults.description, input.description, "MedGemma vision model for pathology analysis")!;
    // Contextual-availability allow-list — SECURE CONFIG ONLY. Empty ⇒ unrestricted.
    const contexts = normalizeContexts(defaults.contexts);
    // `authType` is the CLIENT SECRET TYPE (what HttpClient attaches), not an auth
    // method and not a context id. Default "none": auth is an opt-in addon, so a
    // deployment that configures nothing still gets a working provider.
    const authType = pick(defaults.authType, input.authType, "none")!;
    // A non-login auth mode is authoritative: never fall through to the
    // login-required default.
    const requiresLogin = authType === "none"
        ? false
        : pick(defaults.requiresLogin, input.requiresLogin, true)!;
    // A no-login provider must never carry an auth context id — otherwise the
    // client routes calls through the authed (refreshOn401) path and 401-loops
    // against a context it never logs into. When an availability allow-list is set,
    // default the routing context to its first entry so authed calls run *inside*
    // the allow-list; otherwise fall back to the viewer's main context, "core".
    const contextId = requiresLogin
        ? pick(defaults.contextId, input.contextId, contexts[0] || "core")!
        : null;
    const baseUrl = pick(defaults.baseUrl, input.baseUrl, "")!;
    const defaultModelId = pick(defaults.defaultModelId, input.defaultModelId, "medgemma-4b-it")!;
    const apiKey = pick(defaults.apiKey, input.apiKey, "")!;
    // Deployment-only (never `input`): the endpoint honours `response_format: json_schema`.
    // Off sends a caller's schema as plain JSON mode. See chat-openai-compatible.
    const structuredOutputs = defaults.structuredOutputs === true || defaults.structuredOutputs === "true";
    // NOTE: there is deliberately no `validateUpstream` switch any more. Self-hosted
    // MedGemma usually runs on an internal host, which the SSRF guard rejects by
    // design — the supported way to reach it is the operator allowlist
    // (XOPAT_SSRF_ALLOWED_HOSTS / XOPAT_SSRF_ALLOWED_CIDRS, see server/README.md),
    // never a per-provider bypass flag. See the comment in resolveModel.

    const providerType = buildProviderType({
        id: typeId,
        label,
        description,
        defaultModelId,
        contextId,
        authType,
        requiresLogin,
        fixedConfig: { baseUrl, defaultModelId, structuredOutputs },
        fixedSecrets: { apiKey },
        contexts,
    });

    return ensureManagedPluginProvider(ctx, {
        pluginId,
        managedKey: `${pluginId}:${typeId}:default`,
        adapter: {
            id: "openai-compatible-vision",
            // No model discovery over the network: pathology only needs the
            // configured default model, and a network probe would hit the SSRF
            // guard for internal hosts. Report the configured model directly.
            async listModels({ config, type }: any) {
                const modelId = String(config.defaultModelId || type?.defaultModelId || "").trim();
                if (!modelId) return [];
                return [{
                    id: modelId,
                    label: modelId,
                    multimodal: true,
                    supportsImages: true,
                    supportsFiles: false,
                    supportsToolCalls: false,
                    capabilities: { text: "supported", images: "supported", files: "unsupported", source: "config" },
                }];
            },
            async resolveModel({ instance, modelId, config, secrets }: any) {
                const baseURL = String(config.baseUrl || config.baseURL || "").trim();
                if (!baseURL) throw new Error(`Provider '${instance.label}' is missing baseUrl.`);
                // ALWAYS vet. This used to be opt-in via `config.validateUpstream`,
                // justified by "baseUrl here is operator-only secure config — never
                // user-supplied". That was false: `configOverrides` accepted keys
                // absent from configSchema, so a caller could set both the baseUrl
                // AND the switch that disabled the check, turning this into full
                // SSRF (loopback / link-local / cloud metadata) with the operator's
                // key attached. A self-hosted endpoint on a private network is
                // reached by adding it to the operator allowlist
                // (XOPAT_SSRF_ALLOWED_HOSTS / _CIDRS), which relaxes only the
                // private-IP verdict and keeps redirect + rebinding protection.
                await validateUpstreamUrl(baseURL);
                const key = typeof secrets.apiKey === "string" && secrets.apiKey ? String(secrets.apiKey) : undefined;
                const headers = buildHeaders(config, secrets);
                const supportsStructuredOutputs = config.structuredOutputs === true || config.structuredOutputs === "true";
                return createOpenAICompatible({ name: instance.id, baseURL, apiKey: key, headers, supportsStructuredOutputs })(modelId);
            },
        },
        providerType,
        provider: {
            typeId,
            label,
            description,
            defaultModelId,
            contextId,
            authType,
            requiresLogin,
            // Empty by construction — see the note on deploymentAuthInput.
            config: {},
            secrets: {},
            // Mark the instance internal too; ensureManagedPluginProvider spreads
            // this metadata last, so `hidden` survives next to managedByPlugin/role.
            // Deployer `contexts` spread last so untrusted `input` cannot override.
            metadata: { hidden: true, ...(contexts.length ? { contexts } : {}) },
        },
    });
}
