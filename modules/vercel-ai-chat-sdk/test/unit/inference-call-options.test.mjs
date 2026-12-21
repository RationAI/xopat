/**
 * What `runVisionInference` puts on the wire, and how much of it the server admits.
 *
 * `jsonMode` used to be `providerOptions.openai.response_format`, a key no adapter
 * reads: the OpenAI provider's default factory is the Responses API (JSON goes in
 * `text.format`), openai-compatible reads options under the instance's own name,
 * and Anthropic ignores it. Every extraction reply came back fenced. These vectors
 * assert the REQUEST BODY each real provider factory builds, so an SDK bump that
 * moves the switch again fails here instead of silently costing tokens.
 *
 * Also pinned: reasoning effort / service tier pass only through the operator's
 * allow-list (a browser must not choose what the operator's account pays for),
 * and the RPC admission budget is operator config with today's 4 / 16 default.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const tmp = mkdtempSync(path.join(tmpdir(), "xopat-inference-opts-"));
const serverDir = path.join(fromRoot(), "modules", "vercel-ai-chat-sdk", "server");

const { createOpenAI } = await import("@ai-sdk/openai");
const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");

test.afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// The provider registry is replaced by a stub that hands back whatever model the
// test installed — the vectors are about what inference does with a model, not
// about how one is resolved.
const STUB_REGISTRY = path.join(tmp, "chatRegistry.stub.mjs");
writeFileSync(STUB_REGISTRY, `
export const CHAT_ERR_UNKNOWN_PROVIDER = "CHAT_ERR_UNKNOWN_PROVIDER";
export function resolveUserScope() { return "user:test"; }
export function normalizeContexts(v) { return v; }
export function isProviderAccessError() { return false; }
export function assertLanguageModelCompatible() {}
export class ChatServerRegistry {
    static instance() { return globalThis.__inferenceStub.registry; }
}
`);

let bundleSeq = 0;
/** A fresh copy of inference.server.ts (fresh module state). */
async function loadInference() {
    const outfile = path.join(tmp, `inference-${++bundleSeq}.mjs`);
    await esbuild.build({
        entryPoints: [path.join(serverDir, "inference.server.ts")],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
        // Bundled CJS dependencies `require()` node builtins; give the ESM output a real `require`.
        banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
        plugins: [{
            name: "stub-registry",
            setup(build) {
                build.onResolve({ filter: /chatRegistry\.server$/ }, () => ({ path: STUB_REGISTRY }));
            },
        }],
    });
    return import(pathToFileURL(outfile).href);
}

/** Install `model` as the only provider, under `adapter`, with the given module config. */
function install({ model, adapter = "openai", config = {} }) {
    globalThis.__inferenceStub = {
        registry: {
            async resolveProviderRuntime() {
                return { instance: { id: "inst-1", defaultModelId: "m-1" }, type: { id: "t-1", adapter }, config: {}, secrets: {} };
            },
            getAdapter() { return { resolveModel: async () => model }; },
        },
    };
    globalThis.XOPAT_SERVER = {
        getStaticModuleConfig: () => config,
        getSecureModuleConfig: () => config,
    };
}

test.afterEach(() => {
    delete globalThis.__inferenceStub;
    delete globalThis.XOPAT_SERVER;
});

