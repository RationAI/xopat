/**
 * Change detection for the files a core build reads.
 *
 * Building the core (`getCore` + `loadPlugins`) is several hundred SYNCHRONOUS
 * filesystem calls. On a slow mount (a host folder bind-mounted into a container)
 * that is about a second of frozen event loop, so the result is cached and this
 * decides when the cache is out of date. The check itself uses `fs.promises`:
 * its latency is spent on the thread pool, never on the event loop.
 *
 * Deliberately not `fs.watch`: change events do not reliably cross container and
 * network mounts, which are exactly the filesystems this exists for.
 *
 * Covered: `src/config.json`, the ENV file, and per element its directory and
 * manifests. A directory's mtime moves when an entry is added or removed, which
 * covers the files the loaders only test for existence (`style.css`,
 * `index.workspace.js`). NOT covered: a new file matched solely by a glob
 * include below the element's top level — touch `include.json` for that.
 */
const fsp = require("node:fs/promises");
const path = require("node:path");

const ELEMENT_ROOTS = ["modules", "plugins"];
const ELEMENT_MANIFESTS = ["include.json", "package.json", "server.json"];

async function stampOf(file) {
    try {
        const { mtimeMs, size } = await fsp.stat(file);
        return `${file}|${mtimeMs}|${size}`;
    } catch {
        return `${file}|missing`;
    }
}

/**
 * @param {object} opts
 * @param {string} opts.absPath application root
 * @param {string|undefined} opts.envPath `XOPAT_ENV`. May be inline JSON, which is
 *        simply never a readable file: it cannot change while the process runs.
 * @param {() => void} opts.onChange called when the sources differ from the last
 *        check, and on the very first one
 * @param {number} [opts.minIntervalMs] floor between background checks
 */
function createCoreSourceWatch({ absPath, envPath, onChange, minIntervalMs = 1000 }) {
    let known;
    let running = null;
    let queued = null;
    let lastCheckedAt = -Infinity;

    async function signature() {
        const files = [
            path.join(absPath, "src", "config.json"),
            envPath || path.join(absPath, "env", "env.json"),
        ];
        // An `XOPAT_ENV` that is not a file falls back to nothing in getCore, so
        // env/env.json is relevant only when the variable is unset.
        await Promise.all(ELEMENT_ROOTS.map(async (rootName) => {
            const root = path.join(absPath, rootName);
            files.push(root);
            let names = [];
            try { names = await fsp.readdir(root); } catch { /* stamped as missing */ }
            for (const name of names) {
                const dir = path.join(root, name);
                files.push(dir, ...ELEMENT_MANIFESTS.map(f => path.join(dir, f)));
            }
        }));
        return (await Promise.all(files.map(stampOf))).sort().join("\n");
    }

    async function run() {
        const current = await signature();
        lastCheckedAt = performance.now();
        if (current === known) return;
        known = current;
        onChange();
    }

    function start() {
        running = run().finally(() => { running = null; });
        return running;
    }

    /**
     * Resolves once the sources have been compared as they are NOW. A check
     * already in flight may have read a file before the caller's edit, so it is
     * not enough: such callers share one follow-up run.
     */
    function check() {
        if (!running) return start();
        if (!queued) {
            const next = () => { queued = null; return start(); };
            queued = running.then(next, next);
        }
        return queued;
    }

    /** Background check: rate-limited, never awaited, never rejects. */
    function touch() {
        if (running || performance.now() - lastCheckedAt < minIntervalMs) return;
        start().catch(() => { /* the next check retries */ });
    }

    return { check, touch };
}

module.exports = { createCoreSourceWatch };
