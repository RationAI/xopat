"use strict";

/**
 * JSONC reader for the server and its tooling: `config.json`, `env*.json`,
 * `include.json`, `package.json`.
 *
 * Accepts JSON plus `//` line comments, `/* *\/` block comments and trailing
 * commas, then hands the result to `JSON.parse`. Comments and trailing commas
 * are blanked to spaces, not removed, so the position in a `JSON.parse` error
 * still points at the right line and column of the source file.
 *
 * In-house so the server needs no runtime dependency for this. It does not keep
 * comments: code that has to write a file back with its comments preserved (the
 * `grunt env` docs generator) keeps using `comment-json`, which is a build-time
 * devDependency only.
 */

const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r";

/**
 * Remove comments and trailing commas from JSONC text, outside of strings.
 * @param {string} text
 * @returns {string} JSON text of the same length
 */
function stripJsonc(text) {
    const src = String(text);
    const len = src.length;
    const out = new Array(len);
    // Index of the last comma seen outside strings, until a token other than
    // whitespace or a comment follows it.
    let pendingComma = -1;
    // Last character outside strings, comments and whitespace. A comma right
    // after `[`, `{` or another comma is an elision, not a trailing comma: it
    // is left in place for `JSON.parse` to reject.
    let last = "";
    let i = 0;

    const blank = (from, to) => {
        for (let k = from; k < to; k++) {
            const c = src[k];
            out[k] = c === "\n" || c === "\r" ? c : " ";
        }
    };

    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];

        if (ch === '"') {
            pendingComma = -1;
            const start = i++;
            while (i < len && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
            i = Math.min(i + 1, len);
            for (let k = start; k < i; k++) out[k] = src[k];
            last = '"';
            continue;
        }
        if (ch === "/" && next === "/") {
            const start = i;
            while (i < len && src[i] !== "\n" && src[i] !== "\r") i++;
            blank(start, i);
            continue;
        }
        if (ch === "/" && next === "*") {
            const end = src.indexOf("*/", i + 2);
            const stop = end < 0 ? len : end + 2;
            blank(i, stop);
            i = stop;
            continue;
        }

        if (ch === "}" || ch === "]") {
            if (pendingComma >= 0) out[pendingComma] = " ";
            pendingComma = -1;
        } else if (ch === ",") {
            pendingComma = last === "[" || last === "{" || last === "," ? -1 : i;
        } else if (!isSpace(ch)) {
            pendingComma = -1;
        }
        if (!isSpace(ch)) last = ch;
        out[i] = ch;
        i++;
    }
    return out.join("");
}

/**
 * Parse JSONC text. Throws `SyntaxError` like `JSON.parse`.
 * @param {string} text
 * @param {(this: any, key: string, value: any) => any} [reviver]
 * @returns {any}
 */
function parse(text, reviver) {
    return JSON.parse(stripJsonc(text), reviver || undefined);
}

module.exports = { parse, stripJsonc };