/** A `fetch` that records each JSON request body and answers with `reply(body)`. */
function recordingFetch(reply) {
    const bodies = [];
    const fetch = async (_url, init) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return new Response(JSON.stringify(reply(body)), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { fetch, bodies };
}

const chatCompletion = (content) => () => ({
    id: "c1", object: "chat.completion", created: 1, model: "m-1",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const responsesReply = (text) => () => ({
    id: "r1", object: "response", created_at: 1, model: "m-1", status: "completed",
    output: [{ type: "message", id: "msg1", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    incomplete_details: null,
});

const ask = (extra = {}) => ({ providerId: "p", prompt: "Return a JSON object.", ...extra });

// ---- JSON mode ---------------------------------------------------------------

test("jsonMode reaches the OpenAI Responses API as text.format @unit", async () => {
    const { fetch, bodies } = recordingFetch(responsesReply('{"ok":true}'));
    install({ model: createOpenAI({ apiKey: "k", fetch })("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonMode: true }));
    expect(bodies[0].text?.format?.type).toBe("json_object");
    expect(out.text).toBe('{"ok":true}');
});

test("jsonMode reaches OpenAI Chat Completions as response_format @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion('{"ok":true}'));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    await runVisionInference({}, ask({ jsonMode: true }));
    expect(bodies[0].response_format?.type).toBe("json_object");
});

test("jsonMode reaches an openai-compatible endpoint as response_format @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion('{"ok":true}'));
    install({ model: createOpenAICompatible({ name: "cerit-instance", baseURL: "https://llm.example/v1", apiKey: "k", fetch })("m-1"), adapter: "openai-compatible" });
    const { runVisionInference } = await loadInference();
    await runVisionInference({}, ask({ jsonMode: true }));
    expect(bodies[0].response_format?.type).toBe("json_object");
});

test("without jsonMode no response format is sent @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("plain"));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    await runVisionInference({}, ask());
    expect(bodies[0].response_format).toBeUndefined();
});

test("a fenced reply under jsonMode is returned as raw text, not thrown @unit", async () => {
    const fenced = '```json\n{"ok":true}\n```';
    const { fetch } = recordingFetch(chatCompletion(fenced));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonMode: true }));
    expect(out.text).toBe(fenced);
    expect(out.finishReason).toBe("stop");
});

// ---- JSON schema -------------------------------------------------------------

const SCHEMA = {
    type: "object",
    properties: { grade: { type: "string", enum: ["G1", "G2"] } },
    required: ["grade"],
    additionalProperties: false,
};

/** A `fetch` that fails each request whose body matches `reject(body)` with a 400 naming the format. */
function rejectingFetch(reject, reply) {
    const bodies = [];
    const fetch = async (_url, init) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (reject(body)) {
            return new Response(JSON.stringify({ error: { message: "Invalid parameter: response_format json_schema is not supported", type: "invalid_request_error" } }),
                { status: 400, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify(reply(body)), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { fetch, bodies };
}

test("jsonSchema reaches the OpenAI Responses API as text.format json_schema @unit", async () => {
    const { fetch, bodies } = recordingFetch(responsesReply('{"grade":"G1"}'));
    install({ model: createOpenAI({ apiKey: "k", fetch })("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonSchema: SCHEMA, jsonSchemaName: "chunk 1" }));
    expect(bodies[0].text?.format?.type).toBe("json_schema");
    expect(bodies[0].text?.format?.name).toBe("chunk_1");
    expect(bodies[0].text?.format?.schema?.properties?.grade?.enum).toEqual(["G1", "G2"]);
    expect(out.outputFormat).toBe("schema");
    expect(out.text).toBe('{"grade":"G1"}');
});

test("jsonSchema reaches Chat Completions as response_format.json_schema @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion('{"grade":"G2"}'));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonSchema: SCHEMA }));
    expect(bodies[0].response_format?.type).toBe("json_schema");
    expect(bodies[0].response_format?.json_schema?.name).toBe("reply");
    expect(out.outputFormat).toBe("schema");
});

test("openai-compatible sends json_schema only with structured outputs @unit", async () => {
    const on = recordingFetch(chatCompletion('{"grade":"G1"}'));
    install({ model: createOpenAICompatible({ name: "i", baseURL: "https://llm.example/v1", apiKey: "k", supportsStructuredOutputs: true, fetch: on.fetch })("m-1"), adapter: "openai-compatible" });
    let { runVisionInference } = await loadInference();
    let out = await runVisionInference({}, ask({ jsonSchema: SCHEMA }));
    expect(on.bodies[0].response_format?.type).toBe("json_schema");
    expect(out.outputFormat).toBe("schema");

    const off = recordingFetch(chatCompletion('{"grade":"G1"}'));
    install({ model: createOpenAICompatible({ name: "i", baseURL: "https://llm.example/v1", apiKey: "k", fetch: off.fetch })("m-1"), adapter: "openai-compatible" });
    ({ runVisionInference } = await loadInference());
    out = await runVisionInference({}, ask({ jsonSchema: SCHEMA }));
    expect(off.bodies[0].response_format?.type).toBe("json_object");
    expect(out.outputFormat).toBe("json");
});

test("a rejected json_schema steps down to JSON mode, then to no format @unit", async () => {
    const { fetch, bodies } = rejectingFetch((b) => !!b.response_format, chatCompletion('{"grade":"G1"}'));
    install({ model: createOpenAI({ apiKey: "k", fetch, }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonSchema: SCHEMA }));
    const formats = bodies.map((b) => b.response_format?.type ?? null);
    // The SDK may retry a 400 itself; what matters is the order of formats tried.
    expect([...new Set(formats)]).toEqual(["json_schema", "json_object", null]);
    expect(out.outputFormat).toBe("none");
});

test("jsonSchema is refused at the boundary when too large or referencing outside itself @unit @security", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("x"));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference, admitJsonSchema } = await loadInference();
    const big = { type: "object", description: "x".repeat(70 * 1024) };
    await expect(runVisionInference({}, ask({ jsonSchema: big }))).rejects.toThrow(/exceeds/);
    await expect(runVisionInference({}, ask({ jsonSchema: { $ref: "https://evil.example/s.json" } }))).rejects.toThrow(/\$ref/);
    await expect(runVisionInference({}, ask({ jsonSchema: [1] }))).rejects.toThrow(/plain JSON object/);
    expect(bodies.length).toBe(0);
    expect(admitJsonSchema({ $defs: { a: { type: "string" } }, $ref: "#/$defs/a" })).toBeTruthy();
});

test("without jsonSchema the request carries no schema and reports its format @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion('{"ok":true}'));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonMode: true }));
    expect(bodies[0].response_format).toEqual({ type: "json_object" });
    expect(out.outputFormat).toBe("json");
});

// ---- reasoning effort / service tier ----------------------------------------

test("reasoning effort and service tier are dropped unless the operator allows them @unit @security", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("x"));
    install({ model: createOpenAI({ apiKey: "k", fetch }).chat("m-1") });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ reasoningEffort: "low", serviceTier: "priority" }));
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(bodies[0].service_tier).toBeUndefined();
    expect(out.reasoningEffort).toBeNull();
    expect(out.serviceTier).toBeNull();
});

