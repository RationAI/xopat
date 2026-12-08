/**
 * net-audit — native-networking guard.
 *
 * In the browser every upstream call goes through `HttpClient` / `SocketClient`
 * (auth contexts, proxy aliases, CSRF, session recovery, secureMode policy). On
 * the server it goes through the SSRF guard (`XOPAT_SERVER.safeFetch` /
 * `safeRequest` / `http()` / `socket()`). A native `fetch`, `XMLHttpRequest` or
 * `new WebSocket` bypasses all of that silently — the request still works on the
 * developer's machine, and ships without auth or without the guard.
 *
 * The few files that legitimately touch the platform APIs — the brokers
 * themselves, same-origin static asset loads, the identity-provider client that
 * ISSUES the credential — are allowlisted below WITH a justification, printed on
 * failure so a reviewer can judge a new entry. Before adding one, apply the
 * checklist in src/HTTP_CLIENT.md → "Vetting a library's networking".
 *
 * Fatal: there is no backlog, so any hit is a regression.
 *
 * Usage:  grunt net-audit        npm run net-audit
 */

const fs = require("fs");
const { scanSource, ruleSetFor } = require("./net-audit-detector");

module.exports = function (grunt) {
    return function () {
        const patterns = [
            "src/**/*.js", "src/**/*.ts", "src/**/*.mjs",
            "ui/**/*.mjs", "ui/**/*.js",
            "plugins/**/*.js", "plugins/**/*.mjs", "plugins/**/*.ts",
            "modules/**/*.js", "modules/**/*.mjs", "modules/**/*.ts",
            "server/node/**/*.js",
        ];
        const ignore = [
            // Vendored / generated payloads we do not own.
            "src/libs/**", "src/dist/**",
            "**/dist/**", "**/node_modules/**", "**/.config/**", "**/.server-dist/**",
            "**/*.min.js", "**/*.min.mjs", "**/*.map", "**/*.d.ts", "**/*.bak.js",
            "**/test/**",
            "ui/index.js",
        ];

        /**
         * Files permitted to touch the platform APIs. Every entry needs a
         * reason; a trailing `/**` covers a directory.
         */
        const allowlist = [
            // ── the brokers ──
            { file: "src/classes/http-client.ts", why: "the HTTP broker itself" },
            { file: "src/classes/socket-client.ts", why: "the WebSocket broker itself" },
            { file: "server/node/ssrf-guard.js", why: "the SSRF guard: safeFetch is the guarded wrapper around fetch" },
            { file: "server/node/transport/**", why: "the guarded server clients (ws + validating lookup)" },
            { file: "server/node/index.js",
                why: "the /proxy/<alias> forwarder: destination is the operator's own proxies.<alias>.baseUrl, "
                    + "redirects are followed by hand so operator credentials never leave the configured origin" },
            // ── same-origin static assets: GET, nothing sent, nothing to authorize ──
            { file: "src/loader.ts",
                why: "locale bundles of an element, fetched from the viewer's own origin (static asset)" },
            { file: "src/classes/scripting/dts-fetch.ts",
                why: "scripting .d.ts declarations from the viewer's own origin (static asset)" },
            { file: "modules/icc_profile/**",
                why: "emscripten loader fetching its own same-origin .wasm" },
            { file: "modules/geotiff/index.mjs",
                why: "same-origin probe that the decoder worker script exists; data goes through HttpClient.createAdapter()" },
            // ── cannot depend on the credential it obtains ──
            { file: "modules/oidc-client-ts/oidc-client-ts.js",
                why: "vendored OIDC client: talks to the identity provider that ISSUES the credential" },
            // ── not shipped ──
            { file: "plugins/dicom/tools/**", why: "Node developer tools, run by hand against public archives" },
        ];
        const isAllowed = (f) => allowlist.some((a) => grunt.file.isMatch(a.file, f));

        /**
         * `*.workspace.{js,mjs}` is build output for a bundled element and
         * hand-written source for an unbundled one. Output is recognizable by
         * the source map the bundler leaves beside it.
         */
        const isBuildOutput = (f) => /\.workspace\.m?js$/.test(f) && fs.existsSync(`${f}.map`);

        const files = grunt.file
            .expand({ filter: "isFile" }, patterns)
            .map((f) => f.replace(/\\/g, "/"))
            .filter((f) => !ignore.some((ig) => grunt.file.isMatch(ig, f)))
            .filter((f) => !isBuildOutput(f))
            .filter((f) => !isAllowed(f));

        const findings = [];
        for (const file of files) {
            const side = ruleSetFor(file);
            for (const hit of scanSource(grunt.file.read(file), side)) findings.push({ file, side, ...hit });
        }

        grunt.log.writeln(`net-audit: scanned ${files.length} files (${allowlist.length} allowlist entries).`);

        if (!findings.length) {
            grunt.log.ok("net-audit passed: no native networking outside the brokers.");
            return;
        }

        grunt.log.writeln("");
        grunt.log.error("Native networking that bypasses the brokers:");
        for (const f of findings) {
            grunt.log.error(`  ${f.file}:${f.line}  ${f.api}  [${f.side}]`);
            grunt.log.writeln(`      ${f.text.slice(0, 120)}`);
        }
        grunt.log.writeln("");
        grunt.log.writeln("Browser code: this.httpClient() / this.socketClient() in an element,");
        grunt.log.writeln("APPLICATION_CONTEXT.httpClient, or HttpClient.createAdapter() for a library");
        grunt.log.writeln("that takes a custom fetch. Server code: XOPAT_SERVER.http() / socket() /");
        grunt.log.writeln("safeFetch / safeRequest. A genuine exception needs an allowlist entry in this");
        grunt.log.writeln("task WITH a reason — see src/HTTP_CLIENT.md, 'Vetting a library's networking'.");
        grunt.log.writeln("Current allowlist:");
        for (const a of allowlist) grunt.log.writeln(`  ${a.file} — ${a.why}`);

        grunt.fail.warn(`net-audit failed: ${findings.length} native network call(s).`);
    };
};
