/**
 * Deployment ENV composition — the single merge authority.
 *
 * ## Why this exists
 *
 * The server takes exactly one deployment configuration: `XOPAT_ENV` names a
 * file (or carries inline JSON), it is parsed, and `ENV.core` is deep-merged
 * over `src/config.json` — see `objectMergeRecursiveDistinct` and the
 * three-way resolution in `server/templates/javascript/core.js`. There is no
 * inheritance and no composition, so "IDC DICOM **with** SAML auth" has
 * historically meant hand-copying blocks into yet another whole-file variant.
 * That is how `env/` grew ~35 near-identical files differing by a handful of
 * lines each, with nothing recording *which* lines.
 *
 * This module makes a deployment an ordered list of **layers** instead: small
 * secret-free fragments (`env/parts/**`), named presets (`env/presets.json`),
 * and — because a custom configuration must stay first-class — any whole ENV
 * file, all in the same selector list. The composed result is a plain ENV
 * object the server already understands, so nothing downstream changes.
 *
 * ## What it refuses to do
 *
 * Composition without conflict detection would reproduce the original bug with
 * extra steps: a silent winner is exactly what makes today's 35 files
 * untrustworthy. So every leaf write is recorded with its provenance, and two
 * layers writing the same leaf to different values is an error, not a
 * last-wins merge. Layers that *exist* to be overridden (a `$base`, an explicit
 * `--set`) are exempt by role, so only genuine ambiguity blocks.
 *
 * It also never substitutes `<% VAR %>` placeholders. Those are resolved by the
 * server at read time against `process.env` (`core.js`, mirrored in
 * `server/php/inc/core.php`), which keeps the composed artifact secret-free and
 * safe to paste into a bug report. This module only *reports* which names a
 * composition needs.
 *
 * Consumers: `server/utils/node/env-cli.mjs` (the `npm run up` runner) and
 * `test/harness/env-scratch.mjs` (the Playwright deployment matrix).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parse } from "comment-json";

// The server's own deployment validator — one definition of what a deployment
// may carry, so `up:check` refuses exactly what the server would ignore.
const { listDeploymentProblems } = createRequire(import.meta.url)("../../templates/javascript/deployments.js");

/* ------------------------------------------------------------------ paths */

function findRepoRoot(start) {
    let dir = start;
    for (;;) {
        const manifest = path.join(dir, "package.json");
        if (existsSync(manifest)) {
            try {
                const pkg = JSON.parse(readFileSync(manifest, "utf8"));
                if (pkg.name === "xopat" && existsSync(path.join(dir, "src", "config.json"))) return dir;
            } catch { /* unreadable manifest — keep walking */ }
        }
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error(`[env-compose] could not locate the repository root above ${start}`);
        dir = parent;
    }
}

/** Absolute path of the xOpat checkout this module belongs to. */
export const repoRoot = findRepoRoot(import.meta.dirname);

/** Resolve a repo-relative path. */
export const fromRoot = (...parts) => path.resolve(repoRoot, ...parts);

/** Where the tracked fragment library lives. */
export const PARTS_DIR = "env/parts";
/** Where the tracked preset catalogue lives. */
export const PRESETS_FILE = "env/presets.json";

/* ------------------------------------------------------------- primitives */

/**
 * Parse a JSONC file the way the server does (comments stripped, so the result
 * is plain data with no `comment-json` symbols attached). Missing file → `{}`.
 */
export function readJsonc(file) {
    const abs = path.isAbsolute(file) ? file : fromRoot(file);
    if (!existsSync(abs)) return {};
    return parse(readFileSync(abs, "utf8"), undefined, true) ?? {};
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Structural equality for JSON data. */
export function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (typeof a !== "object") return false;
    if (Array.isArray(a)) {
        return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
    }
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

const clone = (v) => (v === undefined ? v : structuredClone(v));

/**
 * Deep merge, arrays replaced wholesale — the server's ENV-over-config overlay
 * (`core.js` `objectMergeRecursiveDistinct`). Copied values are cloned so the
 * result never aliases (and cannot later mutate) a cached layer.
 *
 * One deliberate divergence: the server recurses when an *array* overlays a
 * plain object, merging indices into it. That is incoherent, so here an array
 * always replaces — and the conflict detector reports the case as a type
 * change rather than letting the two implementations disagree silently.
 */
export function mergeDeep(base, overlay) {
    if (!isPlainObject(overlay)) return overlay === undefined ? clone(base) : clone(overlay);
    // Clone rather than spread: a shallow copy would leave every subtree the
    // overlay does not touch aliasing the source layer, and a later in-place
    // edit of the result (the test harness patches its scratch ENV) would
    // silently rewrite a cached fragment.
    const out = isPlainObject(base) ? clone(base) : {};
    for (const [key, value] of Object.entries(overlay)) {
        out[key] = isPlainObject(value) ? mergeDeep(out[key], value) : clone(value);
    }
    return out;
}

/* ------------------------------------------------------------------ layers */

const META_KEY = "$meta";
const BASE_KEY = "$base";
const LAYERS_KEY = "$layers";
const STRUCTURAL_KEYS = new Set([META_KEY, BASE_KEY, LAYERS_KEY, "$schema"]);

const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Split a raw file body into its composition metadata and its ENV payload. */
function splitBody(body) {
    const meta = isPlainObject(body?.[META_KEY]) ? body[META_KEY] : {};
    const bases = [...asList(body?.[BASE_KEY]), ...asList(body?.[LAYERS_KEY])].filter(
        (s) => typeof s === "string" && s.trim());
    const data = {};
    for (const [k, v] of Object.entries(body ?? {})) {
        if (!STRUCTURAL_KEYS.has(k)) data[k] = v;
    }
    return { meta, bases, data };
}

/** Every fragment id available in `env/parts/**` (posix-style, no extension). */
export function listFragments() {
    const root = fromRoot(PARTS_DIR);
    const out = [];
    const walk = (dir, prefix) => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir).sort()) {
            const abs = path.join(dir, entry);
            if (statSync(abs).isDirectory()) walk(abs, prefix ? `${prefix}/${entry}` : entry);
            else if (entry.endsWith(".json")) {
                const id = `${prefix ? `${prefix}/` : ""}${entry.slice(0, -5)}`;
                const { meta } = splitBody(readJsonc(abs));
                out.push({ id, file: path.relative(repoRoot, abs).split(path.sep).join("/"), meta });
            }
        }
    };
    walk(root, "");
    return out;
}