test("allow-listed reasoning effort and service tier reach the OpenAI request @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("x"));
    install({
        model: createOpenAI({ apiKey: "k", fetch }).chat("gpt-5-mini"),
        config: { inference: { allowedReasoningEfforts: ["low", "medium"], allowedServiceTiers: ["priority"] } },
    });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ reasoningEffort: "low", serviceTier: "priority" }));
    expect(bodies[0].reasoning_effort).toBe("low");
    expect(bodies[0].service_tier).toBe("priority");
    expect(out.reasoningEffort).toBe("low");
    expect(out.serviceTier).toBe("priority");
});

test("a refused effort falls back to the operator default @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("x"));
    install({
        model: createOpenAI({ apiKey: "k", fetch }).chat("gpt-5-mini"),
        config: { inference: { allowedReasoningEfforts: ["low"], defaultReasoningEffort: "medium" } },
    });
    const { runVisionInference } = await loadInference();
    await runVisionInference({}, ask({ reasoningEffort: "xhigh" }));
    expect(bodies[0].reasoning_effort).toBe("medium");
});

test("a provider that rejects the reasoning parameter is retried without it @unit", async () => {
    const bodies = [];
    const fetch = async (_url, init) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (body.reasoning_effort) {
            return new Response(JSON.stringify({ error: { message: "'minimal' is not a valid value for reasoning_effort", type: "BadRequestError" } }),
                { status: 400, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify(chatCompletion("x")()), { status: 200, headers: { "content-type": "application/json" } });
    };
    install({
        model: createOpenAICompatible({ name: "vllm", baseURL: "https://llm.example/v1", apiKey: "k", fetch })("medgemma"),
        adapter: "openai-compatible",
        config: { inference: { defaultReasoningEffort: "minimal" } },
    });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask());
    expect(bodies.length).toBe(2);
    expect(bodies[0].reasoning_effort).toBe("minimal");
    expect(bodies[1].reasoning_effort).toBeUndefined();
    expect(out.text).toBe("x");
    // The result and audit record say what was actually sent.
    expect(out.reasoningEffort).toBeNull();
});

