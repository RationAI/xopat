"use strict";

/**
 * Loads `src/classes/transport-core.ts` — the isomorphic half of the transport
 * family (close codes, hello handshake, channel semantics, reconnect policy) —
 * into the Node server.
 *
 * Same arrangement as `server/node/roles.js` and for the same reason: the browser
 * bundles that source, so the server must run the SAME source or the two sides of
 * one wire protocol drift. Source-first in a source tree (an edited file is never
 * shadowed by a stale artifact); the prebuilt `src/dist/transport-core.cjs`
 * emitted by `grunt serverBuild` is the only route in a packaged build, which
 * carries no compiler.
 *
 * Unlike the role resolver there is nothing to fail closed on at call time: a
 * server that cannot load this cannot speak the protocol at all, so the failure
 * is thrown at first use, naming the cause.
 */

const fs = require("fs");
const path = require("path");
const Module = require("module");
const constants = require("../constants");

const CORE_SRC = path.join(__dirname, "..", "..", "..", "src", "classes", "transport-core.ts");
const CORE_ARTIFACT = path.join(__dirname, "..", "..", "..", "src", "dist", "transport-core.cjs");

let _core;

function valid(exports) {
    return exports && typeof exports.createSocketChannel === "function"
        && typeof exports.closeCodeForStatus === "function" ? exports : null;
}

function transformSource() {
    const esbuild = require("esbuild");
    const source = fs.readFileSync(CORE_SRC, "utf8");
    const { code } = esbuild.transformSync(source, { loader: "ts", format: "cjs", target: "node22" });
    const mod = new Module(CORE_SRC, null);
    mod.filename = CORE_SRC;
    mod.paths = Module._nodeModulePaths(path.dirname(CORE_SRC));
    mod._compile(code, CORE_SRC);
    return valid(mod.exports);
}

/** @returns the exports of `src/classes/transport-core.ts` */
function transportCore() {
    if (_core) return _core;
    const errors = [];
    if (!constants.PACKAGED) {
        try { _core = transformSource(); } catch (e) { errors.push(`source: ${e?.message || e}`); }
    }
    if (!_core) {
        try { _core = valid(require(CORE_ARTIFACT)); } catch (e) { errors.push(`artifact: ${e?.message || e}`); }
    }
    if (!_core) {
        throw new Error("transport core unavailable — "
            + (constants.PACKAGED
                ? "src/dist/transport-core.cjs is missing from this build (rebuild with npm run build and repackage)"
                : errors.join("; ")));
    }
    return _core;
}

module.exports = { transportCore };