/** The preset catalogue, or `{}` when the file is absent. */
export function loadPresets() {
    const body = readJsonc(PRESETS_FILE);
    return isPlainObject(body?.presets) ? body.presets : {};
}

function fragmentFile(selector) {
    const rel = selector.endsWith(".json") ? selector : `${selector}.json`;
    const abs = fromRoot(PARTS_DIR, rel);
    return existsSync(abs) ? abs : null;
}

function fileFor(selector) {
    const abs = path.isAbsolute(selector) ? selector : fromRoot(selector);
    return existsSync(abs) && statSync(abs).isFile() ? abs : null;
}

function suggestions(selector, presets) {
    const needle = selector.toLowerCase().replace(/[^a-z0-9]/g, "");
    const pool = [...Object.keys(presets), ...listFragments().map((f) => f.id)];
    const near = pool.filter((c) => {
        const hay = c.toLowerCase().replace(/[^a-z0-9]/g, "");
        return hay.includes(needle) || needle.includes(hay.split("/").pop() ?? "");
    });
    return near.slice(0, 6);
}

/**
 * Resolve an ordered selector list into a flat, deduplicated layer list.
 *
 * A selector is, in order of precedence: a preset name, a fragment id under
 * `env/parts/`, or a path to any ENV file. That last rule is what keeps a
 * hand-written deployment first-class — `up -- env/env.mine.json logging/chat`
 * layers a fragment over a whole custom ENV.
 *
 * One rule lets a preset be a starting point rather than a sealed unit: a
 * selector given **directly** replaces whatever a preset put in the same
 * dimension. `default data/tiff-webtiff` is the default deployment over other
 * slides — not a conflict between `data/synthetic-dzi` and `data/tiff-webtiff`.
 * Two direct selectors in one dimension are still two answers to one question,
 * and still conflict. The same rule holds along `extends`: a preset's own layer
 * replaces what its parent put in that dimension. A preset's `override` block
 * is kept as written; it is the preset's own last word and may now refer to a
 * layer that is gone.
 *
 * @returns {{layers: Layer[], defaults: object, env: object, unresolvableVars: object[],
 *            replaced: {replaced: string, by: string, preset: string}[]}}
 *   `defaults` are `$meta.defaults` from fragments (lowest precedence process
 *   env), `env` are preset `env` blocks (values the server reads *before* any
 *   config, so they cannot live in the ENV file itself). `unresolvableVars`
 *   are placeholders written into either of those — see `scanProcessEnvValues`.
 */