test("a fenced reply under jsonMode keeps the reasoning it came with @unit", async () => {
    const fenced = '```json\n{"ok":true}\n```';
    const { fetch } = recordingFetch(() => ({
        id: "c1", object: "chat.completion", created: 1, model: "m-1",
        choices: [{ index: 0, message: { role: "assistant", content: fenced, reasoning_content: "thinking it over" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
    install({ model: createOpenAICompatible({ name: "cerit-instance", baseURL: "https://llm.example/v1", apiKey: "k", fetch })("m-1"), adapter: "openai-compatible" });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ jsonMode: true }));
    expect(out.text).toBe(fenced);
    expect(out.reasoningChars).toBe("thinking it over".length);
});

test("service tier is not sent to a non-OpenAI adapter @unit", async () => {
    const { fetch, bodies } = recordingFetch(chatCompletion("x"));
    install({
        model: createOpenAICompatible({ name: "cerit-instance", baseURL: "https://llm.example/v1", apiKey: "k", fetch })("m-1"),
        adapter: "openai-compatible",
        config: { inference: { allowedServiceTiers: ["priority"] } },
    });
    const { runVisionInference } = await loadInference();
    const out = await runVisionInference({}, ask({ serviceTier: "priority" }));
    expect(bodies[0].service_tier).toBeUndefined();
    expect(bodies[0].serviceTier).toBeUndefined();
    expect(out.serviceTier).toBeNull();
});

// ---- admission budget --------------------------------------------------------

test("RPC admission budget defaults to 4 / 16 @unit", async () => {
    install({ model: null });
    const { policy } = await loadInference();
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(4);
    expect(policy.runVisionInference.runtime.queueLimit).toBe(16);
    expect(policy.runTranscription.runtime.maxConcurrency).toBe(4);
    expect(policy.runTranscription.runtime.queueLimit).toBe(16);
});

test("RPC admission budget comes from inference.<kind> config @unit", async () => {
    install({ model: null, config: { inference: { vision: { maxConcurrency: 12, queueLimit: 48 }, transcription: { maxConcurrency: 6 } } } });
    const { policy } = await loadInference();
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(12);
    expect(policy.runVisionInference.runtime.queueLimit).toBe(48);
    expect(policy.runTranscription.runtime.maxConcurrency).toBe(6);
    expect(policy.runTranscription.runtime.queueLimit).toBe(16);
    // Other runtime fields are untouched by the budget getters.
    expect(policy.runVisionInference.runtime.maxBodyBytes).toBe(12 * 1024 * 1024);
});

test("invalid budget values fall back to the defaults @unit", async () => {
    install({ model: null, config: { inference: { vision: { maxConcurrency: 0, queueLimit: "lots" } } } });
    const { policy } = await loadInference();
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(4);
    expect(policy.runVisionInference.runtime.queueLimit).toBe(16);
});

test("the budget follows the request's deployment config, not the first caller's @unit", async () => {
    // getStaticModuleConfig resolves the deployment of the request in scope; the
    // core runtime snapshots the policy once per request, so acquire and release
    // agree without a process-wide memo.
    const byDeployment = {
        shared: { inference: { vision: { maxConcurrency: 4 } } },
        small: { inference: { vision: { maxConcurrency: 1 } } },
    };
    let current = "small";
    install({ model: null });
    globalThis.XOPAT_SERVER.getStaticModuleConfig = () => byDeployment[current];
    const { policy } = await loadInference();
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(1);
    current = "shared";
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(4);
    current = "small";
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(1);
});

test("an unreadable config is not remembered @unit", async () => {
    let broken = true;
    install({ model: null });
    globalThis.XOPAT_SERVER.getStaticModuleConfig = () => {
        if (broken) throw new Error("config not published yet");
        return { inference: { vision: { maxConcurrency: 9 } } };
    };
    const { policy } = await loadInference();
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(4);
    broken = false;
    expect(policy.runVisionInference.runtime.maxConcurrency).toBe(9);
});
