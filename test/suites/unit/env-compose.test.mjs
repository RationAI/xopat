/**
 * The ENV composer turns a list of layers into one deployment configuration.
 *
 * What these vectors pin:
 *  - the merge matches the server's (`objectMergeRecursiveDistinct`): deep for
 *    objects, wholesale replacement for arrays. A composer that unioned arrays
 *    would produce a config the server never sees;
 *  - conflicts are DETECTED rather than resolved. Silent last-wins is what made
 *    the pre-composition `env/` directory untrustworthy — 35 near-identical
 *    files with nothing recording which lines differed;
 *  - `role: "base"` and explicit overrides are exempt, or every fragment
 *    stacking on `base/core` would be a conflict and the mechanism unusable;
 *  - `<% VAR %>` placeholders survive composition untouched. The composed
 *    artifact must stay secret-free: the server substitutes at read time;
 *  - the fragment library still reproduces `env/env.default.json` exactly, so
 *    splitting the shipped deployment into layers lost nothing.
 */
import { test, expect, fromRoot } from "@xopat/test-harness";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const composer = await import(
    path.resolve(here, "../../../server/utils/node/env-compose.mjs").replace(/\\/g, "/"));

const {
    mergeDeep, composeEnv, composeLayers, readJsonc, loadEnvFile,
    collectPlaceholders, scanForLiteralSecrets, scanForPrivateHosts, scanProcessEnvValues,
    listFragments, loadPresets, describeVariables, collectHints,
} = composer;

const { pickInteractively, commandFor } = await import(
    path.resolve(here, "../../../server/utils/node/env-picker.mjs").replace(/\\/g, "/"));

const layer = (id, data, extra = {}) =>
    ({ id, kind: "fragment", file: `env/parts/${id}.json`, role: "layer", dimension: null, meta: {}, data, ...extra });