export function expandSelectors(selectors, opts = {}) {
    const presets = opts.presets ?? loadPresets();
    const layers = [];
    const byId = new Map();
    const defaults = {};
    const env = {};
    const unresolvableVars = [];
    const seen = new Set();
    const replaced = [];
    const isPeer = (l) => l.dimension && l.role !== "base" && l.role !== "override";

    const push = (layer) => {
        const existing = byId.get(layer.id);
        if (existing) {
            // A shared base pulled in by two selectors is not two layers.
            if (existing.role !== "base" && layer.role === "base") existing.role = "base";
            // Named directly as well as by a preset: it is the direct answer.
            if (!layer.via) existing.via = null;
            return;
        }
        byId.set(layer.id, layer);
        layers.push(layer);
    };

    const addFile = (absFile, { id, kind, role, via = null, allowMissing = false }) => {
        if (seen.has(absFile)) {
            throw new Error(`[env-compose] circular layer chain at ${id}`);
        }
        seen.add(absFile);
        if (!allowMissing && !existsSync(absFile)) {
            throw new Error(`[env-compose] layer file not found: ${id}`);
        }
        const { meta, bases, data } = splitBody(readJsonc(absFile));
        // A layer reached as somebody's base exists to be overridden, whatever
        // role it declares for itself.
        for (const base of bases) resolve(base, "base", via);
        seen.delete(absFile);
        scanProcessEnvValues(meta.defaults, `${id} $meta.defaults`, unresolvableVars);
        push({
            id,
            kind,
            via,
            file: path.relative(repoRoot, absFile).split(path.sep).join("/"),
            role: role ?? (meta.role || "layer"),
            dimension: typeof meta.dimension === "string" ? meta.dimension : null,
            meta,
            data,
        });
    };

    const addPreset = (name, role) => {
        if (seen.has(`preset:${name}`)) throw new Error(`[env-compose] circular preset chain at ${name}`);
        seen.add(`preset:${name}`);
        const preset = presets[name];
        const inheritedFrom = layers.length;
        for (const parent of asList(preset.extends)) {
            if (!presets[parent]) throw new Error(`[env-compose] preset "${name}" extends unknown preset "${parent}"`);
            addPreset(parent, role);
        }
        const inherited = layers.slice(inheritedFrom);
        const ownFrom = layers.length;
        for (const sel of asList(preset.layers)) resolve(sel, role, name);
        // A preset's own layer replaces what it inherited in the same dimension,
        // so `extends` is a real starting point: `annotations-gl-zstack` is
        // `annotations-gl` with another data source, not a restated layer list.
        for (const own of layers.slice(ownFrom).filter(isPeer)) {
            for (const old of inherited.filter((l) => isPeer(l) && l.dimension === own.dimension && layers.includes(l))) {
                layers.splice(layers.indexOf(old), 1);
                byId.delete(old.id);
                replaced.push({ replaced: old.id, by: own.id, preset: old.via });
            }
        }
        scanProcessEnvValues(preset.env, `preset:${name} env`, unresolvableVars);
        Object.assign(env, preset.env ?? {});
        if (isPlainObject(preset.override) && Object.keys(preset.override).length) {
            push({
                id: `preset:${name}#override`,
                kind: "override",
                file: PRESETS_FILE,
                role: "override",
                via: name,
                dimension: null,
                meta: {},
                data: preset.override,
            });
        }
        seen.delete(`preset:${name}`);
    };

    const resolve = (selector, role, via = null) => {
        if (typeof selector !== "string" || !selector.trim()) {
            throw new Error(`[env-compose] invalid selector: ${JSON.stringify(selector)}`);
        }
        const sel = selector.trim();
        if (presets[sel]) return addPreset(sel, role);
        const frag = fragmentFile(sel);
        if (frag) return addFile(frag, { id: sel, kind: "fragment", role, via });
        const file = fileFor(sel);
        if (file) {
            const id = path.isAbsolute(sel) ? sel : path.relative(repoRoot, file).split(path.sep).join("/");
            return addFile(file, { id, kind: "file", role, via });
        }
        const near = suggestions(sel, presets);
        throw new Error(
            `[env-compose] unknown selector "${sel}" — not a preset, not env/parts/${sel}.json, not a file.` +
            (near.length ? `\n  did you mean: ${near.join(", ")}` : "") +
            `\n  run \`npm run up -- --list\` to see everything available.`);
    };

    for (const selector of selectors) {
        if (opts.allowMissingFile && typeof selector === "string" && !presets[selector] &&
            !fragmentFile(selector) && !fileFor(selector)) {
            // Back-compat with the harness default (`env/env.json` may not exist).
            const abs = path.isAbsolute(selector) ? selector : fromRoot(selector);
            addFile(abs, { id: selector, kind: "file", allowMissing: true });
            continue;
        }
        resolve(selector, undefined);
    }

    // A direct selector replaces a preset's answer in the same dimension.
    for (const direct of layers.filter((l) => isPeer(l) && !l.via)) {
        for (const other of layers.filter((l) => isPeer(l) && l.via && l.dimension === direct.dimension)) {
            layers.splice(layers.indexOf(other), 1);
            replaced.push({ replaced: other.id, by: direct.id, preset: other.via });
        }
    }
    // Collected from the layers that survived, so a replaced fragment does not
    // leave its process-env defaults behind.
    for (const layer of layers) Object.assign(defaults, layer.meta?.defaults ?? {});
    return { layers, defaults, env, unresolvableVars, replaced };
}

/* -------------------------------------------------------------- composition */

/**
 * A layer that exists to be overridden is never a conflict party: a `$base`
 * states the starting point, an `--set`/preset override states the last word.
 * Only two peers disagreeing is ambiguous.
 */
const exempt = (current, previous) =>
    previous.role === "base" || current.role === "base" || current.role === "override";

/**
 * Merge layers, recording per-leaf provenance and every ambiguity found.
 *
 * A *leaf* is any value that is not a plain object — scalars, `null`, and
 * **arrays**, because arrays are replaced wholesale by the server's merge and
 * a silent whole-array replacement is precisely the failure mode being
 * designed out.
 *
 * Always returns a merged `env` (last-wins) so callers can report conflicts and
 * still honour `--force`.
 */
