/**
 * Transpile one of the plugin's TypeScript sources (with its imports) into a
 * temporary ESM file and import it. Same approach as the markdown module tests:
 * the esbuild the repository already depends on, nothing written to the repo.
 */
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const srcDir = path.join(fromRoot(), "plugins", "annotations-gl", "src");

export function makeBuilder(prefix) {
    const tmp = mkdtempSync(path.join(tmpdir(), `xopat-aglgui-${prefix}-`));
    const build = async (name) => {
        const outfile = path.join(tmp, `${name.replace(/[\\/]/g, "_")}.mjs`);
        await esbuild.build({
            entryPoints: [path.join(srcDir, `${name}.ts`)],
            outfile,
            bundle: true,
            platform: "neutral",
            format: "esm",
            logLevel: "silent",
        });
        return import(pathToFileURL(outfile).href);
    };
    /**
     * Bundle an ad-hoc entry (source text resolved against `src/`). Use it when a
     * test needs several sources from ONE bundle — the page-wide registries
     * (`KINDS`, `PROPS`) are module singletons, so separately built files do not
     * share them.
     */
    const buildFrom = async (name, source) => {
        const outfile = path.join(tmp, `${name}.mjs`);
        await esbuild.build({
            stdin: { contents: source, resolveDir: srcDir, loader: "ts", sourcefile: `${name}.ts` },
            outfile,
            bundle: true,
            platform: "neutral",
            format: "esm",
            logLevel: "silent",
        });
        return import(pathToFileURL(outfile).href);
    };
    const cleanup = () => rmSync(tmp, { recursive: true, force: true });
    return { build, buildFrom, cleanup };
}
