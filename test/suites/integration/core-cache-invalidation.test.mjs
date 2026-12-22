/**
 * The core scan is cached outside production too; an edit must still apply
 * without a restart. Writes only to the worker's scratch ENV.
 */
import { test, expect } from "@xopat/test-harness";

const marker = (n) => ({ core: { setup: { branding: { title: `core-cache-${n}` } } } });

test("an ENV edit is served by the very next page load", {
    tag: ["@integration"],
}, async ({ xopatServer }) => {
    test.skip(xopatServer.scratch.isProduction, "production is restart-to-invalidate by design");
    const before = xopatServer.scratch.read();
    const title = async () => /<title>(.*?)<\/title>/.exec(await (await fetch(`${xopatServer.baseURL}/`)).text())?.[1];
    try {
        for (const n of [1, 2, 3]) {
            // The scratch file directly, not setEnv(): setEnv loads a page itself.
            xopatServer.scratch.patch(marker(n));
            expect(await title()).toBe(`core-cache-${n}`);
            expect(await title(), "and stays once cached").toBe(`core-cache-${n}`);
        }
    } finally {
        await xopatServer.replaceEnv(before);
    }
});

test("requests that are not page loads pick an edit up in the background", {
    tag: ["@integration"],
}, async ({ xopatServer }) => {
    test.skip(xopatServer.scratch.isProduction, "production is restart-to-invalidate by design");
    const before = xopatServer.scratch.read();
    // `client-rpc.js` is built from the core and interpolates this timing.
    const script = async () => (await fetch(`${xopatServer.baseURL}/server/client-rpc.js`)).text();
    try {
        const original = await script();
        xopatServer.scratch.patch({ core: { server: { rpc: { streamHeartbeatMs: 23_456 } } } });
        await expect.poll(async () => (await script()) !== original, { timeout: 10_000 }).toBe(true);
    } finally {
        await xopatServer.replaceEnv(before);
    }
});