const sorted = (v) => Array.isArray(v) ? v.map(sorted)
    : (v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/* ------------------------------------------------------------------- merge */

test("merge is deep for objects and wholesale for arrays @unit", () => {
    const merged = mergeDeep(
        { a: { keep: 1, replace: 2 }, list: [1, 2, 3] },
        { a: { replace: 9, add: 3 }, list: [7] });
    expect(merged).toEqual({ a: { keep: 1, replace: 9, add: 3 }, list: [7] });
});

test("merge never aliases or mutates its inputs @unit", () => {
    const base = { nested: { deep: { value: 1 } } };
    const merged = mergeDeep(base, { other: true });
    merged.nested.deep.value = 2;
    expect(base.nested.deep.value).toBe(1);
});

/* --------------------------------------------------------------- conflicts */

test("two peers writing the same leaf differently is a conflict @unit", () => {
    const { conflicts } = composeLayers([
        layer("data/a", { core: { client: { localhost: { default_background_protocol: "wsi_service" } } } }),
        layer("data/b", { core: { client: { localhost: { default_background_protocol: "tiff" } } } }),
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].kind).toBe("differing-leaf");
    expect(conflicts[0].path).toBe("core.client.localhost.default_background_protocol");
    expect(conflicts[0].parties.map((p) => p.layer)).toEqual(["data/a", "data/b"]);
});

test("restating the same value is not a conflict @unit", () => {
    const { conflicts } = composeLayers([
        layer("a", { core: { active_client: "localhost" } }),
        layer("b", { core: { active_client: "localhost" } }),
    ]);
    expect(conflicts).toEqual([]);
});

test("arrays are reported even though the merge would silently replace them @unit", () => {
    const { conflicts, env } = composeLayers([
        layer("a", { core: { roles: { default: ["guest"] } } }),
        layer("b", { core: { roles: { default: ["viewer"] } } }),
    ]);
    expect(conflicts[0].kind).toBe("array-replacement");
    // Still merged last-wins, so --force has something to hand back.
    expect(env.core.roles.default).toEqual(["viewer"]);
});

test("a base layer exists to be overridden, so overriding it is not a conflict @unit", () => {
    const { conflicts } = composeLayers([
        layer("base/core", { core: { client: { localhost: { secureMode: false } } } }, { role: "base" }),
        layer("flags/secure-mode", { core: { client: { localhost: { secureMode: true } } } }),
    ]);
    expect(conflicts).toEqual([]);
});

test("an explicit override is always the last word @unit", () => {
    const { conflicts, env } = composeLayers([
        layer("a", { core: { client: { localhost: { production: false } } } }),
        layer("--set", { core: { client: { localhost: { production: true } } } }, { role: "override" }),
    ]);
    expect(conflicts).toEqual([]);
    expect(env.core.client.localhost.production).toBe(true);
});

test("two fragments in one dimension conflict even with no overlapping keys @unit", () => {
    const { conflicts } = composeLayers([
        layer("auth/saml", { modules: { "saml-auth": { enabled: true } } }, { dimension: "auth" }),
        layer("auth/oidc", { modules: { "oidc-client-ts": { enabled: true } } }, { dimension: "auth" }),
    ]);
    expect(conflicts.map((c) => c.kind)).toContain("dimension");
});

test("a leaf overwritten by a subtree, and vice versa, are both reported @unit", () => {
    const objectOverLeaf = composeLayers([
        layer("a", { plugins: { dicom: true } }),
        layer("b", { plugins: { dicom: { enabled: true } } }),
    ]);
    expect(objectOverLeaf.conflicts[0].kind).toBe("object-over-leaf");

    const leafOverSubtree = composeLayers([
        layer("a", { plugins: { dicom: { enabled: true } } }),
        layer("b", { plugins: { dicom: false } }),
    ]);
    expect(leafOverSubtree.conflicts[0].kind).toBe("leaf-over-subtree");
});

test("provenance names the layer that won every leaf @unit", () => {
    const { provenance } = composeLayers([
        layer("base", { core: { a: 1, b: 2 } }, { role: "base" }),
        layer("over", { core: { b: 3 } }),
    ]);
    expect(provenance["core.a"]).toBe("base");
    expect(provenance["core.b"]).toBe("over");
});

/* ------------------------------------------------------------ placeholders */

test("placeholders are collected, never substituted @unit", () => {
    const env = { a: "<% ANTHROPIC_API_KEY %>", b: "port <% WSI_PORT:-8080 %>" };
    const found = collectPlaceholders(env);
    expect(found.get("ANTHROPIC_API_KEY").hasDefault).toBe(false);
    expect(found.get("WSI_PORT").hasDefault).toBe(true);
    // The composer must not resolve them: the artifact stays secret-free and
    // the server (and the PHP backend) own substitution.
    expect(mergeDeep({}, env).a).toBe("<% ANTHROPIC_API_KEY %>");
});

test("literal credentials are detected, placeholders are not @unit", () => {
    const hits = scanForLiteralSecrets({
        real: { apiKey: "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA" },
        templated: { apiKey: "<% ANTHROPIC_API_KEY %>" },
        proxy: { headers: { Authorization: "Bearer <% GITHUB_TOKEN %>" } },
    });
    expect(hits.map((h) => h.path)).toEqual(["real.apiKey"]);
});

test("non-public hosts are detected, public and templated ones are not @unit", () => {
    const hits = scanForPrivateHosts({
        tailscale: { url: "http://100.123.110.98:9000/api" },
        internal: { issuer: "https://auth-xopat.dyn.cloud.e-infra.cz/realms/xopat" },
        rfc1918: { url: "https://10.0.0.4/dicomWeb" },
        loopback: { url: "http://localhost:9000" },
        loopbackIp: { url: "http://127.0.0.1:9100/files" },
        publicCerit: { url: "https://llm.ai.e-infra.cz/v1" },
        publicIdc: { url: "https://proxy.imaging.datacommons.cancer.gov/current/viewer-only-no-downloads-see-tinyurl-dot-com-slash-3j3d9jyp/dicomWeb" },
        templated: { url: "<% GOOGLE_DICOM_SERVICE_URL %>" },
        templatedHost: { url: "https://<% WSI_HOST %>:8080/v3" },
    });
    expect(hits.map((h) => h.path).sort()).toEqual([
        "internal.issuer", "rfc1918.url", "tailscale.url",
    ]);
    expect(hits.find((h) => h.path === "tailscale.url").kind).toBe("private-ip");
    expect(hits.find((h) => h.path === "internal.issuer").kind).toBe("unlisted-host");
});

test("a proxy alias with an absolute baseURL is refused @unit", () => {
    // The combination composes `/proxy/<alias>/http://host:port/...`: the client
    // appends `baseURL` AFTER the alias, so the origin lands inside the path and
    // every request 404s. It shipped once, in `image-proxy`.
    const { conflicts } = composeLayers([
        layer("data/wsi", { core: { client: { localhost: { slide_protocols: {
            wsi_service: { url: "u", baseURL: "http://localhost:9002" } } } } } }),
        layer("transport/proxy", { core: { client: { localhost: { slide_protocols: {
            wsi_service: { url: "u", proxy: "image-server" } } } } } }),
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].kind).toBe("proxy-absolute-base");
    expect(conflicts[0].path).toBe("core.client.localhost.slide_protocols.wsi_service.baseURL");
    expect(conflicts[0].parties.map((p) => p.layer)).toEqual(["data/wsi", "transport/proxy"]);
});

test("a proxy alias with a relative or cleared baseURL is fine @unit", () => {
    // The two legitimate shapes: a path after the alias (io/mlflow), and nothing
    // at all — which a later layer can only express as `null`, the merge having
    // no removal sentinel.
    const relative = composeLayers([layer("io/mlflow",
        { modules: { "io-mlflow-sink": { mlflow: { proxy: "mlflow", baseURL: "/api/2.0/mlflow" } } } })]);
    expect(relative.conflicts).toEqual([]);

    const cleared = composeLayers([layer("transport/proxy", { core: { client: { localhost: {
        slide_protocols: { wsi_service: { proxy: "image-server", baseURL: null } } } } } })]);
    expect(cleared.conflicts).toEqual([]);
});

/* ---------------------------------------------------- the shipped library */

test("the standalone layers reproduce env/env.default.json exactly @unit", () => {
    const composed = composeEnv(["base/core", "data/wsi-service", "auth/none", "chat/openai", "chat/anthropic", "voice/chat-provider", "flags/standalone-plugins"], {}).env;
    expect(sorted(composed)).toEqual(sorted(readJsonc("env/env.default.json")));
});

test("every shipped preset composes without conflicts @unit", () => {
    for (const name of Object.keys(loadPresets())) {
        const { conflicts } = composeEnv([name], {});
        expect(conflicts, `preset "${name}"`).toEqual([]);
    }
});

test("the image-proxy preset reaches the upstream only through the alias @unit", () => {
    const { env } = composeEnv(["image-proxy"], {});
    const protocol = env.core.client.localhost.slide_protocols.wsi_service;
    expect(protocol.proxy).toBe("image-server");
    // Falsy, not absent: the preset `override` block clears what
    // `data/wsi-service` set, and `XOpatRemoteEndpoint` reads falsy as absent.
    expect(protocol.baseURL).toBeFalsy();
    expect(env.core.server.secure.proxies["image-server"].baseUrl).toContain("WSI_PORT");
    // The file browser is the other half: its own client, its own config key.
    expect(env.plugins["rationai-wsi-file-browser"].proxy).toBe("image-server");
});

test("the mlflow presets shape each capability per binding, not per sink @unit", () => {
    // Both presets bind ONE `mlflow` sink. What differs is the per-binding
    // `config.template`, because the templates are not interchangeable: the
    // `slide-scoring` mapper reads a numeric `value` off a single record, so
    // handing it a whole bundle makes it decline cleanly and write NOTHING.
    // That silent no-op is what these vectors exist to prevent coming back.
    const bundleArtifact = (binding) => {
        expect(binding).toHaveLength(1);
        expect(binding[0].sink).toBe("mlflow");
        expect(binding[0].config.template).toBe("bundle-artifact");
    };

    for (const preset of ["mlflow", "mlflow-annotations"]) {
        const { env } = composeEnv([preset], {});
        const io = env.core.client.localhost.io;
        // The metric path stays on the default template — a bare sink id.
        expect(io.bindings["slide-scoring"]["crud:score"], preset).toEqual(["mlflow"]);
        bundleArtifact(io.bindings["slide-scoring"]["bundle-export"]);
        bundleArtifact(io.bindings["slide-scoring"]["bundle-import"]);

        // `bundle-artifact` refuses with W_MLFLOW_NO_ARTIFACTS unless the
        // adapter is configured, so binding it without this is a dead binding.
        const sink = env.modules["io-mlflow-sink"].mlflow;
        expect(sink.artifacts.type, preset).toBe("mlflow-artifacts");
        // Artifacts must ride the same alias — the browser never reaches the
        // tracking server directly.
        expect(sink.artifacts.proxy ?? sink.proxy, preset).toBe("mlflow");
        expect(io.sinkOverrides.mlflow.experimentAllow, preset).toEqual(["xopat-*"]);
        // The dev deployment lets a session run without pushing upstream
        // (`params.ioSinks: {"mlflow": false}`). A production deployment pins it
        // by dropping `sessionControllable` — so the key must be explicit here,
        // not inherited from a default nobody can see.
        expect(io.sinks.mlflow, preset).toEqual({ enabled: true, sessionControllable: true });
    }

    // Only the annotations preset adds the second owner.
    expect(composeEnv(["mlflow"], {}).env
        .core.client.localhost.io.bindings.annotations).toBeUndefined();
    const annotations = composeEnv(["mlflow-annotations"], {}).env;
    bundleArtifact(annotations.core.client.localhost.io.bindings.annotations["bundle-export"]);
    bundleArtifact(annotations.core.client.localhost.io.bindings.annotations["bundle-import"]);
    expect(annotations.modules.annotations.enabled).toBe(true);
    expect(annotations.plugins.gui_annotations.enabled).toBe(true);
});

test("artifactPathPrefix admits the paths the bundle template emits @unit", () => {
    // The prefix is compared against `sanitizeArtifactPath(prefix)`, which turns
    // the empty segment a trailing slash produces into `_`. So "xopat/" becomes
    // "xopat/_" and denies every path `bundle-artifact` writes — a value that
    // looks right and refuses everything. Pin the working spelling.
    const { env } = composeEnv(["mlflow"], {});
    const prefix = env.modules["io-mlflow-sink"].mlflow.artifactPathPrefix;
    expect(prefix).toBe("xopat");
    expect(prefix.endsWith("/")).toBe(false);
    expect(`${prefix}/vosd0_0.json`.startsWith(prefix)).toBe(true);
});

test("storage-persistent enables the module whose namespaces it binds @unit", () => {
    // `storage/persistent-30d` binds and retains `vercel-ai-chat-sdk` namespaces
    // only, so composing it without a chat provider configured durability for a
    // module nothing loads — the deployment had nothing to restart over.
    const { env } = composeEnv(["storage-persistent"], {});
    const bound = Object.keys(env.core.server.secure.storage.bindings);
    expect(bound).toContain("vercel-ai-chat-sdk");
    expect(env.modules["vercel-ai-chat-sdk"].enabled).toBe(true);
    // Both providers register; an unset key resolves to the "" state
    // (bring-your-own-key), so neither is a required variable.
    for (const id of ["chat-anthropic", "chat-openai"]) {
        expect(env.plugins[id].enabled, id).toBe(true);
    }
    expect(composeEnv(["storage-persistent"], {}).layers
        .flatMap((l) => l.meta?.requires ?? [])).toEqual([]);
});

test("no tracked fragment carries a literal credential @unit", () => {
    for (const fragment of listFragments()) {
        expect(scanForLiteralSecrets(readJsonc(fragment.file)), fragment.id).toEqual([]);
    }
});

test("every preset is documented in test/MANUAL_TESTING.md @unit", () => {
    // The matrix is hand-written where it matters (what to verify), so it
    // cannot be generated — but a preset nobody wrote a check for is a
    // deployment nobody will ever exercise. This is what makes adding one
    // force the question.
    const doc = fs.readFileSync(fromRoot("test", "MANUAL_TESTING.md"), "utf8");
    const undocumented = Object.keys(loadPresets()).filter((name) => !doc.includes(`up:dev -- ${name}`));
    expect(undocumented).toEqual([]);
});

/* ------------------------------------------------- session fixture parameters */

test("no session fixture sets a viewer parameter the app will drop @unit", () => {
    // `src/app.ts` sanitizes `params` against the `core.setup` defaults and drops
    // anything not declared, warning once. Five fixtures set `background` when
    // the parameter is `backgroundColor` — so every one of them silently lost its
    // black backdrop, which on a fluorescence session is the difference between
    // "dark field with three tinted channels" and "white".
    //
    // Pure comparison against `src/config.json` rather than a browser: the
    // allowed set *is* the default set, and a fixture that names something else
    // is wrong regardless of what any deployment configures.
    const allowed = new Set(Object.keys(readJsonc("src/config.json").setup));
    const dir = fromRoot("test", "fixtures", "sessions");
    const offenders = [];
    for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json") || file === "index.json") continue;
        const params = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).params ?? {};
        for (const key of Object.keys(params)) {
            if (!allowed.has(key)) offenders.push(`${file}: ${key}`);
        }
    }
    expect(offenders).toEqual([]);
});

