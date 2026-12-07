#!/usr/bin/env node
/**
 * `npm run up` — compose a deployment ENV from layers and spin the server up.
 *
 * A deployment is an ordered selector list: preset names, fragment ids from
 * `env/parts/**`, and/or whole ENV files. The composition is written to
 * `env/.compose/<label>.json` (inspectable, gitignored, **placeholders left
 * literal**) and handed to the server through `XOPAT_ENV`, which is the only
 * selector the server itself understands.
 *
 * Secrets are not composed — they are supplied to the child process, where the
 * server's own `<% VAR %>` substitution resolves them. See `./dotenv.js` for
 * why that split is deliberate.
 *
 *   npm run up                              interactive picker
 *   npm run up -- dicom-idc                 a preset
 *   npm run up -- data/dicomweb-idc auth/saml chat/anthropic
 *   npm run up -- env/env.mine.json logging/chat-transcript
 *   npm run up:check -- --all               lint the whole library
 */
import { existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
    repoRoot, fromRoot, composeEnv, loadPresets, listFragments,
    collectPlaceholders, scanForLiteralSecrets, scanForPrivateHosts, formatConflicts, formatProvenance,
    describeVariables, collectHints, formatVariables,
} from "./env-compose.mjs";

const require = createRequire(import.meta.url);
const { readDotEnv, layerEnv, findSuspectValues } = require("./dotenv.js");
// The server's own rule for a deployment id — one definition, not a copy.
const { isDeploymentId } = require("../../templates/javascript/deployments.js");

const EXIT = { OK: 0, USAGE: 1, CONFLICT: 2, MISSING_VAR: 3, SECRET: 4, PRIVATE_HOST: 5 };
const COMPOSE_DIR = "env/.compose";
const DEFAULT_ENV_FILE = "env/.env";

/* ------------------------------------------------------------------ colour */

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
    dim: (s) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
    bold: (s) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
    red: (s) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
    yellow: (s) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
    green: (s) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
    cyan: (s) => (tty ? `\x1b[36m${s}\x1b[0m` : s),
};

/* -------------------------------------------------------------------- args */

const HELP = `
${c.bold("npm run up")} — compose a deployment ENV from layers and run it

  npm run up                          pick a configuration interactively
  npm run up -- <selector...>         compose and run
  npm run up:dev -- <selector...>     same, with the asset watcher (npm run dev)
  npm run up:check -- <selector...>   lint only: conflicts, missing vars, secrets
  npm run up:compose -- <selector...> write the composed ENV, do not run

${c.bold("selectors")} resolve in order: preset name → env/parts/<id>.json → any file path
  a fragment named directly replaces the preset's fragment of the same dimension:
  ${c.dim("npm run up -- default data/tiff-webtiff")}

${c.bold("flags")}
  --deployment <id>=<selector,...>
                         add a named deployment built from those layers (repeatable);
                         a session picks it with ?deployment=<id>
  --default-deployment <id>
                         which named deployment a session that names none gets
  --list                 show every preset and fragment, then exit
  --all                  (with --check) lint every preset in the catalogue
  --print                write the composition and echo it; do not run
  --out <file>           write the composition here instead of ${COMPOSE_DIR}/
  --emit json|compact|compose
                         output shape for --print/--out; "compose" is one line
                         with $ escaped, for pasting into docker-compose.yml
  --check                lint only (implies --print-less); exit 2/3/4 on findings
  --force                downgrade conflicts to warnings (last layer wins)
  --set <path>=<value>   ad-hoc override, e.g. --set core.client.localhost.production=true
  --port <n>             XOPAT_NODE_PORT for the spawned server
  --label <name>         basename under ${COMPOSE_DIR}/ (default: from selectors)
  --env-file <path>      secrets file (repeatable; default ${DEFAULT_ENV_FILE})
  --no-env-file          do not read any secrets file
  --provenance           print which layer won every leaf
  --json                 machine-readable report on stdout
  -h, --help             this text

${c.bold("exit codes")}  0 ok · 2 conflicts · 3 missing required variable · 4 literal secret
`;

