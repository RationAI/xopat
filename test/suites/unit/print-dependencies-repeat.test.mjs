/**
 * The core is cached across page renders, so printing an element's scripts must
 * not alter the element. Object-form local includes used to have `src` rewritten
 * in place: the second page got `modules/a/modules/a/x.js?v=1?v=1`.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { loadModules } = require(fromRoot("server", "templates", "javascript", "modules.js"));

test("printing an element twice yields the same markup @unit", () => {
    const root = mkdtempSync(path.join(tmpdir(), "xopat-print-deps-"));
    try {
        const abs = root.replace(/\\/g, "/") + "/modules/";
        mkdirSync(abs + "a", { recursive: true });
        writeFileSync(abs + "a/x.js", "");
        const core = {
            CORE: { client: {} }, ENV: {}, MODULES: {}, VERSION: "1",
            ABS_MODULES: abs, MODULES_FOLDER: "modules/",
            isType: (x, t) => (t === "array" ? Array.isArray(x) : Boolean(x) && typeof x === t),
            parseBool: (x) => (typeof x === "boolean" ? x : undefined),
        };
        loadModules(core, () => false, () => "", { t: (k) => k });
        const item = { id: "a", directory: "a", includes: [{ src: "./x.js", defer: true }] };

        const first = core.printDependencies("modules/", item, false);
        expect(first).toContain('src="modules/a/x.js?v=1"');
        expect(core.printDependencies("modules/", item, false)).toBe(first);
        expect(item.includes[0].src).toBe("./x.js");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
