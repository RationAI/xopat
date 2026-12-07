/**
 * The fabric UI plugin's members other plugins called (`AnnotationsGUI`),
 * served by the WebGL UI plugin.
 */
import { test, expect } from "@xopat/test-harness";
import { fromRoot } from "@xopat/test-harness/paths";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const pluginSrc = existsSync(fromRoot("plugins/annotations/src/legacy-aliases.ts"))
    ? fromRoot("plugins/annotations/src/legacy-aliases.ts") : fromRoot("plugins/annotations-gl/src/legacy-aliases.ts");
const tmp = mkdtempSync(path.join(tmpdir(), "xopat-gui-aliases-"));
const out = path.join(tmp, "aliases.mjs");
await esbuild.build({ entryPoints: [pluginSrc], outfile: out, bundle: true, platform: "neutral", format: "esm", logLevel: "silent" });
const { installLegacyAliases } = await import(pathToFileURL(out).href);
test.afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeGui() {
    const calls = [];
    const viewer = { uniqueId: "v0" };
    const layer = { viewer, selectedIds: () => [1] };
    class Gui {}
    const gui = new Gui();
    Object.assign(gui, {
        log() {},
        getOption: () => "native",
        gl: {
            activeLayer: () => layer, layerFor: v => (v === viewer ? layer : undefined), defaultFormat: () => "native",
            encode: async (l, f, w) => (calls.push(["encode", f, w]), "data"),
            updateSettings: p => calls.push(["settings", p]),
            tools: { get: id => (["select", "brush-add", "rect"].includes(id) ? { id } : undefined) },
            setTool: id => (calls.push(["tool", id]), true),
        },
        files: {
            importFile: async (file, o) => (calls.push(["import", file.name, o.viewer.uniqueId]), true),
            exportFile: async r => (calls.push(["export", r.scope, r.objects, r.presets]), true),
            selectionOf: () => [1],
        },
    });
    globalThis.VIEWER_MANAGER = { viewers: [viewer] };
    delete globalThis.AnnotationsGUI;
    installLegacyAliases(gui);
    return { gui, calls };
}

test("AnnotationsGUI exists and its members reach the WebGL UI", async () => {
    const { gui, calls } = makeGui();
    expect(globalThis.AnnotationsGUI).toBe(gui.constructor);
    await gui.importFromFile({ target: { files: [Object.assign(new Blob(["{}"]), { name: "a.json" })] } }, "v0");
    gui.setExportScope("selected");
    await gui.exportToFile(true, false);
    expect(await gui.getExportData({ format: "geo-json" })).toBe("data");
    gui.enableComments(false);
    expect(gui.switchModeActive("FREE_FORM_TOOL_ADD")).toBe(true);
    expect(gui.switchModeActive("CUSTOM", { factoryID: "rect" })).toBe(true);
    expect(gui.switchModeActive("NOPE")).toBe(false);
    expect(calls).toEqual([
        ["import", "a.json", "v0"],
        ["export", "selected", true, false],
        ["encode", "geo-json", { ids: [1], objects: true, presets: true }],
        ["settings", { commentsEnabled: false }],
        ["tool", "brush-add"],
        ["tool", "rect"],
    ]);
});

test("members the plugin already has are left alone", () => {
    const gui = { setPreferredPresets() { return "own"; }, importFromFile() { return "own"; }, constructor: class {} };
    installLegacyAliases(gui);
    expect(gui.importFromFile()).toBe("own");
});