function parseArgs(argv) {
    const opts = {
        selectors: [], set: {}, envFiles: [], noEnvFile: false, emit: "json",
        run: true, dev: false, print: false, check: false, force: false,
        list: false, all: false, json: false, provenance: false, out: null,
        port: null, label: null, deployments: {}, defaultDeployment: null,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            const v = argv[++i];
            if (v === undefined) fail(`${a} needs a value`, EXIT.USAGE);
            return v;
        };
        switch (true) {
            case a === "-h" || a === "--help": console.log(HELP); process.exit(EXIT.OK); break;
            case a === "--list": opts.list = true; break;
            case a === "--all": opts.all = true; break;
            case a === "--dev": opts.dev = true; break;
            case a === "--print": opts.print = true; opts.run = false; break;
            case a === "--check": opts.check = true; opts.run = false; break;
            case a === "--force": opts.force = true; break;
            case a === "--json": opts.json = true; break;
            case a === "--provenance": opts.provenance = true; break;
            case a === "--no-env-file": opts.noEnvFile = true; break;
            case a === "--out": opts.out = next(); opts.run = false; break;
            case a === "--emit": opts.emit = next(); break;
            case a === "--port": opts.port = next(); break;
            case a === "--label": opts.label = next(); break;
            case a === "--env-file": opts.envFiles.push(next()); break;
            case a.startsWith("--emit="): opts.emit = a.slice(7); break;
            case a === "--deployment": applyDeployment(opts, next()); break;
            case a.startsWith("--deployment="): applyDeployment(opts, a.slice(13)); break;
            case a === "--default-deployment": opts.defaultDeployment = next(); break;
            case a.startsWith("--default-deployment="): opts.defaultDeployment = a.slice(21); break;
            case a === "--set": applySet(opts, next()); break;
            case a.startsWith("--set="): applySet(opts, a.slice(6)); break;
            case a.startsWith("-"): fail(`unknown flag ${a}\n${HELP}`, EXIT.USAGE); break;
            default: opts.selectors.push(a);
        }
    }
    if (!["json", "compact", "compose"].includes(opts.emit)) fail(`--emit must be json|compact|compose`, EXIT.USAGE);
    return opts;
}

function applySet(opts, assignment) {
    const eq = assignment.indexOf("=");
    if (eq < 1) fail(`--set expects <path>=<value>, got "${assignment}"`, EXIT.USAGE);
    const key = assignment.slice(0, eq).trim();
    const raw = assignment.slice(eq + 1);
    // JSON first so `true`, `42`, `null`, `[…]` land as themselves; a bare word
    // is not valid JSON and stays a string.
    let value;
    try { value = JSON.parse(raw); } catch { value = raw; }
    opts.set[key] = value;
}

function applyDeployment(opts, assignment) {
    const eq = assignment.indexOf("=");
    const id = (eq < 0 ? assignment : assignment.slice(0, eq)).trim();
    const selectors = eq < 0 ? [] : assignment.slice(eq + 1).split(",").map((s) => s.trim()).filter(Boolean);
    if (!isDeploymentId(id)) {
        fail(`--deployment: "${id}" is not a usable deployment id (lowercase letters, digits, - and _; not "base")`, EXIT.USAGE);
    }
    if (!selectors.length) fail(`--deployment expects <id>=<selector,...>, got "${assignment}"`, EXIT.USAGE);
    opts.deployments[id] = [...(opts.deployments[id] ?? []), ...selectors];
}

function fail(message, code) {
    console.error(c.red(`error: ${message}`));
    process.exit(code ?? EXIT.USAGE);
}

/* ------------------------------------------------------------------ output */

