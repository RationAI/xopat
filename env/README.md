# xOpat Default Deployment Configuration

This README describes options for xOpat configurations and available core configuration details.
For details on modules and plugin configurations, see respective READMEs in given folders.

The configuration can be provided either in a file (default location `env/env.json`, override-able path in `XOPAT_ENV` 
variable) or a serialized JSON (also in `XOPAT_ENV`).

**If you just want to run a deployment, start with [Composing a deployment](#composing-a-deployment-npm-run-up)
below** — `npm run up` assembles one out of small tracked fragments and keeps
secrets in `env/.env`, instead of you maintaining another whole-file variant.
Everything in this README still describes what those fragments contain.

---

## Composing a deployment (`npm run up`)

A deployment is a handful of independent decisions — where slides come from,
how users log in, which assistant, where state lives — and writing one whole
ENV file per combination is what produced the pile of near-identical files this
directory used to be. So the decisions are layers:

```bash
npm run up                       # interactive: pick a start, then layer until done
npm run up -- default            # generated slide, no login — runs on a fresh checkout
npm run up -- default chat/anthropic  # a preset plus one decision
npm run up -- --list             # every preset and fragment, grouped by dimension
npm run up -- dicom-idc          # a named preset from env/presets.json
npm run up -- base/core data/dicomweb-idc auth/keycloak-saml chat/anthropic
npm run up -- env/env.mine.json logging/chat-transcript   # layer onto your own ENV
npm run up:dev -- default        # ...with the asset watcher (npm run dev)
npm run up:check -- keycloak-oidc   # what it needs, what collides — without running
npm run up:compose -- oidc-chat --emit=compose   # one line, for docker-compose.yml
```

A **selector** resolves in this order: a preset name in `env/presets.json`, a
fragment id under `env/parts/`, then any file path — which is why a hand-written
ENV is just another layer rather than a different mechanism.

The composed result is written to `env/.compose/<label>.json` (gitignored,
inspectable); `--provenance` prints **which layer won every leaf**. The server
is then started the ordinary way, with `XOPAT_ENV` pointing at that file —
nothing downstream knows composition happened.

**Nothing shipped depends on a service the repository does not provide.**
`default` — and every preset not named after an external system — uses
`data/synthetic-dzi`, a slide `npm run up` generates on first start (a fragment
declares that with `$meta.fixtures`; `data/synthetic-zstack` adds a generated
5-plane focal z-stack the same way). An image server is a layer you add on
purpose: `data/wsi-service`, or the `wsi-service` preset. The composer never
probes, downloads or starts anything external; what it does is tell you which
variables such a layer reads (below). `env/env.default.json` is the whole-file
form of the wsi-service deployment, kept as the reference for it.

#### The interactive picker

Bare `npm run up` is a starting point plus a loop:

1. **How many deployments** the server should offer — Enter for one. With more,
   the first stack is the base env and each further one gets an id and becomes a
   [named deployment](#multiple-deployments-in-one-env-deployments) over it.
2. **Start from** a preset — Enter takes `default` — or `-` for the bare base.
3. **Layer** for as long as you want: pick a dimension (data, auth, chat, …) to
   answer, re-answer or clear it, or toggle the freely-combining extras. Every
   step is composed immediately, so a conflict, a variable nobody set, or a
   fragment's setup note shows at the step that caused it. Enter on the menu ends
   the loop.

It finishes by printing the command that reproduces the result, e.g.
`npm run up -- default chat/anthropic --deployment tiff=data/tiff-webtiff`.

#### A preset is a starting point

A fragment named **directly** replaces the preset's fragment in the same
dimension: `default data/tiff-webtiff` is the default deployment over other
slides, not a conflict between `data/synthetic-dzi` and `data/tiff-webtiff`. Two fragments you
name yourself in one dimension still conflict. The preset's `env` and `override`
blocks are kept as written — an override aimed at the replaced layer stays in the
composition, so check the result when swapping the data layer of a preset that
has one (`image-proxy`).

The same rule holds along `extends`: a preset's own layer replaces what it
inherited in that dimension, so `annotations-gl-zstack` is `extends:
"annotations-gl"` plus `data/synthetic-zstack`, not a restated layer list.

#### Fragments are building blocks, presets are scenarios

The library has two levels and keeps them apart:

- **A fragment is one decision** — a data source, a login, *one* chat provider,
  *one* feature. It states what it turns on and never switches off something it
  does not own (`chat/anthropic` does not disable OpenAI; `annotations/gl`
  disables only the fabric annotations UI it replaces). Genuine either/or
  choices share a `dimension` (`annotations/fabric` vs `annotations/gl`);
  everything else is dimensionless and stacks (`chat/anthropic chat/openai`,
  `pathology/foundation`, `vision/medgemma`). An extra that only makes sense
  with one choice declares `conflictsWith` the other.
- **A fragment names no vendor the environment could supply.** An endpoint is
  `<% VAR %>`s: CERIT is `chat/openai-compatible` with
  `OPENAI_COMPATIBLE_BASE_URL` / `_API_KEY` / `_LABEL` / `_INCLUDE_USAGE` set in
  `env/.env`, not a `chat/<vendor>` fragment.
- **Scenario state lives in the preset** — its `cacheKey`, its published
  example sessions, process-env values such as `XOPAT_SSRF_ALLOWED_HOSTS`.
  A fragment carrying them could not be reused in another scenario.
- **A preset is worth a name** when it is a scenario someone repeatedly runs and
  `test/MANUAL_TESTING.md` says what to verify on it — not one per provider ×
  data source. That matrix is what composing fragments is for:
  `npm run up -- roles-dev chat/openai-compatible`.

#### Named deployments from the command line

```bash
npm run up -- default --deployment tiff=data/tiff-webtiff --deployment dicom=data/dicomweb-idc
npm run up -- default --deployment tiff=data/tiff-webtiff --default-deployment tiff
```

`--deployment <id>=<selector,...>` writes `deployments.<id>.$layers`, exactly
what a fragment such as `demo/multi-deployment` would; see
[Multiple deployments in one env](#multiple-deployments-in-one-env-deployments).

#### What a composition reads from the environment

Fragments are opaque by design, so before the server starts `npm run up` lists
every `<% VAR %>` the composition reads and **who decided its value**:

```
environment used by this composition
  OPENAI_COMPATIBLE_BASE_URL  UNSET, no default — required  [chat/openai-compatible]  Base URL of the endpoint …
  WSI_PORT         not set — default "8080" ($meta.defaults)  [data/wsi-service]  Host port of wsi-service …
  XOPAT_NODE_PORT  set  [base/core]  Port the viewer listens on
  data/wsi-service: Needs a wsi-service you start yourself: docker compose -f …
```

`set` means the shell or `env/.env` supplied it (the value is never printed);
`not set — default` names the tracked default that applies instead, which is the
case worth reading — a port you never chose; `UNSET` resolves to an empty
string. Descriptions and the trailing setup notes come from the fragments'
`$meta.env` / `$meta.hint`. `--list` shows them per fragment, `--json` carries
them as `variables` / `hints`. The server itself does not repeat this: a
deployment started with a bare `XOPAT_ENV` gets no report.

### Conflicts are an error, not a merge

Two layers writing the same key to different values stops the run:

```
CONFLICT  core.client.localhost.default_background_protocol  (differing-leaf)
  data/wsi-service   "wsi_service"
  data/tiff-webtiff  "tiff"
CONFLICT  dimension "data"
  data/wsi-service, data/tiff-webtiff — pick one, or pass --force
```

Silently picking a winner is exactly what made a directory of near-identical
files untrustworthy, so it is refused. Exempt by design: a layer declaring
`role: "base"` (it exists to be overridden), and explicit overrides (`--set`, a
preset's `override` block). `--force` downgrades everything to last-wins.

**A layer cannot delete a key an earlier layer wrote** — the merge has no removal
sentinel, and adding one would make every fragment a place to look for absences.
When an overlay replaces a mechanism rather than a value, the deployment states
the last word: `image-proxy` layers `transport/proxy-image-server` over
`data/wsi-service`, where the direct upstream origin lives in the client
`baseURL` and the proxied one must not, so the preset's `override` block sets
`…slide_protocols.wsi_service.baseURL: null`. `null` overwrites like any scalar
and the client reads falsy as absent.

One composition check exists for exactly that pair, because getting it wrong
produces a deployment that looks configured and answers nothing:

```
CONFLICT  core.client.localhost.slide_protocols.wsi_service.baseURL  (proxy-absolute-base)
  data/wsi-service             "http://localhost:9002"
  transport/proxy-image-server "proxy: image-server"
```

In proxy mode `baseURL` is the path **after** `/proxy/<alias>/` — the upstream
origin belongs to `core.server.secure.proxies.<alias>.baseUrl`. Leaving both set
composes `/proxy/image-server/http://localhost:9002/v3/…`, which is what shipped
before the check existed.

Fragments also declare a **dimension** — `data`, `auth`, `chat`, `voice`, `io`,
`storage`, … — and two fragments in one dimension conflict even when their keys
never overlap, because two data sources or two auth brokers is a
misconfiguration however it is spelled.

### Writing a fragment

A fragment is a partial ENV plus an optional `$meta` block, and lives at
`env/parts/<dimension>/<name>.json`. It is **tracked**, so it must be
secret-free — `npm run up:check` fails on a literal credential.

```jsonc
{
  "$meta": {
    "description": "shown by --list and in the interactive picker",
    "dimension": "auth",              // mutual exclusion group
    "role": "layer",                  // or "base": exists to be overridden
    "requires": ["XOPAT_SAML_JWT_SECRET"],   // reported when unset
    "defaults": { "KEYCLOAK_URL": "http://localhost:8081" },
    "conflictsWith": ["auth/keycloak-oidc"],
    // One line per variable the fragment reads — shown wherever it is reported.
    // A unit test fails on a variable that has none.
    "env": { "KEYCLOAK_URL": "Base URL of the Keycloak server" },
    // One sentence of setup the user has to do themselves. A JSONC comment is
    // stripped on parse and never reaches them; this does.
    "hint": "Needs the local Keycloak: docker compose -f … up -d",
    // Local fixtures `npm run up` generates before starting ("synthetic" only).
    "fixtures": ["synthetic"]
  },
  "core": { "...": "the ordinary ENV shape" }
}
```

**`$meta.defaults` values are process-environment values, and are never
substituted.** They are handed to the server's environment verbatim, and the
server's `<% VAR %>` substitution is a single pass over the ENV *body*, so a
token inside one of them is emitted as literal text — you find out when a URL in
the browser still says `<% XOPAT_NODE_PORT:-9000 %>`. Nesting cannot rescue it
either: the inline-default grammar cannot contain `%>`, so `<% A:-<% B %> %>`
does not parse. The same applies to a preset's `env` block. `up:check` now
refuses both (exit 3).

Write the interpolation in the ENV body instead — `data/synthetic-dzi.json` puts
`<% XOPAT_NODE_PORT:-9000 %>` in its `slide_protocols` template, which is
substituted at read time — or pick a value that needs no interpolation at all:
`data/tiff-webtiff.json` uses the relative base `/test/fixtures/data`, which
follows whatever port and origin the server actually bound.

A file may also declare `"$base": [...]` — selectors merged in before it, as
`role: "base"` layers. That is how `test/env/saml.json` and `test/env/oidc.json`
share one copy of their role rules instead of two copies a comment asks you to
keep identical, and how `test/env/synthetic.json` is nothing but a layer list
over `data/synthetic-dzi`: the deployment a developer runs
(`npm run up:dev -- default`) and the deployment the `synthetic` Playwright
project tests are then the same one, not two that drift.

#### What `up:check` refuses in a tracked fragment

Three separate gates, because they catch different mistakes (a fourth,
`proxy-absolute-base`, is a composition conflict rather than a fragment lint —
see [above](#conflicts-are-an-error-not-a-merge)):

- **A literal credential** — API-key, PAT, PEM and JWT shapes. Exit 4.
- **A non-public hostname** — an RFC1918/CGNAT/link-local address, or any host
  outside the small allowlist in `env-compose.mjs`. Exit 5.
- **An unresolvable placeholder** — a `<% VAR %>` in a `$meta.defaults` value or
  a preset `env` value, which is injected verbatim and therefore reaches the
  browser as text. Exit 3, same class as a missing variable: the value will not
  be what the fragment says it is.

The second exists because the ~33 whole-ENV files this library replaced leaked
**no keys at all**. What they leaked was topology: a Tailscale-range IP, three
internal `*.dyn.cloud.e-infra.cz` services, an institutional login endpoint. A
key-shaped regex cannot see any of that. Write the host as `<% VAR %>` and put
the value in `env/.env`; add it to `PUBLIC_HOSTS` only if it is genuinely public
(the CERIT LLM endpoint and the NCI IDC store are, and are listed there).

`<% VAR %>` never matches either scanner, which is the point: a composed
artifact stays pasteable into a bug report.

Those legacy files are archived under `env/.legacy/` (gitignored, like the rest
of `env/`). Nothing reads them; they are there to be mined, not run.

### Publishing example sessions (`core.server.secure.examples`)

A composed deployment knows exactly which data source it was built with, yet used
to publish nothing runnable — "what can I actually open here" lived in fragment
comments, plugin READMEs and `test/fixtures/sessions/`. A fragment that configures a
data source should also ship the sessions that exercise it. The server prints
them as ready-to-open URLs in its startup banner:

```
  Example sessions published by this deployment:
    [dicom-seg-pmap] DICOM: slide with segmentation + parametric map overlays
      IDC study 2.25.802… — a BINARY nuclei segmentation and a float …
      http://localhost:9000/#%7B%22params%22%3A…
```

Printing is unconditional — not gated on dev mode, and there is no opt-in flag. A
deployment that bothered to declare what can be opened says so in production too.
Declaring nothing prints nothing.

```jsonc
"core": { "server": { "secure": { "examples": {
  "dicom-seg-pmap": {
    "name": "DICOM: slide with segmentation + parametric map overlays",
    "description": "One sentence on what it demonstrates.",
    "order": 10,                                          // optional; ties broken by id
    "session": { "params": {}, "background": [] }         // inline session JSON
  },
  "viz-flex-geojson": {
    "name": "viz-flex: GeoJSON vector layer",
    "sessionFile": "test/fixtures/sessions/viz-flex-geojson.json"   // …or by repo-relative path
  },
  "webtiff-sessions": {
    "sessionIndex": "test/fixtures/sessions/index.json",  // …or expand a whole catalogue
    "deployment": "webtiff",                              // filter: the index's own field
    "order": 10
  }
}}}}
```

Exactly one of `session` / `sessionFile` / `sessionIndex` per record. `sessionFile`
keeps fragments readable and lets the existing `test/fixtures/sessions/*.json`
fixtures be referenced rather than duplicated.

**`sessionIndex` is the form to reach for when a fixture library already exists.**
`test/fixtures/sessions/index.json` records each session's `title`, `group`,
`deployment`, `requires` and `demonstrates`, and it is what `npm run fixtures:urls`,
the docs generator and `test/MANUAL_TESTING.md` read. One record expands to one
entry per session matching the `deployment` / `group` filter, taking the title as
the name, `demonstrates` as the description and `requires` as a printed
prerequisite line (`needs: npm run fixtures:fetch`). The filters match the
*index's* values, not the preset name — which is how `data/tiff-webtiff` and
`data/tiff-geotiff` publish the same twelve sessions.

Before it existed there were two catalogues that disagreed: fragments that copied
records by hand restated the titles and dropped the descriptions, and fragments
that copied nothing published an empty banner while the index knew a dozen
sessions. An unusable index (missing, outside the repo, matching nothing) prints
a warning entry rather than silently publishing nothing.

**Why `server.secure`, and why an object:**

- `server.secure` is the one block stripped before the browser-bound page payload,
  so an example naming a private study UID cannot become an anonymous discovery
  endpoint. There is deliberately no client consumer and no `/scheme` exposure.
- It is a **keyed object, never an array** — the composer replaces arrays wholesale
  and treats a cross-layer array replacement as a fatal conflict (see [Conflicts
  are an error](#conflicts-are-an-error-not-a-merge)), so two fragments each
  contributing a list could not compose at all. Objects deep-merge, while two
  layers claiming the same id with different content still fail loudly — which is
  the wanted behaviour, for free.

A malformed record warns and is skipped; the rest still print. A session too long
to survive a URL (>6000 characters encoded) prints a pointer to `/dev_setup`
instead of a link that would silently truncate. The session travels in the URL
**hash**, which `src/parse-input.js` parses locally, so refresh and share stay
stable — unlike `?visualization=`, which self-POSTs and drops out of the address
bar.

Implemented in `server/node/examples.js`; Node-only (the PHP renderer has no
startup-banner equivalent).

### Secrets: `env/.env`

Copy `env/.env.example` to `env/.env` and fill in what you need. The runner
injects those variables into the server process, where the ordinary
`<% VAR %>` substitution resolves them — **the composer never substitutes**, so
the file under `env/.compose/` stays safe to paste into a bug report.

Precedence, lowest to highest:
`$meta.defaults` → a preset's `env` block → `env/.env` → your shell.
So `WSI_PORT=9999 npm run up -- default` always wins.

`npm run dev` reads `env/.env` too. The server does not: secrets reach it
through its process environment, which is what containers and systemd already
supply, and teaching `getCore` to read a file would add per-request I/O and
diverge from the PHP backend.

Implementation: `server/utils/node/env-compose.mjs` (the merge, shared with the
test harness), `env-cli.mjs` (the runner), `env-picker.mjs` (the questions).

Default static configuration for plugins, modules and the viewer itself can be overridden
in ``env.json`` file. The full configuration is compiled for you (with comments) in `env.example.json`.
Only fields that are to be overridden can be present.

To compile the `env.example.json`, run

> grunt env

Then, you can simply override values you need to change, simply follow the `env.example.json` file. It looks like this:
````json
{
  "core": {
      //In particular, you will want to provide a path to redirect in case of errors
      "gateway": "../",
      "active_client": "localhost",
      "client": {
          "localhost": {
              ...
          }
      },
      ...
  },
  "plugins": {
      //here goes plugins configuration, an object keyed by plugin id
      "<plugin-id>": { }
  },
  "modules": {
      //here goes modules configuration, an object keyed by module id
      "<module-id>": { }
  }
}
````
To generate minimal configuration file, run

> grunt env --minimal

which strips built-in options for plugins, modules, and removes empty configuration module objects.

### Static configuration provided in a dynamic way
To provide a configuration file path, you can set 
``XOPAT_ENV`` environmental variable to specify
 - a file path, if the file exists and _is readable_, it will try to parse its contents,
 - a string data, its contents will be treated as a serialized JSON,
 - otherwise, ``env/env.json`` is used (if exists)

### `__ORIGIN__` for unpredictable iframe origins
The `core.client.<active_client>.domain` field accepts the literal token
`"__ORIGIN__"`. At browser boot, xopat replaces it with
`window.location.origin`. Use this when the deploy script cannot know in
advance which origin will actually serve the iframe — the canonical case is
Google Colab's `serve_kernel_port_as_iframe`, which serves the iframe under
a different alias than `google.colab.kernel.proxyPort(...)` returns. The
xopat `/proxy/...` route emits no CORS headers, so the effective `domain`
must match the iframe origin or every proxy fetch fails the preflight.

If you also need cookies in such a deployment, set `js_cookie_domain`
explicitly — the cookie attribute receives the raw token unchanged.

### Multiple deployments in one env (`deployments`)

One server can act as several applications — a DICOMweb backend, a standalone
viewer, an MLflow explorer — from one env file. The operator defines named
**deployments**; the session (or a link) picks which one is served. Same trust
model as slide protocols: the operator defines the set, the session only names
an id and can never inject configuration.

```jsonc
{
  "core": { ... }, "plugins": { ... }, "modules": { ... },   // base, shared by all
  "defaultDeployment": "standalone",                         // optional
  "deployments": {
    "standalone": { "core": { "setup": { "theme": "light" } } },
    "dicom": {
      "$meta": { "description": "DICOMweb backend" },
      "$layers": ["data/dicomweb-idc"],                       // composer only, see below
      "core": { "active_client": "dicom" },                   // pick another core.client block
      "plugins": { "dicom": { "enabled": true } }
    }
  }
}
```

- **A deployment is an env-shaped overlay** (`core`, `plugins`, `modules`),
  deep-merged over the base with arrays replacing, before anything else reads
  the env. `core.active_client` may switch to another `core.client.<name>` block.
- **`core.server` may only carry `secure` and `auth`** (per-deployment
  module/plugin secrets, proxies, verifiers, JWT/bearer settings — all read per
  request). The rest of `core.server` — storage, logging, compression,
  security/embedding headers, `staticRoots`, `media` — is read once per process
  and cannot vary per request; the server ignores it with an error log and
  `up:check` refuses it. The same holds for `core.server.secure.storage`, which
  boot reads once.
- **One auth context id = one identity provider, everywhere.** All deployments
  share the origin's session cookie, and server-side login state (oidc-server,
  SAML tokens) is stored per context id. Sharing a context id between
  deployments therefore means single sign-on: log in once, both accept it. For
  separate logins give each deployment its own context id. Configuring the same
  id differently (`rpcVerifiers.<id>` together with `core.server.auth`,
  `core.server.auth` alone, or `secure.modules.<m>.contexts.<id>` /
  `secure.plugins.<p>.contexts.<id>`) is an error: the server refuses to start,
  and `up:check` refuses the env. Proxy narrowing at login is per deployment
  (`setSessionAllowedProxies(session, aliases, ctx.deployment)`). Element state
  and storage are isolated per deployment by core, including per-user data such as
  chat sessions and stored API keys (`server/STORAGE.md` → *Named deployments*).
- **Selection.** The viewer POST's session field `"deployment": "<id>"` (or a
  top-level `deployment` form field), else `?deployment=<id>`. Requests the
  viewer issues itself (RPC, `/proxy/`, module routes) carry `X-XOPAT-Deployment`,
  stamped by `HttpClient` and the RPC runtime, so server modules see the same
  deployment.
- **A deployment is entered by loading its page, and the session is bound to
  it.** Serving a viewer page records the deployment on the server session
  (`session.deployments`). A viewer-issued request may only run in a deployment
  its session entered — one naming another is refused with 403
  `DEPLOYMENT_NOT_BOUND`, so a header cannot lend a caller another deployment's
  roles, enabled elements, proxies or secure config. A request naming none (an
  OAuth/SAML callback) runs in the most recently entered one. Sessions from
  before this rule carry no binding: reloading the viewer binds them. Entering
  is not itself gated — anyone who may load a deployment's page may use it; a
  deployment that must be private needs its own login (auth context) or its own
  origin. Mirrored in PHP (`$_SESSION['xopat_deployments']`).
- **Elements enabled per deployment.** RPC methods and module-registered routes
  (`/auth/saml/*`, `/auth/oidc-server/*`, …) answer only where their element is
  enabled; a deployment that ships no plugins exposes none.
  `ctx.secure` / `getSecure*Config(ctx)` are already its config, and
  `XOPAT_SERVER.getStaticModuleConfig(id)` reads it without a ctx. `ctx.deployment`
  names it for core; elements have no reason to read it.
- **Fallback, never failure.** A name that is absent, malformed, unknown, or
  `base` serves `defaultDeployment`; an unset or undefined `defaultDeployment`
  serves the base env alone (id `base`). The browser gets
  `APPLICATION_CONTEXT.env.deployment = {id, requested, fellBack}` and shows one
  warning toast on a fallback. Definitions never reach the browser.
- **Links and caches.** An exported or shared session carries the served
  `deployment`. A hash link or a cold restore from storage that names another
  deployment is re-submitted once as a POST so the server can serve it; the
  `requested` echo stops it looping on a name the server refused, and a cached
  session older than the 30-minute restore window is dropped instead of
  re-submitted. The deployment cache key gets a `~dp-<id>` suffix for named
  deployments (base keys are unchanged), so their browser state stays apart.
- **Browser storage is one origin.** Deployments sharing an origin share one
  browser security principal: any script any of them loads can read all of the
  origin's storage. Core keeps decisions and data from *following* the user
  across deployments — consents, remembered providers, option preferences,
  drafts, viewport/shader snapshots and pending IO writes are scoped by the
  deployment key — but that is not isolation from hostile code. For hard
  isolation give each deployment its own origin (subdomain).
- **Composing.** `$layers` takes any `npm run up` selector (fragments, presets,
  files). Each deployment is composed on its own with full conflict detection,
  its inline keys go on top. Boot-only `core.server` config those layers need
  (a data fragment's `staticRoots`) is hoisted to the base, since it is
  process-wide anyway: arrays union, a disagreement is a conflict. Hoisting
  `staticRoots`, `media`, `security` or `logging` widens it to every deployment,
  and the composer says so as a `deployment-widened` warning. `$layers`
  needs the composer — a raw env file served without `npm run up` ignores it.
  Implementation: `server/templates/javascript/deployments.js` (mirrored in
  `server/php/inc/core.php`), `composeDeployments` in
  `server/utils/node/env-compose.mjs`.

### Deployment cache key (`core.client.<active>.cacheKey`)

Browsers scope storage by **origin**, and one origin routinely serves several
deployments — every env file you run on `localhost`. Without an identity, the
state one deployment leaves behind is picked up by the next: a stale session
replays with data references the new deployment cannot resolve, and plugins the
new env never shipped auto-load from the previous one's cookie.

```jsonc
"core": {
    "client": {
        "localhost": { "cacheKey": "dev-dicom" }
    }
}
```

- **Production:** pin it once and never change it — the key stays stable across
  unrelated config edits, so users keep their session and preferences.
- **Development:** give each env file its own key, and switching `XOPAT_ENV`
  flushes the previous one's boot state. Or leave it unset: the key is then
  derived from the configuration that decides whether a session's data
  references still resolve (domain/path/name/version, `active_client`,
  `slide_protocols`, the default protocols, the legacy `image_group_*` /
  `data_group_*` fields, and the shipped plugin/module ids). Cosmetic settings —
  themes, UI flags, viewport defaults — never participate.

What the key scopes: the boot session caches (`xoSessionCache`,
`__xopat_session__`), the plugin-autoload cookie (`_plugins.<key>`), the
persistent IO outbox (an op is replayed only under the deployment that made it),
and every `kv:*` value read through a `deploymentScoped()` handle — option
preferences (`getOption`/`setOption`), chat and scripting consents, the
remembered chat provider, questionnaire drafts, the viewport cache and shader
snapshots. Plain `kv:*` handles (layout, keymap, other cosmetic preferences) stay
keyed by owner only. Implementation: `src/classes/app/deployment-key.ts`,
`IOKVHandle.deploymentScoped()`.

**The key does not see per-element config.** It fingerprints `core.client` (domain,
path, protocols, …) plus the *ids* of the shipped plugins and modules — not their
`plugins.<id>` / `modules.<id>` blocks, because those records also carry
include.json fields that churn on every release. Two env files that differ only in
element config therefore share a key: measured today,
`env.fileserver.json` and `env.webtiff.json` (same client block, same ids, different
`protocolBaseUrl`). Give such files an explicit `cacheKey`.

`setup.bypassCache: true` is the switch for the boot session cache, and
`setup.bypassCacheLoadTime: true` a narrower one — it skips the restore on a *cold*
load (no session of its own) while still evicting and saving. Neither is reachable
from `client.io.bindings`: those flows run before the storage pipeline exists, so
`client.io.bindings` does not reach them (binding `core`'s `kv:cache` to
`memory` still leaves the boot path writing `localStorage`). Note that
bypassing suppresses *restoring and saving* only; an entry belonging to a
different deployment is still evicted. See `src/IO_PIPELINE.md` →
*Bootstrap exception*.

`client.sessionCacheKey` and `setup.sessionCacheKey` are accepted as deprecated
aliases.

### Serving slides from the viewer itself (`core.server.media`)

A deployment whose data lives inside the repository can serve it without a second
process:

```jsonc
"core": { "server": { "media": {
  "roots": ["test/fixtures/data"],
  "extensions": [".tif", ".tiff", ".json", ".geojson", ".pbf", ".png", ".dzi"]
}}}
```

This is what makes `npm run up:dev -- webtiff` self-sufficient after
`npm run fixtures:fetch`. It is a **separate opt-in from `staticRoots`** and is
off wherever it is not declared: `staticRoots` marks client assets, answered with
one buffered read and a `200`, while `media` streams and honours `Range`, which a
client-side TIFF decoder requires and which is more capability than an asset
directory has. Bounds (`maxRangeBytes`, `maxConcurrentStreams`) and the full rule
set are in [`server/README.md`](../server/README.md) § *Serving static files*.

A media root may not escape the application root, so scans stored elsewhere still
go through `npm run fixtures:serve`
(`server/utils/node/slide-fileserver.mjs`, `XOPAT_SLIDE_ROOT`), with
`TIFF_FILESERVER` pointed at it. In production, front bulk media with a reverse
proxy and leave `media` undeclared.

### Slide-protocol registry
The `core.client.<active_client>` block declares which image servers the viewer
talks to via the named **slide-protocol registry**:

```json
"slide_protocols": {
    "wsi_service": "`http://localhost:8080/v3/slides/info?slide_id=${data}`"
},
"default_background_protocol":    "wsi_service",
"default_visualization_protocol": "wsi_service"
```

Each entry is a backtick template with `data` (scalar DataID) in scope; the
server URL is embedded directly in the template. Names declared here can be
referenced safely from a session config via `BackgroundItem.protocol` /
`DataOverride.protocol` — including in secure mode, because the lookup is a
name, not an `eval` of user input. Plugins may add additional entries (URL
templates **or** factory protocols that build a `TileSource` directly) at
runtime via `window.SLIDE_PROTOCOLS.register(...)` — see the dicom plugin for
a factory-protocol reference.

The legacy `image_group_server` + `image_group_protocol` + `data_group_server`
+ `data_group_protocol` fields are still accepted and auto-synthesized at
boot into deprecated `__legacy_bg` / `__legacy_viz` registry entries (with a
one-shot deprecation warning). Plan to migrate new deployments to the new
shape; the legacy fields will be removed in a follow-up major.

### Plugin selection mode
The active client block carries a `pluginSelectionMode` knob (default `"all"`)
that decides which plugins the server ships to the client:

```json
"core": {
    "active_client": "localhost",
    "client": {
        "localhost": {
            "pluginSelectionMode": "available"
        }
    }
}
```

- `"all"` — every discovered plugin without `enabled: false` is shipped.
- `"whitelist"` — only plugins explicitly opted in by this env via
  `plugins.<id>.enabled = true` are shipped. A plugin's own `enabled: true`
  in `include.json` does NOT whitelist it; only the deployment ENV does.
  ``permaLoad`` does **not** opt a plugin in: an ENV block must set
  `enabled: true` explicitly, `permaLoad` only forces loading of a plugin that
  is already shipped. See `server/README.md` § *Plugin selection mode*.
- `"available"` — like `"all"`, plus each plugin OR module may declare
  a single `requiredConfig: ["dot.path", ...]` array in its
  `include.json`. Each path is resolved against TWO deployment-owned
  sources; a path is satisfied when EITHER carries a non-empty value:
    1. `plugins[<id>]` / `modules[<id>]` block in env.json (the public
       per-element block).
    2. `core.server.secure.plugins[<id>]` / `core.server.secure.modules[<id>]`
       (the server-only block, never shipped to the browser — natural
       home for secret-adjacent values).
  **Include.json defaults are not consulted**; only what this env
  explicitly sets in one of the two buckets satisfies the gate.
  Plugins whose required module is dropped get the existing missing-dep
  error, which is the intended UX when an upstream isn't configured.
  The plugin author lists *what* keys must exist; this env decides
  *where* each value lives based on sensitivity.

  Concrete shape for a deployment that wants DICOM and a chat plugin to
  be available, mixing both buckets according to sensitivity:

  ```json
  {
      "core": {
          "client": { "<env>": { "pluginSelectionMode": "available" } },
          "server": {
              "secure": {
                  "proxies": {
                      "openai": {
                          "baseUrl": "https://api.openai.com",
                          "headers": { "Authorization": "Bearer <% OPENAI_KEY %>" },
                          // An alias that injects a credential must say who may
                          // spend it. Session + CSRF is not authorization — both
                          // are handed to any anonymous page load. Either name
                          // verifiers, or declare it public with
                          // `{"enabled": false}` and mean it. Omitting the block
                          // is refused (500).
                          "auth": {
                              "enabled": true,
                              "verifiers": ["jwt"],
                              "mode": "all",
                              "jwt": { "forward": false }
                          }
                      }
                  },
                  "plugins": {
                      "chat-chatgpt": { "proxyAlias": "openai" }
                  }
              }
          }
      },
      "plugins": {
          "dicom": { "serviceUrl": "https://my-pacs/dicom-web" }
      }
  }
  ```

  Both `dicom.requiredConfig` (`["serviceUrl"]`) and
  `chat-chatgpt.requiredConfig` (`["proxyAlias"]`) are satisfied — the
  former by the public `plugins.dicom.serviceUrl` entry, the latter by
  `core.server.secure.plugins.chat-chatgpt.proxyAlias`. The gate doesn't
  care which bucket carried each value, only that something did.

See `server/README.md` for the full reference and `plugins/README.md` for
the `requiredConfig` field semantics.

### Server-side login (`core.server.secure.rpcVerifiers`)

Server-side RPC authentication is configured per **auth context** under
`core.server.secure.rpcVerifiers`. The viewer's **main** context — the one a
plugin means when it leaves `authContext` unset — may be keyed **`"default"`,
`"core"` or `""`; all three are the same context**. `"default"` is the
conventional spelling:

```jsonc
"rpcVerifiers": {
  "default": { "verifiers": { "jwt": { "secretEnv": "<% XOPAT_JWT_SECRET %>" } }, "mode": "all" }
}
```

A deployment that configures nothing here still works — auth is opt-in. Named
sub-contexts (anything other than the three main spellings) are matched exactly
and refused when unconfigured. Full rules, verifier names and the decision matrix:
[`server/node/README.md`](../server/node/README.md) § *Configuring RPC verifiers*,
and [`src/AUTH.md`](../src/AUTH.md) for the client half.

### Logging, and shipping it somewhere

Two blocks, one model. Verbosity is per channel on both sides, and both are
**deployment** configuration — a session, a URL param or an embedding app can
never raise a level or unlock payload logging.

```jsonc
"core": {
  "server": {
    "logging": {
      "channels": { "module.vercel-ai-chat-sdk:transcript": "trace" },
      "allowSensitive": true,                      // message content; PHI on real data
      "redact": { "maxStringLength": 200000 },     // else long replies/script results are cut
      "sinks": {
        "stream": [{
          "file": "/var/log/xopat/chat-transcript.ndjson",
          "channels": ["module.vercel-ai-chat-sdk:transcript"],
          "minLevel": "trace",
          "includeSensitive": true,                // a SECOND opt-in: payloads leave the box
          "attachments": true                      // images beside the transcript
        }]
      },
      "client": { "ingest": true }                 // accept the browser's records too
    }
  },
  "client": {
    "logging": {
      "level": "warn",
      "channels": { "module.vercel-ai-chat-sdk": "debug" },
      "forward": { "enabled": true, "minLevel": "warn" }
    }
  }
}
```

That is the "keep the chat conversation in local files" recipe: one NDJSON line
per message plus a `chat-transcript.files/` directory of attachments. Turn it off
again afterwards — those files are patient data.

**To reconstruct whole sessions** (a pilot run), add the browser's timeline and
the regions the foundation model reviewed to the same file:
`client: { ingest: true }`, `channels` also carrying `"client:session": "info"`
and `"module.vercel-ai-chat-sdk:vision": "trace"`, both `"client"` and the vision
channel in the destination's channel list, and
`client.logging.forward.minLevel: "info"`. You then get session start, which
slides were opened, auth, warnings and the conversation interleaved by
timestamp — grouped by `clientSession` (one per page load) and joined to the
chat by a hashed `principal`. Full recipe: *reconstruct a pilot session* in
[`server/LOGGING.md`](../server/LOGGING.md). For the far noisier "exactly
what the model was sent" dump, name `module.vercel-ai-chat-sdk:llm:full`
instead; it repeats the whole conversation every turn. Full specs:
[`server/LOGGING.md`](../server/LOGGING.md) and [`src/LOGGING.md`](../src/LOGGING.md).

### Environmental variables
You can use custom environment variables as a string values like this: ``<% ENV_VAR_NAME %>``.
If ``X=3`` then `"watch <%X%>"` will result in `"watch 3"`. The pattern used is
> ``<%\s*[a-zA-Z_][a-zA-Z0-9_]*\s*%>``

which basically says
 - start with `<%`
 - continue with any whitespace including newlines `\s*`
 - allowed a single word, name of variable, that does not start with a number: `[a-zA-Z_][a-zA-Z0-9_]*`
 - and backwards