export function composeLayers(layers) {
    const leaves = new Map();       // path → {layer, value}
    const containers = new Map();   // path → layer id that first descended
    const conflicts = [];
    const warnings = [];

    const record = (layer, node, prefix) => {
        for (const [key, value] of Object.entries(node)) {
            const p = prefix ? `${prefix}.${key}` : key;
            const prev = leaves.get(p);
            if (isPlainObject(value)) {
                if (prev && !exempt(layer, prev.layer)) {
                    conflicts.push({
                        kind: "object-over-leaf", path: p,
                        parties: [{ layer: prev.layer.id, value: prev.value }, { layer: layer.id, value: "{…}" }],
                    });
                }
                leaves.delete(p);
                if (!containers.has(p)) containers.set(p, layer.id);
                record(layer, value, p);
                continue;
            }
            if (containers.has(p)) {
                if (!exempt(layer, { role: "layer", id: containers.get(p) })) {
                    conflicts.push({
                        kind: "leaf-over-subtree", path: p,
                        parties: [{ layer: containers.get(p), value: "{…}" }, { layer: layer.id, value }],
                    });
                }
            } else if (prev && !deepEqual(prev.value, value) && !exempt(layer, prev.layer)) {
                conflicts.push({
                    kind: Array.isArray(prev.value) && Array.isArray(value) ? "array-replacement" : "differing-leaf",
                    path: p,
                    parties: [{ layer: prev.layer.id, value: prev.value }, { layer: layer.id, value }],
                });
            }
            leaves.set(p, { layer, value });
        }
    };

    let env = {};
    for (const layer of layers) {
        record(layer, layer.data, "");
        env = mergeDeep(env, layer.data);
    }

    // Dimension exclusivity: two data sources or two auth brokers conflict even
    // when their key paths never touch.
    const byDimension = new Map();
    for (const layer of layers) {
        if (!layer.dimension || layer.role === "base" || layer.role === "override") continue;
        if (!byDimension.has(layer.dimension)) byDimension.set(layer.dimension, []);
        byDimension.get(layer.dimension).push(layer.id);
    }
    for (const [dimension, ids] of byDimension) {
        if (ids.length > 1) conflicts.push({ kind: "dimension", dimension, parties: ids.map((id) => ({ layer: id })) });
    }

    // A proxy alias and an absolute `baseURL` in one block is never what was
    // meant: the client appends `baseURL` AFTER `/proxy/<alias>/`, so the pair
    // composes `/proxy/<alias>/http://host:port/...`. It is reported as a
    // conflict because it is one — two layers each stating the transport, with
    // `data/*` naming the origin and a `transport/*` overlay naming the alias —
    // and because a composition that cannot work should not start.
    for (const [p, { value }] of leaves) {
        if (!p.endsWith(".proxy") || typeof value !== "string" || !value) continue;
        const basePath = `${p.slice(0, -".proxy".length)}.baseURL`;
        const baseLeaf = leaves.get(basePath);
        if (!baseLeaf || typeof baseLeaf.value !== "string" || !/^https?:\/\//i.test(baseLeaf.value)) continue;
        conflicts.push({
            kind: "proxy-absolute-base", path: basePath,
            parties: [
                { layer: baseLeaf.layer.id, value: baseLeaf.value },
                { layer: leaves.get(p).layer.id, value: `proxy: ${value}` },
            ],
        });
    }

    // Declared incompatibilities, symmetric.
    const present = new Set(layers.map((l) => l.id));
    for (const layer of layers) {
        for (const other of asList(layer.meta?.conflictsWith)) {
            if (present.has(other) && layer.id < other) {
                conflicts.push({ kind: "declared", parties: [{ layer: layer.id }, { layer: other }] });
            }
        }
    }

    // The server flattens `core.client` down to `client[active_client]` and
    // silently drops the rest, so a fragment writing under the wrong client key
    // produces no conflict yet no effect either.
    const active = env?.core?.active_client;
    // Named deployments may switch `active_client`; a client block one of them
    // selects is live, not discarded.
    const selectable = new Set([active]);
    for (const def of Object.values(isPlainObject(env?.deployments) ? env.deployments : {})) {
        const sel = def?.core?.active_client;
        if (typeof sel === "string") selectable.add(sel);
    }
    const clients = Object.keys(env?.core?.client ?? {});
    const discarded = clients.filter((c) => !selectable.has(c));
    if (active && discarded.length) {
        warnings.push({
            kind: "inactive-client",
            message: `core.active_client is "${active}" but core.client also defines ${
                discarded.map((c) => `"${c}"`).join(", ")
            } — the server discards those.`,
        });
    }
    if (active) {
        for (const [p, { layer }] of leaves) {
            const m = /^core\.client\.([^.]+)\./.exec(p);
            if (m && !selectable.has(m[1])) {
                warnings.push({
                    kind: "inactive-client-write",
                    message: `${layer.id} writes ${p}, but core.active_client is "${active}" — it has no effect.`,
                });
                break;
            }
        }
    }

    const provenance = {};
    for (const [p, { layer }] of [...leaves].sort(([a], [b]) => a.localeCompare(b))) provenance[p] = layer.id;

    return { env, provenance, conflicts, warnings, layers };
}

/* ------------------------------------------------------------- deployments */

/**
 * Expand `deployments.<id>.$layers` in a composed ENV (in place).
 *
 * A named deployment (server/templates/javascript/deployments.js) is an
 * env-shaped overlay; `$layers` lets it be built from the same fragments and
 * presets as a whole deployment — `"$layers": ["data/dicomweb-idc"]` — instead
 * of hand-copying their blocks. Each deployment is composed on its own (full
 * conflict detection among ITS layers, paths reported under
 * `deployments.<id>.`) and its inline keys go on top as the override. It is
 * not checked against the base: overriding the base is what it is for.
 *
 * Then validated with the server's own rules; problems are conflicts (fatal in
 * `up:check`), because the server would silently ignore those keys.
 */
export function composeDeployments(env, opts = {}) {
    const conflicts = [], warnings = [], defaults = {}, presetEnv = {}, unresolvableVars = [], layers = [];
    const defs = env?.deployments;
    if (isPlainObject(defs)) {
        for (const [id, def] of Object.entries(defs)) {
            if (!isPlainObject(def) || def[LAYERS_KEY] === undefined) continue;
            const { [LAYERS_KEY]: selectors, ...inline } = def;
            const expanded = expandSelectors(asList(selectors), opts);
            const result = composeLayers(expanded.layers);
            for (const layer of expanded.layers) layers.push({ ...layer, deployment: id });
            const prefix = (c) => (c.path ? { ...c, path: `deployments.${id}.${c.path}` } : c);
            conflicts.push(...result.conflicts.map(prefix));
            warnings.push(...result.warnings.map((w) => ({ ...w, message: `deployments.${id}: ${w.message}` })));
            Object.assign(defaults, expanded.defaults);
            for (const [k, v] of Object.entries(expanded.env)) {
                if (k in presetEnv && presetEnv[k] !== v) {
                    warnings.push({ kind: "deployment-process-env", message:
                        `deployments.${id} needs process env ${k}=${v}, another deployment ${presetEnv[k]} — `
                        + "process env is shared by every deployment; set it once." });
                }
                presetEnv[k] = v;
            }
            unresolvableVars.push(...expanded.unresolvableVars);
            hoistBootServerConfig(env, id, result.env, conflicts, warnings);
            // Fragments are whole-ENV shaped; a deployment only takes the parts
            // it may carry, the validator below reports the rest.
            defs[id] = mergeDeep(result.env, inline);
        }
    }
    for (const message of listDeploymentProblems(env)) conflicts.push({ kind: "deployment", message });
    return { conflicts, warnings, defaults, presetEnv, unresolvableVars, layers };
}

/** Boot-only `core.server` keys that change what the process exposes. */
const EXPOSURE_BOOT_KEYS = ["staticRoots", "media", "security", "logging"];

/**
 * Fragments a deployment pulls in may carry boot-only server config — a data
 * fragment declaring the `staticRoots` / `media` its slides are served from.
 * That config is process-wide and cannot vary per deployment, but it is still
 * needed by it, so it moves to the base: arrays are unioned, an equal value is
 * fine, a disagreement is a conflict. Only `$layers` content is hoisted; an
 * inline `core.server.<key>` stays an error, because writing it there states a
 * per-deployment intent the server cannot honour.
 */
function hoistBootServerConfig(env, id, composed, conflicts, warnings = []) {
    const server = composed?.core?.server;
    if (!isPlainObject(server)) return;
    for (const key of Object.keys(server)) {
        if (key === "secure" || key === "auth") continue;   // per-deployment, read per request
        const value = server[key];
        delete server[key];
        env.core ??= {};
        env.core.server ??= {};
        const current = env.core.server[key];
        // What one deployment needs served or allowed, every deployment now
        // serves or allows. Say so: it is a widening, not a per-deployment grant.
        if (EXPOSURE_BOOT_KEYS.includes(key) && !deepEqual(current, value)) {
            warnings.push({ kind: "deployment-widened", message:
                `deployments.${id} layers set core.server.${key}; boot config is process-wide, so it now `
                + "applies to every deployment of this env." });
        }
        if (current === undefined) {
            env.core.server[key] = clone(value);
        } else if (Array.isArray(current) && Array.isArray(value)) {
            for (const item of value) {
                if (!current.some((c) => deepEqual(c, item))) current.push(clone(item));
            }
        } else if (isPlainObject(current) && isPlainObject(value)) {
            const merged = mergeDeep(current, value);
            if (!deepEqual(mergeDeep(value, current), merged)) {
                conflicts.push({ kind: "deployment", message:
                    `deployments.${id} layers need core.server.${key} ${brief(value)}, which disagrees with the `
                    + `process-wide ${brief(current)} — boot config is shared by every deployment.` });
            }
            env.core.server[key] = merged;
        } else if (!deepEqual(current, value)) {
            conflicts.push({ kind: "deployment", message:
                `deployments.${id} layers need core.server.${key} ${brief(value)}, but it is ${brief(current)} `
                + "process-wide — boot config is shared by every deployment." });
        }
    }
    if (!Object.keys(server).length) delete composed.core.server;
}

/** Selector list → composed ENV, in one call. */
export function composeEnv(selectors, opts = {}) {
    const { layers, defaults, env: presetEnv, unresolvableVars, replaced } = expandSelectors(selectors, opts);
    // Named deployments stated on the command line / by the picker: the same
    // `deployments.<id>.$layers` shape a fragment would write, so there is one
    // expansion path (`composeDeployments`) and nothing new to merge.
    const named = Object.entries(opts.deployments ?? {});
    if (named.length || opts.defaultDeployment) {
        const data = {};
        if (named.length) {
            data.deployments = Object.fromEntries(named.map(([id, sels]) => [id, { [LAYERS_KEY]: asList(sels) }]));
        }
        if (opts.defaultDeployment) data.defaultDeployment = opts.defaultDeployment;
        layers.push({ id: "--deployment", kind: "override", file: null, role: "override", dimension: null, meta: {}, data });
    }
    const extra = [];
    for (const [p, value] of Object.entries(opts.set ?? {})) extra.push({ path: p, value });
    if (extra.length) {
        const data = {};
        for (const { path: p, value } of extra) {
            const parts = p.split(".");
            let node = data;
            for (const key of parts.slice(0, -1)) node = node[key] ??= {};
            node[parts[parts.length - 1]] = value;
        }
        layers.push({ id: "--set", kind: "override", file: null, role: "override", dimension: null, meta: {}, data });
    }
    const result = composeLayers(layers);
    const deployments = composeDeployments(result.env, opts);
    return {
        ...result,
        conflicts: [...result.conflicts, ...deployments.conflicts],
        warnings: [...result.warnings, ...deployments.warnings],
        // The base composition wins a process-env default both sides declare.
        defaults: { ...deployments.defaults, ...defaults },
        presetEnv: { ...deployments.presetEnv, ...presetEnv },
        unresolvableVars: [...unresolvableVars, ...deployments.unresolvableVars],
        replaced,
        // Layers pulled in by `deployments.<id>.$layers`, tagged with the id.
        deploymentLayers: deployments.layers,
    };
}

/**
 * Back-compat entry point for the test harness: load one ENV file, following
 * its `$base` chain (string **or** array), with no conflict enforcement.
 * Missing top-level file → `{}`, as before.
 */
export function loadEnvFile(repoRelativePath, seen) {
    if (seen instanceof Set && seen.size) {
        // Legacy callers passed a `seen` set to guard recursion; expansion owns
        // that now, but honour an already-visited path the same way.
        const abs = path.isAbsolute(repoRelativePath) ? repoRelativePath : fromRoot(repoRelativePath);
        if (seen.has(abs)) throw new Error(`[env-compose] circular $base chain at ${repoRelativePath}`);
    }
    const { layers } = expandSelectors([repoRelativePath], { allowMissingFile: true });
    let env = {};
    for (const layer of layers) env = mergeDeep(env, layer.data);
    composeDeployments(env);
    return env;
}

/* ---------------------------------------------------------------- scanning */

// Same grammar as the server's substitution (`core.js`), global rather than
// sticky: `<% NAME %>`, `<% NAME:-default %>`, `<% NAME-default %>`.
const PLACEHOLDER_RE = /<%\s*([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*(:?-)\s*((?:(?!%>).)*?))?\s*%>/g;

const walkStrings = (node, prefix, visit) => {
    if (typeof node === "string") return visit(node, prefix);
    if (Array.isArray(node)) return node.forEach((v, i) => walkStrings(v, `${prefix}[${i}]`, visit));
    if (isPlainObject(node)) {
        for (const [k, v] of Object.entries(node)) walkStrings(v, prefix ? `${prefix}.${k}` : k, visit);
    }
};

/**
 * Every `<% VAR %>` a composition needs.
 * @returns {Map<string, {name: string, hasDefault: boolean, paths: string[]}>}
 */
export function collectPlaceholders(env) {
    const found = new Map();
    walkStrings(env, "", (str, p) => {
        for (const m of str.matchAll(PLACEHOLDER_RE)) {
            const name = m[1];
            const entry = found.get(name) ?? { name, hasDefault: false, paths: [] };
            if (m[2]) {
                entry.hasDefault = true;
                entry.inlineDefault ??= m[3] ?? "";
                // `:-` also replaces an EMPTY value, `-` only an unset one.
                entry.inlineOp ??= m[2];
            }
            entry.paths.push(p);
            found.set(name, entry);
        }
    });
    return found;
}

const present = (v) => v !== undefined && v !== "";

/**
 * Which process-environment variables a composition reads, and where each one
 * gets its value — the answer to "what do I have to set?" for someone who
 * picked fragments without reading them.
 *
 * `status` is about who decided the value:
 *  - `set`     — the user did (shell or a secrets file). The value is never
 *                returned: it may be a credential.
 *  - `default` — nobody did; a tracked default applies (`source` says which:
 *                a preset `env` block, a fragment `$meta.defaults`, or the
 *                inline `<% X:-… %>`). Worth showing, because a default the
 *                user never saw is how a deployment points at the wrong port.
 *  - `unset`   — nothing supplies it; the server substitutes an empty string.
 *
 * Variables a layer `requires` are included even when no placeholder names
 * them (the server reads some straight from its environment).
 *
 * @param {object} result  what `composeEnv` returned
 * @param {{user?: object, presetEnv?: object, defaults?: object}} sources
 * @returns {{name: string, status: "set"|"default"|"unset", source?: string, value?: string,
 *            required: boolean, layers: string[], paths: string[], description: string}[]}
 */
export function describeVariables(result, sources = {}) {
    const user = sources.user ?? {};
    const presetEnv = sources.presetEnv ?? result.presetEnv ?? {};
    const defaults = sources.defaults ?? result.defaults ?? {};
    const all = [...(result.layers ?? []), ...(result.deploymentLayers ?? [])];

    const vars = new Map();
    const entry = (name) => {
        if (!vars.has(name)) vars.set(name, { name, required: false, layers: new Set(), paths: [], description: "" });
        return vars.get(name);
    };
    for (const p of collectPlaceholders(result.env).values()) {
        const v = entry(p.name);
        v.paths = p.paths;
        if (p.hasDefault) { v.inlineDefault = p.inlineDefault; v.inlineOp = p.inlineOp; }
    }
    for (const layer of all) {
        const label = layer.deployment ? `${layer.id}@${layer.deployment}` : layer.id;
        for (const name of collectPlaceholders(layer.data).keys()) {
            if (vars.has(name)) vars.get(name).layers.add(label);
        }
        for (const name of asList(layer.meta?.requires)) {
            const v = entry(name);
            v.required = true;
            v.layers.add(label);
        }
    }
    for (const layer of all) {
        for (const [name, text] of Object.entries(isPlainObject(layer.meta?.env) ? layer.meta.env : {})) {
            if (vars.has(name) && !vars.get(name).description && typeof text === "string") {
                vars.get(name).description = text;
            }
        }
    }

    return [...vars.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ inlineDefault, inlineOp, ...v }) => {
        const out = { ...v, layers: [...v.layers] };
        if (present(user[v.name])) return { ...out, status: "set" };
        // `VAR=` is an assignment: `layerEnv` (dotenv.js) only fills what is
        // undefined, so neither a preset `env` value nor `$meta.defaults` is
        // injected over it. Only an inline `:-` default still applies
        // (core.js `parseEnvConfig`). Reporting a default here would describe
        // a deployment that is not the one that boots.
        if (Object.hasOwn(user, v.name) && user[v.name] === "") {
            if (inlineDefault !== undefined && inlineOp === ":-") {
                return { ...out, status: "default", source: "inline", value: inlineDefault };
            }
            return { ...out, status: "unset", source: "empty assignment" };
        }
        if (present(presetEnv[v.name])) {
            return { ...out, status: "default", source: "preset env", value: String(presetEnv[v.name]) };
        }
        if (present(defaults[v.name])) {
            return { ...out, status: "default", source: "$meta.defaults", value: String(defaults[v.name]) };
        }
        if (inlineDefault !== undefined) return { ...out, status: "default", source: "inline", value: inlineDefault };
        return { ...out, status: "unset" };
    });
}