function serialize(env, emit) {
    if (emit === "compact") return JSON.stringify(env);
    // docker-compose interpolates `$…` in its YAML before the container ever
    // sees the value, and slide-protocol templates are full of `${data}`.
    if (emit === "compose") return JSON.stringify(env).replace(/\$/g, "$$$$");
    return JSON.stringify(env, null, 2);
}

function labelFor(selectors, explicit, deployments = {}) {
    if (explicit) return explicit.replace(/[^A-Za-z0-9._-]+/g, "-");
    const parts = [...selectors.map((s) => path.basename(s, ".json")), ...Object.keys(deployments)];
    if (!parts.length) return "current";
    return parts.join("+").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
}

function printList() {
    const presets = loadPresets();
    const names = Object.keys(presets);
    if (names.length) {
        console.log(c.bold("\npresets") + c.dim("  (env/presets.json)"));
        const w = Math.max(...names.map((n) => n.length));
        for (const name of names) {
            console.log(`  ${c.cyan(name.padEnd(w))}  ${presets[name].description ?? ""}`);
        }
    }
    const fragments = listFragments();
    if (fragments.length) {
        console.log(c.bold("\nfragments") + c.dim("  (env/parts/)"));
        const w = Math.max(...fragments.map((f) => f.id.length));
        // Grouped by dimension, because the dimension IS the question being
        // answered: one `data`, one `auth`, one `chat`, then anything else.
        const groups = new Map();
        for (const f of fragments) {
            const d = f.meta.dimension ?? "";
            if (!groups.has(d)) groups.set(d, []);
            groups.get(d).push(f);
        }
        const ordered = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
        for (const d of ordered) {
            console.log(c.dim(`  ── ${d ? `${d}  (pick one)` : "combine freely"}`));
            for (const f of groups.get(d)) {
                console.log(`  ${c.cyan(f.id.padEnd(w))}  ${f.meta.description ?? ""}`);
                const names = [...new Set([...(f.meta.requires ?? []), ...Object.keys(f.meta.env ?? {})])];
                if (names.length) console.log(c.dim(`  ${"".padEnd(w)}  env: ${names.join(", ")}`));
                if (f.meta.hint) console.log(c.dim(`  ${"".padEnd(w)}  ${f.meta.hint}`));
            }
        }
    }
    if (!names.length && !fragments.length) {
        console.log("no presets or fragments yet — see env/README.md");
    }
    console.log("");
}

/* ------------------------------------------------------------------- lints */

/**
 * Everything that can be wrong with a composition, in one pass.
 * Returns the highest exit code implied by the findings.
 */
