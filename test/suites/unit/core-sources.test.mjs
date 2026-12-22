/**
 * Change detection behind the non-production core cache.
 *
 * Two failures matter: missing an edit (a developer reloads and sees the old
 * config) and firing without one (every request pays the blocking scan again).
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createCoreSourceWatch } = require(fromRoot("server", "node", "core-sources.js"));

let root, fired, watch;
const file = (...p) => path.join(root, ...p);
const make = (opts = {}) => createCoreSourceWatch({
    absPath: root, envPath: file("env.json"), onChange: () => { fired += 1; }, ...opts,
});

test.beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "xopat-core-sources-"));
    for (const dir of ["src", "modules/a", "plugins/b"]) mkdirSync(file(dir), { recursive: true });
    writeFileSync(file("src/config.json"), "{}");
    writeFileSync(file("env.json"), "{}");
    writeFileSync(file("modules/a/include.json"), "{}");
    writeFileSync(file("plugins/b/include.json"), "{}");
    fired = 0;
    watch = make();
    await watch.check();
    fired = 0;
});
test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test("an unchanged tree never fires @unit", async () => {
    await watch.check();
    await watch.check();
    expect(fired).toBe(0);
});

for (const [what, edit] of [
    ["editing include.json", () => writeFileSync(file("plugins/b/include.json"), '{"id":"b"}')],
    ["editing src/config.json", () => writeFileSync(file("src/config.json"), '{"a":1}')],
    ["editing the ENV file", () => writeFileSync(file("env.json"), '{"core":{}}')],
    ["adding an element", () => mkdirSync(file("modules/c"))],
    ["removing an element", () => rmSync(file("plugins/b"), { recursive: true })],
    ["adding server.json", () => writeFileSync(file("modules/a/server.json"), "{}")],
    ["adding style.css", () => writeFileSync(file("modules/a/style.css"), "")],
]) {
    test(`${what} fires exactly once @unit`, async () => {
        edit();
        await watch.check();
        await watch.check();
        expect(fired).toBe(1);
    });
}

test("an edit made while a check is running is seen by the next check() @unit", async () => {
    const early = watch.check();
    writeFileSync(file("env.json"), '{"core":{"edited":true}}');
    await watch.check();
    expect(fired, "the caller arrived after the edit, so it must not resolve before it is seen").toBe(1);
    await early;
});

test("callers arriving mid-check share one follow-up run @unit", async () => {
    const early = watch.check();
    const late = [watch.check(), watch.check(), watch.check()];
    expect(new Set(late).size).toBe(1);
    expect(late[0]).not.toBe(early);
    await Promise.all(late);
});

test("touch() is rate-limited and still notices the edit later @unit", async () => {
    const limited = make({ minIntervalMs: 300 });
    await limited.check();
    fired = 0;
    writeFileSync(file("env.json"), '{"core":{}}');
    limited.touch();
    await new Promise(r => setTimeout(r, 100));
    expect(fired, "inside the interval").toBe(0);
    await expect.poll(() => { limited.touch(); return fired; }, { timeout: 5000 }).toBe(1);
});

test("inline XOPAT_ENV JSON is tolerated @unit", async () => {
    const inline = make({ envPath: '{"core":{}}' });
    await inline.check();
    await inline.check();
    expect(fired).toBe(1);
});
