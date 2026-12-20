/**
 * A verifier that could not reach its identity backend has NO verdict — and must
 * not be answered like one that refused the caller.
 *
 * Both used to leave as 401 RPC_AUTH_FAILED. The client treats 401 as final, so a
 * backend that was a few seconds slow looked like a logout and every call in that
 * window failed for good (observed: 12 inference calls lost in ~65 s, recovered
 * with no new login). A verifier now throws `RpcAuthUnavailableError`; core still
 * refuses the request (fail-closed) but answers 503 RPC_VERIFIER_UNAVAILABLE with
 * `retriable: true`, which the client's existing retry budget absorbs.
 *
 * The mode matrix is the part easy to get subtly wrong: an unavailable verifier
 * must never turn a refusal into "try again" ("all"), and must never turn a
 * possible pass into a refusal ("any").
 */
import { test, expect } from "@xopat/test-harness";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const auth = require("../../../server/node/auth.js");
const {
    registerRpcAuthVerifier, registerProxyAuthVerifier, verifyRpcAuth, verifyProxyAuth,
    requireRpcAuthContext, RpcAuthUnavailableError, RpcAuthContextError,
} = auth;

// Unique names: the verifier registry is process-wide and shared with other specs.
const P = "test-unavail";
registerRpcAuthVerifier(`${P}-pass`, async () => ({ ok: true, user: { sub: "alice" } }));
registerRpcAuthVerifier(`${P}-refuse`, async () => ({ ok: false }));
registerRpcAuthVerifier(`${P}-throw`, async () => { throw new Error("bad token"); });
registerRpcAuthVerifier(`${P}-down`, async () => { throw new RpcAuthUnavailableError("backend timed out"); });
registerRpcAuthVerifier(`${P}-down-later`, async () => {
    throw new RpcAuthUnavailableError("backend cold", { retryAfterMs: 2500 });
});
// A verifier bundled with its own copy of the class: the code is the contract.
registerRpcAuthVerifier(`${P}-down-by-code`, async () => {
    throw Object.assign(new Error("no verdict"), { code: "RPC_VERIFIER_UNAVAILABLE" });
});
registerProxyAuthVerifier(`${P}-down`, async () => { throw new RpcAuthUnavailableError("backend timed out"); });
registerProxyAuthVerifier(`${P}-refuse`, async () => ({ ok: false }));

function fakeRes() {
    const res = {
        status: 0, headers: {}, body: "",
        writeHead(status, headers = {}) { res.status = status; res.headers = headers; return res; },
        end(chunk) { if (chunk) res.body += String(chunk); },
    };
    return res;
}

async function rpc(verifiers, mode = "all") {
    const req = { headers: {} };
    const res = fakeRes();
    const result = await verifyRpcAuth(req, res, {}, { verifiers: verifiers.map(v => `${P}-${v}`), mode },
        { kind: "module", itemId: "demo", method: "m" });
    let body = null;
    try { body = res.body ? JSON.parse(res.body) : null; } catch (_) { /* plain */ }
    return { result, status: res.status, headers: res.headers, body };
}

test("an unavailable verifier answers 503 RPC_VERIFIER_UNAVAILABLE, retriable, still refused @unit @security", async () => {
    const out = await rpc(["down"]);
    expect(out.result.ok).toBe(false);
    expect(out.status).toBe(503);
    expect(out.body).toEqual({
        error: "Service unavailable: could not verify the caller",
        code: "RPC_VERIFIER_UNAVAILABLE",
        retriable: true,
    });
    expect(out.headers["Retry-After"]).toBeUndefined();
    // Clients match the RPC_AUTH prefix as a refusal; this is not one.
    expect(out.body.code.startsWith("RPC_AUTH")).toBe(false);
});

test("retryAfterMs becomes a Retry-After header in whole seconds @unit", async () => {
    const out = await rpc(["down-later"]);
    expect(out.status).toBe(503);
    expect(out.headers["Retry-After"]).toBe("3");
});

test("an error carrying the code counts even without the class @unit", async () => {
    expect((await rpc(["down-by-code"])).status).toBe(503);
});

test("a refusal is still 401 RPC_AUTH_FAILED, never retriable @unit @security", async () => {
    for (const v of ["refuse", "throw"]) {
        const out = await rpc([v]);
        expect(out.status, v).toBe(401);
        expect(out.body, v).toEqual({ error: "Unauthorized: RPC auth failed", code: "RPC_AUTH_FAILED" });
    }
});

test("mode all: any refusal refuses, whatever order the unavailable verifier ran in @unit @security", async () => {
    expect((await rpc(["refuse", "down"], "all")).status).toBe(401);
    expect((await rpc(["down", "refuse"], "all")).status).toBe(401);
    expect((await rpc(["down", "throw"], "all")).status).toBe(401);
    // No refusal, but one verifier had no verdict: not authorized, try again.
    expect((await rpc(["pass", "down"], "all")).status).toBe(503);
    expect((await rpc(["down", "pass"], "all")).status).toBe(503);
    const passed = await rpc(["pass", "pass"], "all");
    expect(passed.result.ok).toBe(true);
    expect(passed.result.user.id).toBe("alice");
});

test("mode any: a pass passes; an unavailable verifier keeps a refusal from being final @unit @security", async () => {
    const passed = await rpc(["down", "pass"], "any");
    expect(passed.result.ok).toBe(true);
    expect(passed.status).toBe(0);
    expect((await rpc(["pass", "down"], "any")).result.ok).toBe(true);
    // The one that could not answer might have passed.
    expect((await rpc(["refuse", "down"], "any")).status).toBe(503);
    expect((await rpc(["down", "refuse"], "any")).status).toBe(503);
    // Only a set where every verifier refused is a refusal.
    expect((await rpc(["refuse", "throw"], "any")).status).toBe(401);
});

test("requireRpcAuthContext reports unavailable as a retriable RPC_VERIFIER_UNAVAILABLE @unit @security", async () => {
    const core = { CORE: { server: { secure: { rpcVerifiers: { default: { verifiers: [`${P}-down`] } } } } } };
    const ctx = { req: { headers: {} }, core, kind: "module", itemId: "demo", method: "m" };
    const err = await requireRpcAuthContext(ctx, "core").then(() => null, e => e);
    expect(err).toBeInstanceOf(RpcAuthContextError);
    expect(err.code).toBe("RPC_VERIFIER_UNAVAILABLE");
    expect(err.retriable).toBe(true);

    const refusedCore = { CORE: { server: { secure: { rpcVerifiers: { default: { verifiers: [`${P}-refuse`] } } } } } };
    const refused = await requireRpcAuthContext({ ...ctx, core: refusedCore }, "core").then(() => null, e => e);
    expect(refused.code).toBe("RPC_AUTH_CONTEXT_FAILED");
    expect(refused.retriable).toBeUndefined();
});

test("a proxy verifier with no verdict answers 503, a refusing one 401 @unit @security", async () => {
    const call = async (name) => {
        const res = fakeRes();
        const ok = await verifyProxyAuth({ headers: {} }, res, {}, "demo",
            { auth: { verifiers: [`${P}-${name}`] } }, "https://upstream.example");
        return { ok, status: res.status };
    };
    expect(await call("down")).toEqual({ ok: false, status: 503 });
    expect(await call("refuse")).toEqual({ ok: false, status: 401 });
});