function report(result, childEnv, { force, json, provenance, suspect = [], user = {}, envBlock = true }) {
    const { conflicts, warnings, env, layers } = result;
    const placeholders = collectPlaceholders(env);
    // Who decided each variable's value: the user, a tracked default, or nobody.
    const variables = describeVariables(result, { user });
    const hints = collectHints(result);
    // A placeholder written into a value that BECOMES a process env var can
    // never resolve — those are injected verbatim and the server substitutes
    // only the ENV body, once. Collected during expansion, because `$meta` is
    // stripped before the body is ever walked.
    const unresolvable = result.unresolvableVars ?? [];
    // `suspect` — values that parsed but cannot have been meant — is collected
    // by `buildChildEnv`, the only place that knows which file each secret came
    // from, and threaded in through the options.
    const missing = [...placeholders.values()].filter(
        (p) => !p.hasDefault && (childEnv[p.name] === undefined || childEnv[p.name] === ""));
    const required = new Set();
    // Layers of a named deployment (`--deployment`, `deployments.<id>.$layers`)
    // come back separately; their requirements are as binding as the main ones.
    for (const layer of [...layers, ...(result.deploymentLayers ?? [])]) {
        const label = layer.deployment ? `${layer.id}@${layer.deployment}` : layer.id;
        for (const name of layer.meta?.requires ?? []) {
            if (childEnv[name] === undefined || childEnv[name] === "") required.add(`${name} (${label})`);
        }
    }
    // Only tracked layers are a supply-chain concern; a developer's own
    // untracked ENV file holding a literal key is their business.
    const trackedSecrets = [];
    // Same tracked-only rule, second failure mode: the legacy whole-ENV pile
    // leaked no keys at all, it leaked topology — a Tailscale-range IP, internal
    // service hostnames, an institutional login endpoint. A regex over key
    // shapes cannot see any of that.
    const trackedHosts = [];
    for (const layer of layers) {
        if (!layer.file?.startsWith("env/parts/")) continue;
        for (const hit of scanForLiteralSecrets(layer.data)) trackedSecrets.push({ ...hit, layer: layer.id });
        for (const hit of scanForPrivateHosts(layer.data)) trackedHosts.push({ ...hit, layer: layer.id });
    }

    if (json) {
        console.log(JSON.stringify({
            layers: layers.map((l) => ({ id: l.id, kind: l.kind, role: l.role, dimension: l.dimension, file: l.file })),
            conflicts, warnings,
            placeholders: [...placeholders.values()],
            variables, hints, replaced: result.replaced ?? [],
            missingVariables: missing.map((m) => m.name),
            missingRequired: [...required],
            unresolvableVariables: unresolvable,
            unusableSecretValues: suspect,
            literalSecrets: trackedSecrets,
            privateHosts: trackedHosts,
            provenance: result.provenance,
        }, null, 2));
    } else {
        console.error(c.dim(`layers: ${layers.map((l) =>
            l.role === "base" ? `${l.id}${c.dim("(base)")}` : l.id).join(" → ")}`));
        if (conflicts.length) {
            console.error((force ? c.yellow : c.red)(formatConflicts(conflicts)));
            if (force) console.error(c.yellow("--force: continuing, the last layer wins"));
        }
        for (const r of result.replaced ?? []) {
            console.error(c.dim(`${r.by} replaces ${r.replaced} (from preset ${r.preset})`));
        }
        for (const w of warnings) console.error(c.yellow(`warning: ${w.message}`));
        if (envBlock) {
            // The whole list, not only what is missing: a default the user never
            // saw (a port, an endpoint) misleads as surely as an unset key.
            const rows = formatVariables(variables);
            if (rows.length) console.error(c.bold("environment used by this composition"));
            for (const row of rows) {
                const paint = row.status === "unset" ? c.yellow : row.status === "default" ? (s) => s : c.dim;
                console.error(paint(`  ${row.text}`));
            }
            for (const h of hints) console.error(c.cyan(`  ${h.layer}: ${h.hint}`));
        } else {
            for (const m of missing) {
                console.error(c.yellow(`warning: <% ${m.name} %> is unset and has no default (${m.paths[0]})`));
            }
        }
        for (const r of required) console.error(c.red(`missing required variable: ${r}`));
        for (const s of suspect) {
            console.error((force ? c.yellow : c.red)(
                `unusable value in ${s.file}: ${s.key}=${JSON.stringify(s.value)} — ${s.reason}.`));
            if (force) console.error(c.yellow("--force: continuing with it as written"));
        }
        for (const u of unresolvable) {
            console.error(c.red(
                `unresolvable placeholder: ${u.source} → ${u.variable} contains ${u.tokens.join(", ")}. ` +
                `That value is injected into the server's process environment verbatim and is never ` +
                `substituted, so the token reaches the browser as text. Put it in the ENV body instead ` +
                `(the one place substitution runs), or use a value that needs no interpolation.`));
        }
        for (const s of trackedSecrets) {
            console.error(c.red(`literal secret in a tracked fragment: ${s.layer} → ${s.path} (${s.kind})`));
        }
        for (const h of trackedHosts) {
            console.error(c.red(
                `non-public host in a tracked fragment: ${h.layer} → ${h.path} names ${h.host} (${h.kind}). ` +
                `Write it as <% VAR %> and put the value in env/.env, or add it to PUBLIC_HOSTS in env-compose.mjs ` +
                `if it is genuinely public.`));
        }
        if (provenance) console.log(formatProvenance(result.provenance));
    }

    if (trackedSecrets.length) return EXIT.SECRET;
    if (trackedHosts.length) return EXIT.PRIVATE_HOST;
    // Same class as a missing variable: the value will not be what the fragment
    // says it is. Ranked above conflicts because it is unconditionally broken,
    // not merely ambiguous.
    // A corrupt `.env` value belongs here too: the variable resolves, but not to
    // anything the deployment can use, which is the same failure with a longer
    // fuse — it surfaces wherever the value is finally consumed. `--force`
    // downgrades it, as it does a conflict: the judgement is a heuristic about
    // someone else's secrets file, and refusing to run with no way past would be
    // worse than the bug it prevents.
    if (unresolvable.length || required.size || (suspect.length && !force)) return EXIT.MISSING_VAR;
    if (conflicts.length && !force) return EXIT.CONFLICT;
    return EXIT.OK;
}