/* ------------------------------------------- placeholders in process-env values */

test("a placeholder in a $meta.defaults value is reported as unresolvable @unit", () => {
    // The failure this prevents: `$meta.defaults` values are injected into the
    // server's process environment VERBATIM, and the server substitutes the ENV
    // body exactly once — so a token inside a value it just substituted is never
    // re-scanned and reaches the browser as literal text. It shipped once
    // because nothing looked: `splitBody` strips `$meta` before the body is
    // walked, so `collectPlaceholders` could not see it either.
    const found = scanProcessEnvValues(
        { GOOD: "http://127.0.0.1:9100/files", BAD: "http://localhost:<% XOPAT_NODE_PORT:-9000 %>/x" },
        "probe $meta.defaults", []);
    expect(found.map(f => f.variable)).toEqual(["BAD"]);
    expect(found[0].tokens).toEqual(["<% XOPAT_NODE_PORT:-9000 %>"]);
});

test("no fragment or preset writes a placeholder into a process-env value @unit", () => {
    const offenders = [];
    for (const fragment of listFragments()) {
        const meta = readJsonc(fragment.file).$meta ?? {};
        scanProcessEnvValues(meta.defaults, `${fragment.id} $meta.defaults`, offenders);
    }
    for (const [name, preset] of Object.entries(loadPresets())) {
        scanProcessEnvValues(preset.env, `preset:${name} env`, offenders);
    }
    expect(offenders.map(o => `${o.source} → ${o.variable}`)).toEqual([]);
});

