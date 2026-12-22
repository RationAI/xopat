/**
 * The dev-path freshness check stats every build input synchronously, on every
 * RPC and before the auth gate. A positive verdict is therefore reused briefly.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const loader = require(fromRoot("server", "node", "server-module-loader.js"));
const cjsFs = require("node:fs");

test("a fresh verdict is reused briefly, but not under force and not forever @unit", async () => {
    const itemDir = fs.mkdtempSync(path.join(tmpdir(), "xopat-fresh-verdict-"));
    const source = path.join(itemDir, "a.server.js");
    fs.writeFileSync(path.join(itemDir, "include.json"), '{"id":"a"}');
    fs.writeFileSync(source, "export const a = 1;");
    const runtime = { registry: { module: { a: { id: "a", rootDir: itemDir, files: [source] } }, plugin: {} } };

    const original = cjsFs.statSync;
    let stats = 0;
    const compile = async (opts) => {
        stats = 0;
        await loader.compileServerTs(source, runtime, opts);
        return stats;
    };
    try {
        await compile();                                    // builds
        cjsFs.statSync = function (...args) { stats += 1; return original.apply(this, args); };
        expect(await compile(), "first check after a build reads the disk").toBeGreaterThan(0);
        expect(await compile(), "within the window").toBe(0);
        expect(await compile({ force: true }), "force always goes to disk").toBeGreaterThan(0);
        await compile();
        await new Promise(r => setTimeout(r, 1100));
        expect(await compile(), "the verdict expires").toBeGreaterThan(0);
    } finally {
        cjsFs.statSync = original;
        fs.rmSync(itemDir, { recursive: true, force: true });
    }
});