/* --------------------------------------------------------------------- run */

function buildChildEnv(result, opts) {
    const files = opts.noEnvFile ? [] : (opts.envFiles.length ? opts.envFiles : [DEFAULT_ENV_FILE]);
    const secrets = {};
    // Per file, so a finding can name the file it came from.
    const suspect = [];
    for (const file of files) {
        const parsed = readDotEnv(fromRoot(file));
        for (const hit of findSuspectValues(parsed)) suspect.push({ ...hit, file });
        Object.assign(secrets, parsed);
    }
    // Highest precedence first: a shell export must beat the secrets file,
    // which must beat a preset's env block, which must beat fragment defaults.
    // `user` is the part somebody actually chose — kept apart so the report can
    // tell a value the user set from a default they may never have seen.
    const user = layerEnv({ ...process.env }, secrets);
    return {
        user,
        env: layerEnv({ ...user }, result.presetEnv, result.defaults),
        files: files.filter((f) => existsSync(fromRoot(f))),
        suspect,
    };
}

function writeComposition(env, opts) {
    const target = opts.out ? fromRoot(opts.out)
        : fromRoot(COMPOSE_DIR, `${labelFor(opts.selectors, opts.label, opts.deployments)}.json`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${serialize(env, opts.emit)}\n`, "utf8");
    return target;
}

function spawnServer(envFilePath, childEnv, opts) {
    const args = opts.dev ? [fromRoot("server/utils/node/dev-mode.js")] : [fromRoot("index.js"), "--dev"];
    const env = { ...childEnv, XOPAT_ENV: envFilePath };
    if (opts.port) env.XOPAT_NODE_PORT = String(opts.port);
    const child = spawn(process.execPath, args, { cwd: repoRoot, stdio: "inherit", env });
    const stop = () => { if (!child.killed) child.kill(); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
}

/**
 * Generate the local fixtures a layer declares (`$meta.fixtures`).
 *
 * Only what the repository can produce by itself, offline, in pure Node — today
 * the synthetic DeepZoom slide and the synthetic z-stack. Deliberately not a general "make the deployment
 * work" hook: nothing external is probed, downloaded or started here.
 */
async function ensureFixtures(result) {
    const wanted = new Set();
    for (const layer of [...result.layers, ...(result.deploymentLayers ?? [])]) {
        for (const name of layer.meta?.fixtures ?? []) wanted.add(name);
    }
    if (wanted.has("synthetic")) {
        try {
            const { ensureSyntheticSlide } = await import(
                pathToFileURL(fromRoot("test/harness/slides/make-synthetic.mjs")).href);
            ensureSyntheticSlide();
        } catch (e) {
            console.error(c.yellow(`warning: could not generate the synthetic slide (${e.message}) — run \`npm run fixtures:synthetic\``));
        }
    }
    if (wanted.has("synthetic-zstack")) {
        try {
            const { ensureSyntheticZStack } = await import(
                pathToFileURL(fromRoot("test/harness/slides/make-synthetic-zstack.mjs")).href);
            ensureSyntheticZStack();
        } catch (e) {
            console.error(c.yellow(`warning: could not generate the synthetic z-stack (${e.message}) — run \`node test/harness/slides/make-synthetic-zstack.mjs\``));
        }
    }
}