test("the TIFF deployments resolve their base URL without interpolation @unit", () => {
    // Relative, so it follows whatever port and origin the server bound —
    // including `--port` and the harness's floating per-worker port. An absolute
    // default would have to interpolate XOPAT_NODE_PORT, and the placeholder
    // grammar cannot nest one token inside another's default.
    for (const [preset, module] of [["webtiff", "webtiff"], ["geotiff", "geotiff"]]) {
        const { env, unresolvableVars } = composeEnv([preset], {});
        expect(unresolvableVars, preset).toEqual([]);
        expect(env.modules[module].protocolBaseUrl, preset)
            .toBe("<% TIFF_FILESERVER:-/test/fixtures/data %>");
    }
});

test("no tracked fragment names a non-public host @unit", () => {
    // The whole-ENV pile this library replaced leaked no keys — it leaked
    // topology. This is the assertion that keeps the replacement honest.
    for (const fragment of listFragments()) {
        expect(scanForPrivateHosts(readJsonc(fragment.file)), fragment.id).toEqual([]);
    }
});

test("an unknown selector fails loudly instead of composing nothing @unit", () => {
    expect(() => composeEnv(["data/no-such-source"], {})).toThrow(/unknown selector/);
});

/* --------------------------------------------------------- $base back-compat */