/** Setup notes (`$meta.hint`) of every layer in a composition, in layer order. */
export function collectHints(result) {
    const seen = new Set();
    const out = [];
    for (const layer of [...(result.layers ?? []), ...(result.deploymentLayers ?? [])]) {
        const hint = layer.meta?.hint;
        if (typeof hint !== "string" || !hint.trim() || seen.has(layer.id)) continue;
        seen.add(layer.id);
        out.push({ layer: layer.id, hint: hint.trim() });
    }
    return out;
}

/** One aligned text row per variable; callers add colour by `status`. */
export function formatVariables(variables) {
    if (!variables.length) return [];
    const w = Math.max(...variables.map((v) => v.name.length));
    return variables.map((v) => {
        const state = v.status === "set" ? "set"
            : v.status === "default" ? `not set — default ${JSON.stringify(v.value)} (${v.source})`
            : v.source === "empty assignment"
                ? `set EMPTY — blocks every default${v.required ? " — required" : ""}`
                : `UNSET, no default${v.required ? " — required" : ""}`;
        const where = v.layers.length ? `  [${v.layers.join(", ")}]` : "";
        return { status: v.status, text: `${v.name.padEnd(w)}  ${state}${where}${v.description ? `  ${v.description}` : ""}` };
    });
}

/**
 * A `<% VAR %>` written into a value that becomes a PROCESS ENVIRONMENT
 * variable — a `$meta.defaults` entry or a preset `env` entry — can never
 * resolve, and the literal text reaches the browser.
 *
 * Two facts make it unresolvable, and neither is visible from the fragment:
 *
 *  - those values are injected verbatim (`env-cli.mjs` `buildChildEnv` →
 *    `dotenv.js` `layerEnv`); the composer deliberately never substitutes;
 *  - the server's substitution is a single pass over the ENV *body*
 *    (`server/templates/javascript/core.js` `parseEnvConfig`), so a token
 *    inside a value it just substituted is not re-scanned.
 *
 * It also escaped every other check here: `splitBody` strips `$meta` before the
 * body is walked, so `collectPlaceholders` never saw these strings. Hence a
 * dedicated scan — the failure mode is a viewer that renders a broken URL with
 * `<% … %>` still in it, which is expensive to trace back to an ENV fragment.
 *
 * The fix is always one of: move the token into the ENV body (the one place
 * substitution runs), or write a value that needs no interpolation — a relative
 * URL rather than one that has to know the port.
 */