const composeOptions = (opts) => ({
    set: opts.set, deployments: opts.deployments, defaultDeployment: opts.defaultDeployment,
});

/* -------------------------------------------------------------------- main */

async function main() {
    const opts = parseArgs(process.argv.slice(2));

    if (opts.list) { printList(); return EXIT.OK; }

    if (opts.check && opts.all) return checkAll(opts);

    if (!opts.selectors.length) {
        if (!process.stdin.isTTY) {
            fail("no selectors given (and stdin is not a terminal, so the picker cannot run)\n" +
                 "try: npm run up -- --list", EXIT.USAGE);
        }
        const { pickInteractively } = await import("./env-picker.mjs");
        // The picker previews each step with the same sources the final report
        // uses, so what it says about a variable is what will be true at start.
        const picked = await pickInteractively({ userEnv: (result) => buildChildEnv(result, opts).user });
        if (!picked) return EXIT.OK;
        opts.selectors = picked.selectors;
        opts.deployments = { ...opts.deployments, ...picked.deployments };
        opts.defaultDeployment = picked.defaultDeployment ?? opts.defaultDeployment;
        opts.run = picked.run && opts.run;
        if (picked.dev) opts.dev = true;
    }

    let result;
    try {
        result = composeEnv(opts.selectors, composeOptions(opts));
    } catch (e) {
        fail(e.message, EXIT.USAGE);
    }

    const { env: childEnv, user, files, suspect } = buildChildEnv(result, opts);
    const code = report(result, childEnv, { ...opts, suspect, user });
    if (code !== EXIT.OK) return code;

    const target = writeComposition(result.env, opts);
    if (opts.check) {
        console.error(c.green(`ok — ${opts.selectors.join(" ")} composes cleanly`));
        return EXIT.OK;
    }
    if (!opts.json) {
        console.error(c.dim(`composed → ${path.relative(repoRoot, target).split(path.sep).join("/")}`));
        if (files.length) console.error(c.dim(`secrets   ← ${files.join(", ")}`));
    }
    if (opts.print && !opts.json) console.log(serialize(result.env, opts.emit));
    if (!opts.run) return EXIT.OK;

    await ensureFixtures(result);
    spawnServer(target, childEnv, opts);
    return null; // the child owns the exit code
}

function checkAll(opts) {
    const presets = Object.keys(loadPresets());
    const fragments = listFragments().map((f) => f.id);
    let worst = EXIT.OK;
    for (const target of [...presets.map((p) => [p]), ...fragments.map((f) => [f])]) {
        console.error(c.bold(`\n· ${target.join(" ")}`));
        let result;
        try {
            result = composeEnv(target, {});
        } catch (e) {
            console.error(c.red(`error: ${e.message}`));
            worst = Math.max(worst, EXIT.USAGE);
            continue;
        }
        const { env: childEnv } = buildChildEnv(result, opts);
        // A lone fragment is not a deployment: it legitimately lacks variables a
        // preset would supply, so only structural findings count here.
        const code = report(result, childEnv, { ...opts, json: false, envBlock: false });
        if (presets.includes(target[0])) worst = Math.max(worst, code);
        else if (code === EXIT.SECRET || code === EXIT.PRIVATE_HOST) worst = Math.max(worst, code);
    }
    console.error(worst === EXIT.OK ? c.green("\nall clean") : c.red(`\nfindings — exit ${worst}`));
    return worst;
}

const code = await main();
if (code !== null) process.exit(code);