test("a string $base still resolves, and the key never reaches the ENV @unit", () => {
    const env = loadEnvFile("test/env/secure.json");
    expect(env.$base).toBeUndefined();
    // The patch applied...
    expect(env.core.client.localhost.secureMode).toBe(true);
    // ...on top of everything the base contributed.
    expect(env.core.active_client).toBe("localhost");
    expect(env.plugins["slide-info"]).toBeTruthy();
});

test("an array $base composes several layers, and the twins differ by one @unit", () => {
    const saml = readJsonc("test/env/saml.json").$base;
    const oidc = readJsonc("test/env/oidc.json").$base;
    expect(Array.isArray(saml) && Array.isArray(oidc)).toBe(true);
    const differing = saml.filter((s) => !oidc.includes(s));
    expect(differing).toEqual(["auth/keycloak-saml"]);

    // ...and the role rules they share are one object, not two copies.
    const a = loadEnvFile("test/env/saml.json").core.roles;
    const b = loadEnvFile("test/env/oidc.json").core.roles;
    expect(a).toEqual(b);
});

test("a missing ENV file still yields an empty object @unit", () => {
    expect(loadEnvFile("env/does-not-exist.json")).toEqual({});
});

/* ------------------------------------------------ presets as starting points */

test("a fragment named directly replaces the preset's fragment in its dimension @unit", () => {
    const result = composeEnv(["default", "data/tiff-webtiff"], {});
    expect(result.conflicts).toEqual([]);
    expect(result.replaced).toEqual([{ replaced: "data/synthetic-dzi", by: "data/tiff-webtiff", preset: "default" }]);
    expect(result.layers.map((l) => l.id)).not.toContain("data/synthetic-dzi");
});