export function scanProcessEnvValues(obj, source, sink) {
    if (!isPlainObject(obj)) return sink;
    for (const [key, value] of Object.entries(obj)) {
        if (typeof value !== "string") continue;
        const tokens = [...value.matchAll(PLACEHOLDER_RE)].map(m => m[0]);
        if (tokens.length) sink.push({ source, variable: key, value, tokens });
    }
    return sink;
}

const SECRET_PATTERNS = [
    ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,}/],
    ["openai-style-key", /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/],
    ["github-token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
    ["google-api-key", /\bAIza[0-9A-Za-z_-]{30,}/],
    ["google-client-secret", /\bGOCSPX-[A-Za-z0-9_-]{10,}/],
    ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
    ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
    ["bearer-literal", /\bBearer\s+[A-Za-z0-9_.-]{24,}/],
];

/**
 * Literal credentials in an ENV tree. `env/parts/**` is tracked, so this is the
 * gate that keeps a copy-pasted key from becoming a committed one; `<% VAR %>`
 * placeholders never match.
 * @returns {{path: string, kind: string}[]}
 */
export function scanForLiteralSecrets(env) {
    const hits = [];
    walkStrings(env, "", (str, p) => {
        for (const [kind, re] of SECRET_PATTERNS) {
            if (re.test(str)) hits.push({ path: p, kind });
        }
    });
    return hits;
}

