/**
 * The detector behind `grunt net-audit`, kept free of grunt so it can be unit
 * tested on fixture strings (`test/suites/unit/net-audit.test.mjs`).
 *
 * Two rule sets, because the two sides have different brokers:
 *   client — everything goes through `HttpClient` / `SocketClient`;
 *   server — everything goes through the SSRF guard (`safeFetch`, `safeRequest`,
 *            `XOPAT_SERVER.http()`, `XOPAT_SERVER.socket()`).
 * See src/HTTP_CLIENT.md → "Vetting a library's networking" and src/TRANSPORT.md.
 */

/**
 * Blank out comments so prose does not trip the detector. Line-oriented and
 * deliberately simple, as in storage-audit: a false negative inside a comment
 * is harmless, a false positive is not. Line numbers are preserved.
 */
function stripComments(source) {
    const out = String(source).replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    return out.split(/\r?\n/).map((line) => {
        // The first `//` that is not part of `https://…` starts the comment.
        let idx = line.indexOf("//");
        while (idx > 0 && line[idx - 1] === ":") idx = line.indexOf("//", idx + 2);
        return idx < 0 ? line : line.slice(0, idx);
    }).join("\n");
}

// A name is "bare" when nothing that could make it a property or a longer
// identifier precedes it: `x.fetch(`, `safeFetch(` and `$fetch(` are not ours.
const BARE = "(?<![.\\w$])";

const RULES = {
    fetch: { api: "fetch()", re: new RegExp(`${BARE}fetch\\s*\\(`) },
    globalFetch: { api: "window.fetch", re: new RegExp(`${BARE}(?:window|globalThis|self)\\s*\\.\\s*fetch\\b`) },
    xhr: { api: "XMLHttpRequest", re: /\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?XMLHttpRequest\b/ },
    webSocket: { api: "new WebSocket", re: /\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?WebSocket\s*\(/ },
    // `new OpenSeadragon.EventSource()` is OSD's event emitter, not the platform's.
    eventSource: { api: "new EventSource", re: /\bnew\s+(?:(?:window|globalThis|self)\s*\.\s*)?EventSource\s*\(/ },
    sendBeacon: { api: "navigator.sendBeacon", re: /\bnavigator\s*\.\s*sendBeacon\b/ },
    axios: { api: "axios", re: new RegExp(`${BARE}axios\\s*[.(]`) },
};

const RULE_SETS = {
    client: ["fetch", "globalFetch", "xhr", "webSocket", "eventSource", "sendBeacon", "axios"],
    // Node has no XHR/sendBeacon; what matters is the two globals that reach
    // the network without the SSRF guard.
    server: ["fetch", "globalFetch", "webSocket"],
};

/** The file defines its own `fetch` — a local helper that merely shares the name. */
const OWN_FETCH = new RegExp(
    `${BARE}function\\s*\\*?\\s*fetch\\s*\\(|${BARE}(?:const|let|var)\\s+fetch\\s*=`);
/** A method DEFINITION named fetch (`async fetch(url) {`), as opposed to a call. */
const FETCH_METHOD_DEFINITION = /^\s*(?:(?:async|static|public|private|protected|override)\s+)*\*?\s*fetch\s*\([^)]*\)\s*(?::\s*[^={]+)?\{\s*$/;

/**
 * @param {string} source
 * @param {"client"|"server"} ruleSet
 * @returns {Array<{line: number, api: string, text: string}>}
 */
function scanSource(source, ruleSet = "client") {
    const names = RULE_SETS[ruleSet];
    if (!names) throw new Error(`net-audit: unknown rule set '${ruleSet}'`);
    const stripped = stripComments(source);
    const ownFetch = OWN_FETCH.test(stripped);
    const findings = [];
    stripped.split("\n").forEach((line, idx) => {
        for (const name of names) {
            if (name === "fetch" && (ownFetch || FETCH_METHOD_DEFINITION.test(line))) continue;
            const rule = RULES[name];
            if (rule.re.test(line)) {
                findings.push({ line: idx + 1, api: rule.api, text: line.trim() });
                break;
            }
        }
    });
    return findings;
}

/**
 * Which rule set judges a file, by its repository-relative path.
 * Element server code is `*.server.*` or anything under the element's own
 * `server/` directory (helpers its server entries import).
 */
function ruleSetFor(file) {
    const f = String(file).replace(/\\/g, "/");
    if (f.startsWith("server/")) return "server";
    if (/\.server\.[cm]?[jt]s$/.test(f)) return "server";
    if (/^(?:plugins|modules)\/[^/]+\/server\//.test(f)) return "server";
    return "client";
}

module.exports = { stripComments, scanSource, ruleSetFor, RULE_SETS };