test("a preset's own layer replaces what it extends in the same dimension @unit", () => {
    const result = composeEnv(["annotations-gl-zstack"], {});
    expect(result.conflicts).toEqual([]);
    const ids = result.layers.map((l) => l.id);
    expect(ids).toContain("data/synthetic-zstack");
    expect(ids).not.toContain("data/synthetic-dzi");
    expect(ids).toContain("annotations/gl");
    expect(result.replaced).toContainEqual({ replaced: "data/synthetic-dzi", by: "data/synthetic-zstack", preset: "default" });
});

test("chat providers stack instead of excluding each other @unit", () => {
    const { conflicts, env } = composeEnv(["default", "chat/anthropic", "chat/openai", "chat/openai-compatible"], {});
    expect(conflicts).toEqual([]);
    for (const id of ["chat-anthropic", "chat-openai", "chat-openai-compatible"]) expect(env.plugins[id].enabled, id).toBe(true);
});

test("one annotation engine at a time @unit", () => {
    const { conflicts } = composeEnv(["default", "annotations/fabric", "annotations/gl"], {});
    expect(conflicts.map((c) => c.kind)).toContain("dimension");
    // ...and pathology composes over either.
    for (const engine of ["annotations/fabric", "annotations/gl"]) {
        expect(composeEnv(["default", engine, "pathology/foundation"], {}).conflicts, engine).toEqual([]);
    }
});

test("a replaced fragment leaves no process-env default behind @unit", () => {
    const kept = composeEnv(["wsi-service"], {});
    expect(kept.defaults.WSI_PORT).toBeDefined();
    const swapped = composeEnv(["wsi-service", "data/synthetic-dzi"], {});
    expect(swapped.defaults.WSI_PORT).toBeUndefined();
});

test("two fragments named directly in one dimension still conflict @unit", () => {
    const { conflicts } = composeEnv(["base/core", "data/synthetic-dzi", "data/tiff-webtiff"], {});
    expect(conflicts.map((c) => c.kind)).toContain("dimension");
});

test("no preset needs an external image server unless it says so @unit", () => {
    // The default has to run on a fresh checkout. An image server is a layer
    // somebody adds on purpose, and a preset built on one names it.
    const dependent = Object.keys(loadPresets())
        .filter((name) => composeEnv([name], {}).layers.some((l) => l.id === "data/wsi-service"));
    expect(dependent.sort()).toEqual(["image-proxy", "wsi-service"]);
});

/* ----------------------------------------------------- named deployments */

test("--deployment builds the same env a deployments fragment would @unit", () => {
    const base = ["base/core", "data/synthetic-dzi", "auth/none"];
    const flagged = composeEnv(base, {
        deployments: { webtiff: ["data/tiff-webtiff"], geotiff: ["data/tiff-geotiff"] },
    });
    const fragment = composeEnv([...base, "demo/multi-deployment"], {});
    expect(flagged.conflicts).toEqual([]);
    const strip = (env) => {
        const out = structuredClone(env);
        for (const def of Object.values(out.deployments)) delete def.$meta;
        return sorted(out);
    };
    expect(strip(flagged.env)).toEqual(strip(fragment.env));
});

test("a default deployment that was never defined is refused @unit", () => {
    const { conflicts } = composeEnv(["default"], { defaultDeployment: "nope" });
    expect(conflicts.map((c) => c.kind)).toContain("deployment");
});

/* --------------------------------------------------------- variable report */

test("a variable is reported by who decided its value @unit", () => {
    const result = composeEnv(["wsi-service", "chat/openai-compatible"], {});
    const byName = (user) => Object.fromEntries(describeVariables(result, { user }).map((v) => [v.name, v]));

    const untouched = byName({});
    expect(untouched.WSI_PORT).toMatchObject({ status: "default", source: "$meta.defaults", value: "8080" });
    expect(untouched.WSI_PORT.layers).toEqual(["data/wsi-service"]);
    expect(untouched.WSI_PORT.description).toBeTruthy();
    expect(untouched.OPENAI_COMPATIBLE_BASE_URL).toMatchObject({ status: "unset", required: true });

    const configured = byName({ WSI_PORT: "9002", OPENAI_COMPATIBLE_API_KEY: "sk-not-a-real-key" });
    expect(configured.WSI_PORT.status).toBe("set");
    // What the user set may be a credential: its value is never echoed.
    expect(JSON.stringify(configured)).not.toContain("sk-not-a-real-key");
    expect(configured.WSI_PORT.value).toBeUndefined();
});