/**
 * Hosts a tracked fragment is allowed to name outright. Everything else has to
 * arrive as `<% VAR %>` and live in `env/.env`.
 *
 * The pile of whole-ENV files this composer replaced leaked no API keys at all —
 * what it leaked was *topology*: a Tailscale-range IP, three internal
 * `*.dyn.cloud.e-infra.cz` services, an institutional login endpoint, and a
 * handful of Healthcare API store paths. `SECRET_PATTERNS` cannot see any of
 * that, which is why this is a separate check rather than another regex there.
 *
 * Public endpoints stay listed by name rather than by "looks routable": a
 * default that is fine to ship is a decision somebody made, and it should read
 * as one.
 */
const PUBLIC_HOSTS = new Set([
    "localhost", "127.0.0.1", "0.0.0.0", "::1", "__ORIGIN__",
    "llm.ai.e-infra.cz",                            // CERIT OpenAI-compatible endpoint, public
    "proxy.imaging.datacommons.cancer.gov",         // NCI Imaging Data Commons, public, no credentials
    "api.github.com", "github.com",
    "accounts.google.com", "www.googleapis.com", "oauth2.googleapis.com",
    "downloads.openmicroscopy.org",
    "schemas.microsoft.com",
]);

/** RFC1918 / CGNAT / link-local / loopback, plus IPv4-mapped IPv6 forms. */
const PRIVATE_IP_RE = /^(?:::ffff:)?(?:10\.|127\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

const URL_RE = /\b(?:https?|wss?):\/\/([^/\s"'`)\\]+)/gi;

/**
 * Non-public hostnames written literally into an ENV tree.
 *
 * Applied by `--check` to tracked fragments only, for the same reason
 * `scanForLiteralSecrets` is: an operator's own `env/env.mine.json` may name
 * whatever it likes — it is never published.
 *
 * @returns {{path: string, host: string, kind: "private-ip"|"unlisted-host"}[]}
 */
export function scanForPrivateHosts(env) {
    const hits = [];
    walkStrings(env, "", (str, p) => {
        for (const m of str.matchAll(URL_RE)) {
            // Strip credentials, port and any `<% %>` remnants around the host.
            const authority = m[1].split("@").pop();
            const host = authority.replace(/^\[|\]$/g, "").split(":")[0].toLowerCase();
            if (!host || host.includes("<%")) continue;   // templated: resolved at read time
            if (PUBLIC_HOSTS.has(host)) continue;
            if (PRIVATE_IP_RE.test(host)) hits.push({ path: p, host, kind: "private-ip" });
            else hits.push({ path: p, host, kind: "unlisted-host" });
        }
    });
    return hits;
}

/* --------------------------------------------------------------- reporting */

const brief = (v) => {
    if (v === "{…}") return v;
    const s = JSON.stringify(v);
    return s !== undefined && s.length > 60 ? `${s.slice(0, 57)}…` : String(s);
};

export function formatConflicts(conflicts) {
    return conflicts.map((c) => {
        if (c.kind === "dimension") {
            return `CONFLICT  dimension "${c.dimension}"\n  ${
                c.parties.map((p) => p.layer).join(", ")} — pick one, or pass --force`;
        }
        if (c.kind === "proxy-absolute-base") {
            const w = Math.max(...c.parties.map((p) => p.layer.length));
            const rows = c.parties.map((p) => `  ${p.layer.padEnd(w)}  ${brief(p.value)}`).join("\n");
            return `CONFLICT  ${c.path}  (${c.kind})\n${rows}\n`
                + "  in proxy mode baseURL is the path AFTER /proxy/<alias>/ — the upstream origin belongs"
                + "\n  to core.server.secure.proxies.<alias>.baseUrl. Clear it (\"baseURL\": null in the"
                + "\n  preset override) or make it relative.";
        }
        if (c.kind === "deployment") {
            return `CONFLICT  deployments  ${c.message}`;
        }
        if (c.kind === "declared") {
            return `CONFLICT  declared incompatible\n  ${c.parties.map((p) => p.layer).join(" ↔ ")}`;
        }
        const width = Math.max(...c.parties.map((p) => p.layer.length));
        return `CONFLICT  ${c.path}  (${c.kind})\n${
            c.parties.map((p) => `  ${p.layer.padEnd(width)}  ${brief(p.value)}`).join("\n")}`;
    }).join("\n");
}

export function formatProvenance(provenance) {
    const paths = Object.keys(provenance);
    if (!paths.length) return "";
    const width = Math.min(60, Math.max(...paths.map((p) => p.length)));
    return paths.map((p) => `${p.padEnd(width)}  ${provenance[p]}`).join("\n");
}