test("an empty assignment is reported as blocking the tracked defaults @unit", () => {
    // `VAR=` reaches the server as "": layerEnv only fills what is undefined,
    // so the report must not claim a preset/$meta default applies.
    const tracked = { layers: [], env: { p: "<% FROM_PRESET %>", d: "<% FROM_META %>" } };
    const sources = { presetEnv: { FROM_PRESET: "one" }, defaults: { FROM_META: "two" } };
    expect(describeVariables(tracked, { ...sources, user: {} }).map((v) => v.status)).toEqual(["default", "default"]);
    for (const v of describeVariables(tracked, { ...sources, user: { FROM_PRESET: "", FROM_META: "" } })) {
        expect(v, v.name).toMatchObject({ status: "unset", source: "empty assignment" });
        expect(v.value).toBeUndefined();
    }

    // Inline defaults follow the shell rule: `:-` replaces empty, `-` does not.
    const inline = { layers: [], env: { a: "<% COLON:-x %>", b: "<% DASH-y %>" } };
    const byName = Object.fromEntries(
        describeVariables(inline, { user: { COLON: "", DASH: "" } }).map((v) => [v.name, v]));
    expect(byName.COLON).toMatchObject({ status: "default", source: "inline", value: "x" });
    expect(byName.DASH).toMatchObject({ status: "unset", source: "empty assignment" });
    expect(describeVariables(inline, { user: {} }).map((v) => v.status)).toEqual(["default", "default"]);
});

test("every variable a fragment reads is described in its $meta.env @unit", () => {
    for (const fragment of listFragments()) {
        const { $meta = {}, ...data } = readJsonc(fragment.file);
        const used = new Set([...collectPlaceholders(data).keys(), ...($meta.requires ?? [])]);
        const undescribed = [...used].filter((name) => !$meta.env?.[name]);
        expect(undescribed, fragment.id).toEqual([]);
    }
});

test("a fragment's setup note travels with the composition @unit", () => {
    const hints = collectHints(composeEnv(["wsi-service"], {}));
    expect(hints.map((h) => h.layer)).toEqual(["data/wsi-service"]);
});

/* ------------------------------------------------------------------ picker */

const pick = async (answers) => {
    const { Readable } = await import("node:stream");
    const log = console.log, write = process.stdout.write;
    console.log = () => {};
    process.stdout.write = () => true;
    try {
        return await pickInteractively({
            input: Readable.from(answers.map((a) => `${a}\n`)), userEnv: () => ({}),
        });
    } finally {
        console.log = log;
        process.stdout.write = write;
    }
};

test("Enter all the way through the picker is the default deployment @unit", async () => {
    // count, start-from, layering loop, "start the server?"
    const picked = await pick(["", "", "", "n"]);
    expect(picked).toMatchObject({ selectors: ["default"], deployments: {}, run: false });
});

test("the picker layers over a preset until told to stop @unit", async () => {
    const picked = await pick(["", "default", "chat", "byok", "extras", "flags/secure-mode", "chat", "-", "", "n"]);
    // `-` on a dimension the user answered goes back to the preset's own answer.
    expect(picked.selectors).toEqual(["default", "flags/secure-mode"]);
});

test("the picker repeats the selection once per deployment @unit", async () => {
    const picked = await pick([
        "2",
        "", "",                                   // base: default, done
        "tiff", "data", "tiff-webtiff", "",       // deployment 2
        "tiff",                                   // served by default
        "n",
    ]);
    expect(picked.deployments).toEqual({ tiff: ["data/tiff-webtiff"] });
    expect(picked.defaultDeployment).toBe("tiff");
    expect(commandFor(picked)).toBe(
        "npm run up -- default --deployment tiff=data/tiff-webtiff --default-deployment tiff");
    expect(composeEnv(picked.selectors, picked).conflicts).toEqual([]);
});
