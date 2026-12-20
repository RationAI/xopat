# HTTP Client & Proxy – Developer Guide

This document explains:

1. How to use the **HttpClient** in the viewer.
2. How to configure and use the **generic proxy** on the server.
3. How **authentication** between client ↔ proxy ↔ upstream is wired.

It’s written so you can drop it into your repo as `README-http-client-proxy.md`.

`HttpClient` is one of a family: the WebSocket sibling `SocketClient` and the
server-side `XOPAT_SERVER.http()` / `XOPAT_SERVER.socket()` share its options and
vocabulary. See [`TRANSPORT.md`](TRANSPORT.md).

---

## 0. From a plugin or module — start here

An element does not build its client by hand. It **declares** its upstream in
`include.json` (a deployment overrides it in `ENV.plugins.<id>` /
`ENV.modules.<id>`), next to the auth context it uses:

```jsonc
{
  "authMode": "oidc",            // anything but "none": this element needs a login
  "authContext": "my-service",   // which context; default "core"
  "upstreams": {
    "default":   { "proxy": "my-alias", "baseURL": "/api/v1", "timeoutMs": 30000, "maxRetries": 3 },
    "artifacts": { "proxy": "my-alias", "baseURL": "/artifacts",
                   "auth": { "contextId": "other", "required": false } }
  }
}
```

and asks for it:

```js
const items = await this.httpClient().request("items");           // the "default" entry
const blob  = await this.httpClient("artifacts").fetchRaw("7");
```

`this.httpClient(name)` binds the client to the element's auth context, declares
that context to the auth broker (the `requireAuthContext()` call you no longer
write), and caches the instance per name.

| Entry field | Meaning |
|---|---|
| `proxy`, `baseURL`, `timeoutMs`, `maxRetries` | As in §2 |
| `maxMessageBytes` | Sockets only (below); ignored by `httpClient()` |
| `auth.contextId` | Default: the element's `authContext` |
| `auth.required` | Default: whether `authMode` demands a login |
| `auth.refreshOnStatuses` | As in §2 |

Rules:

- **Static meta only.** The map is read with `getStaticMeta("upstreams")`, never
  `getOption` — where a credential is sent must not be settable by a session
  bundle (AGENTS.md §7).
- **No credential shape in meta.** `auth.types` and handlers are not accepted;
  the auth module owning the context decides them per request. Unknown fields
  are dropped with one warning.
- **Overrides** — `this.httpClient(name, {baseURL, proxy, timeoutMs, maxRetries})`
  — build a new, uncached client for the same entry. Destination and limits
  only: auth always comes from the declaration.
- A name that is not declared throws, naming the element. For an upstream that
  is not declared anywhere, construct `new HttpClient(...)` yourself.

**The same entry serves a WebSocket**: `this.socketClient(name)` returns a
`SocketClient` with the same destination and auth binding
([`TRANSPORT.md`](TRANSPORT.md) §3).

Outside an element, `HttpClient.forContext(contextId, options)` (and
`SocketClient.forContext`) does the two steps — bind to the context, declare it
— in one call. `new HttpClient(options)` remains for everything else.

`npm run net-audit` fails the build on a native `fetch` / `XMLHttpRequest` /
`new WebSocket` outside these clients — see §11.

---

## 1. HttpClient overview

`HttpClient` is the standard way to make HTTP requests from the viewer code.

It supports:

- Normal requests to **absolute** or **relative** URLs.
- Requests via a **server-side proxy** (to hide API keys).
- **Pluggable auth handlers** (JWT, basic, …) that add headers based on secrets stored in `XOpatUser`.
- Automatic **CSRF** header injection for proxied requests.

Typical usage:

- Construct a client:

  const client = new HttpClient({
  baseURL: "/api",
  auth: {
  contextId: "core",
  required: true,
  },
  });

- Send a request:

  const result = await client.request("user/info", {
  method: "GET",
  });

---

## 2. HttpClient constructor options

You create a client like:

    const client = new HttpClient(options);

Available options:

- `baseURL` (string, optional)  
  Prefix added in front of `path` you pass to `.request()`.  
  If `path` is relative, the final URL is `baseURL + "/" + path`.

- `proxy` (string, optional)  
  Name of the server proxy alias (e.g. `"openai"`, `"cerit"`). When set:
    - All requests go through `/proxy/<alias>/<path>`.
    - CSRF header is added automatically.

- `auth` (object, optional)  
  Controls how auth headers are added from secrets:

  {
  contextId: "openai",     // which XOpatUser context to read secrets from
  types: undefined,        // omit: resolved from the context at request time
  handlers: {},            // custom handlers (rarely needed)
  refreshOn401: true,      // whether to trigger secret refresh on authn failure
  refreshOnStatuses: undefined, // which statuses that means; defaults to [401]
  required: false,         // warn when no secret is found; also defaults awaitContext
  awaitContext: undefined, // wait for the context to authenticate; defaults to `required`
  awaitContextTimeoutMs: 8000,
  }

    - `contextId`  
      The context under which secrets are stored in `XOpatUser`.  
      This must match what your OIDC client uses, e.g. `"openai"`, `"cerit-io"`.

    - `types`  
      List of auth types to apply, in order. For each type:
        - The client looks up a secret via `XOpatUser.getSecret(type, contextId)`.
        - If found, it runs the corresponding handler to get headers.

      **Just omit it when you pass a `contextId`.** Types are resolved at *request*
      time from `APPLICATION_CONTEXT.auth.getSecretTypes(contextId)`, so the auth
      module owning the context decides (`secretTypes`) and a client constructed
      before that context was configured still follows it. `["jwt"]` remains the
      fallback for a context nobody has configured. Pass an explicit list only to
      override the owning module. Note these are *client* secret types — the
      **server** verifier names (`jwt`, `oidc`, `saml`, …) are a separate namespace,
      linked only by `contextId`.

    - `handlers`  
      Optional map of custom auth handlers. By default, `HttpClient` has global auth handlers registered (e.g. `"jwt"`). You can override or extend them.

    - `refreshOn401`  
      If `true`, and a request returns 401, the client will fire a `requestSecretUpdate` event so other code (e.g. OIDC auth client) can refresh the token. The refresh rejects immediately when no auth module listens for `secret-needs-update` on that context, instead of sitting on a 20 s timer.

      The 401 is first reported to `XOpatUser.reportSecretRejected` with the credential that was attached, and a subsequent OK calls `reportSecretAccepted`. That pair is what bounds the case a refresh budget cannot: a provider that keeps issuing fresh tokens the server keeps refusing. After `MAX_REFRESH_FAILURES` distinct rejected credentials the context is handed to the interactive-recovery gate and further refreshes are refused. See `src/AUTH.md` → "…and refreshes that SUCCEED are bounded too".

      A request that carried **no credential at all** is not treated as "already superseded": the client asks the provider for every type the context declares. A context that lost its secret (an identity swap drops them — see `src/AUTH.md`) or never received one can therefore recover, instead of retrying bare forever. `XOpatUser.requestSecretUpdate` is budgeted per secret, so a provider that cannot deliver is asked twice, not once per request.

    - `refreshOnStatuses`  
      Which HTTP statuses count as an authn failure for that refresh. **Default `[401]`**; `refreshOn401: false` still disables the mechanism whatever this lists.

      Widen it only for an upstream that reports a *missing* credential with something else. FastAPI's `HTTPBearer` is the case in the tree: it answers **403** when the `Authorization` header is absent and 401 only once the header is present and rejected — so `modules/empaia-workbench` passes `refreshOnStatuses: [401, 403]`, without which a context whose token went missing is served 403s that nothing retries and the session stays dead. Keep the list narrow: a listed status spends an identity-provider round trip per failing burst, so it must mean "your credential is wrong or missing", never "you are authenticated but not allowed".

      A 401 that is an xOpat **session** error (`RPC_NO_SESSION` / `RPC_BAD_CSRF`, or a "missing or invalid session" body) never reaches this path at all — it is routed to `XOpatSessionRecovery`, because refreshing an identity-provider token cannot revive a dead server session. That detection applies to any **same-origin** target, not just proxied ones: `/__rpc/...` calls travel on clients built with a bare `baseURL` and no proxy alias.

    - `required`  
      If `true` and no secret was found, `_authHeaders` warns **once per context** (proxied or not):
      > XOpatRemoteEndpoint: auth.required=true but no secret is available for context 'core'…

      It also turns on `awaitContext` by default.

    - `awaitContext` / `awaitContextTimeoutMs`  
      Before issuing a request for which no secret exists yet, wait (bounded) for the
      auth context to finish authenticating — `APPLICATION_CONTEXT.auth.whenContextSettled`.
      This is what stops the boot request burst from racing an asynchronous login
      (OIDC redirect return, silent renew) and 401-ing. The wait is resolved *before*
      the request timeout is armed, honours the caller's `AbortSignal`, and never
      throws: if it fails the request is sent unauthenticated so the upstream's own
      401 (with its diagnostics) is what surfaces. Complementary to `refreshOn401`,
      which covers *expiry* rather than *not-logged-in-yet*.

      **Set it to `false` on any client an auth broker itself uses to obtain a
      credential for the same context** — it would otherwise wait on its own work.
      See `src/AUTH.md` → "Waiting for a context to settle".

- `timeoutMs` (number, optional, default `30000`)
  Per-request timeout in milliseconds. Implemented via `AbortController` in `HttpClient.request`.

- `maxRetries` (number, optional, default `3`)
  Number of automatic retries on `429` and `5xx` responses. Set to `0` to disable retries.

  The status is only a **heuristic**, and an error body may overrule it. A JSON
  error payload carrying `"retriable": false` is never replayed, at any status;
  `"retriable": true` is always replayed. This exists because our own RPC layer
  answers `500` for every handler throw, so the status cannot distinguish an
  overloaded gateway from an upstream `401` relayed through it — the server-side
  thrower sets the flag (see `server/node/README.md`, the error-contract table).
  Absent the flag: `429` retries, `5xx` retries except `504` + `code:
  "RPC_TIMEOUT"`, everything else does not.

  Retries back off exponentially (1 s, 2 s, 4 s, capped at 8 s). A `429` / `503`
  from **our own origin** carrying `Retry-After` (seconds or an HTTP-date)
  stretches the wait to at least that value; a `Retry-After` above 30 s is not
  retried at all — the server said "not within this request". Our server sends
  it with `RPC_VERIFIER_UNAVAILABLE` when a verifier's backend is down. A
  cross-origin `Retry-After` is ignored, like a cross-origin `retriable`.

---

## 3. Making requests

Call:

    const result = await client.request(path, options);

Where:

- `path` (string)  
  Path relative to `baseURL` (if set). For proxy mode, this is the path after `/proxy/<alias>/`.
  A relative path must stay under `baseURL`: one whose dot segments (`..`, `%2e%2e`) resolve
  outside it throws instead of carrying this client's credentials to another route or proxy alias.
  `HTTPError` messages show the URL without query string, fragment or userinfo; read
  `error.response.url` for the exact one.

- `options` (object)

  {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", // default "GET"
  headers: { ... },      // extra headers
  body: any,             // object/string → sent as JSON (application/json);
                         // FormData, Blob/File, URLSearchParams, ArrayBuffer, typed arrays → sent as-is,
                         // no Content-Type set (browser picks it, e.g. multipart boundary).
                         // A caller-supplied Content-Type header always wins.
  query: { ... },        // optional query string object — appended via URLSearchParams; arrays become repeated keys
  expect: "json" | "text" | "bytes" | "auto", // default "auto" — drives response parsing
  }

`expect` in detail:

- `"json"` — `res.json()`. A body that does not parse throws an `HTTPError` (not a
  bare `SyntaxError`), so it surfaces immediately instead of being replayed by the
  retry arm.
- `"text"` — `res.text()`, verbatim.
- `"bytes"` — `res.arrayBuffer()`. Use it for anything binary: reading bytes as text
  corrupts them irreversibly.
- `"auto"` (default) — a JSON content-type parses as JSON; otherwise the body is
  read once, parsed as JSON opportunistically, and returned as **text** when that
  fails. An empty body returns `{}`.

  **An HTML document is refused, never returned.** If the content-type is
  `text/html` / `application/xhtml+xml`, or the body sniffs as `<!doctype html` /
  `<html`, the call throws an `HTTPError` carrying a capped excerpt. What answers
  `text/html` to an API call is an intermediary — a proxy error page, a captive
  portal, a WAF block, a login redirect — and returning that markup as "the
  result" hands third-party-authored HTML to a caller that may render or
  interpolate it (AGENTS.md §7). Use `expect: "text"` for an endpoint that
  genuinely serves documents.

Failed responses (non-2xx) have at most 16 KiB of their body read into
`HTTPError.textData`; longer bodies are suffixed `… [truncated]`. A server's
`{"retriable": …}` verdict is honoured only from **our own origin** — a
cross-origin upstream cannot dictate this client's retry policy.

### Scheduling priority

`priority` (on `request()`, `fetchRaw()` and the buffered server-RPC call options) decides
whether a request goes through `APPLICATION_CONTEXT.requestScheduler`, the
per-origin gate that keeps tile loading responsive. `stream()` and streaming RPCs
(`callServerStream`, `$stream`) do not take it and always bypass the scheduler.
`fetchRaw()` returns its slot when the response headers arrive, not when the body
has been read, so a large background download is not fully counted:

| `priority` | Scheduler | Concurrency per origin (idle / tiles loading) | Use for |
|---|---|---|---|
| `"high"`, `"normal"` (default) | bypassed | unbounded | tiles, anything on the hot path |
| `"interactive"` | own lane, behind urgent, ahead of bulk | admitted while the origin's total scheduled in-flight < 4 / 3 (`requestSchedulerInteractiveIdle` / `…Busy`) | work the user is waiting on that is not tiles — e.g. a report submit fanning out several inference RPCs |
| `"background-urgent"` | jumps the bulk queue, 1 reserved slot | bulk cap + 1 reserved (`requestSchedulerUrgentReserved`) | latency-critical background, e.g. dictation transcription |
| `"background"` | bulk | 2 / 0, starvation escape after 1500 ms (`requestSchedulerBgIdle` / `…BgBusy` / `…MaxStarveMs`) | prefetch, bulk metadata, LLM calls nobody waits on |

Interactive requests count toward the bulk cap (bulk yields to them), but not
toward urgent's capacity or bulk's starvation escape, so neither dictation nor
background freezes behind a long interactive call. A full interactive lane does
not hold back bulk queued behind it.
Inspect live occupancy with `APPLICATION_CONTEXT.requestScheduler.stats()`.

Example:

    const client = new HttpClient({
      baseURL: "/api",
    });

    const data = await client.request("items", {
      method: "GET",
      query: { page: 1, pageSize: 20 },
    });

    const created = await client.request("items", {
      method: "POST",
      body: { name: "New item" },   // will be sent as JSON
    });

---

## 4. Auth handlers in detail

### 4.1. Secrets in XOpatUser

`HttpClient` reads credentials from `XOpatUser` (not configurable):

- `XOpatUser.setSecret(secretValue, type, contextId)`
- `XOpatUser.getSecret(type, contextId)`

Typically, your OIDC auth client will:

- Log the user in.
- Store tokens in `XOpatUser` with `type = "jwt"` and `contextId = "openai"` (or similar).

### 4.2. Global auth handlers

`HttpClient` has a static registry of handlers, inherited from `XOpatRemoteEndpoint`:

- `HttpClient.registerAuthHandler("name", handlerFn)`
- `HttpClient.knowsSecretType("name")` — whether anything can turn that secret into headers

A handler has the form:

    async function myHandler({ secret, type, contextId, url, method }) {
      return {
        "Authorization": "Bearer " + secret,
      };
    }

Two handlers ship by default:

- **`"jwt"`** — takes the JWT secret from `XOpatUser`, adds `Authorization: Bearer <jwt>`.
- **`"basic"`** — takes a `{username, password}` secret and adds
  `Authorization: Basic base64(user:pass)`. It returns `{}` when no secret (or no
  `username`) is stored, so it is inert until something provides a credential.

Which types a request actually uses comes from the context, not from a hardcoded
list: `auth.types` if you passed it, else `APPLICATION_CONTEXT.auth.getSecretTypes(contextId)`,
else `["jwt"]`. A broker declares `secretTypes` when it configures its context —
`modules/basic-auth` declares `["basic"]` — and every consumer follows with no
code change.

> **Basic auth:** the handler is only half the story. A credential source must
> store the secret. Load `modules/basic-auth` for a per-user login prompt, or —
> preferably, when the credential is per-deployment rather than per-user — inject
> it server-side via `server.secure.proxies.<alias>.headers` so it never reaches
> the browser at all. See `modules/basic-auth/README.md`.

### 4.3. Auth flow inside `_authHeaders`

When a request is sent:

1. Cross-origin URLs (an absolute URL outside `baseURL`'s origin) drop **all** auth headers, with one warning per foreign origin.
2. If `awaitContext` is on and no secret exists yet, the client waits (bounded, abortable) for `APPLICATION_CONTEXT.auth.whenContextSettled(contextId)`.
3. `_authHeaders` iterates the resolved secret types (explicit `auth.types`, else `getSecretTypes(contextId)`, else `["jwt"]`). An explicitly **empty** `auth.types` means *no credential*: it is the only way to say so, and length is deliberately not part of that test — reading `[]` as "unset" sent the context's JWT to an endpoint that had asked for none.
4. For each type:
    - Looks up a secret `getSecret(type, contextId)`.
    - If found, calls the handler with `{ secret, type, contextId, url, method }`.
    - Merges the returned headers into the request.
5. If `required` is `true` and **no secret** was found for any type, one warning per context is logged and the request goes out unauthenticated.

The proxy/login enforcement is ultimately done server-side; the client just controls whether it *tries* to send tokens and warns if it can’t.

---

## 5. Proxy mode in HttpClient

You enable proxy mode by passing a `proxy` string:

    const client = new HttpClient({
      proxy: "cerit",
      baseURL: "/v1/chat/completions",
      auth: {
        contextId: "cerit-io",
        required: true,
      },
    });

Behavior in proxy mode:

- All requests are made to:

  /proxy/&lt;alias>/&lt;baseURL>/&lt;path>?...

  For example:

  /proxy/cerit/v1/chat/completions

  `baseURL` here is a **path**, not an origin: the alias already names the
  upstream server-side (`core.server.secure.proxies.&lt;alias>.baseUrl`). An
  absolute `baseURL` passed alongside a proxy is reduced to its path and warned
  about — it used to be concatenated as given, producing
  `/proxy/&lt;alias>/http://host:port/...`, a URL no server can answer. The
  trailing slash of a request path is forwarded as written, because upstreams
  distinguish `/v3/cases/` from `/v3/cases`.

- HttpClient automatically adds **CSRF** header if `window.XOPAT_CSRF_TOKEN` is available:

  X-XOPAT-CSRF: <token>

  If the token is missing, a warning is logged.

- It also adds **X-XOPAT-Session** if `window.XOPAT_SESSION_ID` is available.
  That global exists only under `core.server.security.cookielessSessions`,
  i.e. when the viewer is embedded in a third-party page and may have **no
  cookie jar at all** — third-party cookies blocked, or a `sandbox` iframe
  without `allow-same-origin`. The server then accepts the header in place of
  the session cookie (the CSRF check is unchanged, and the cookie still wins
  when both arrive). Outside that mode the global is absent and nothing extra
  is sent. See [Embedding the viewer in a third-party page](../server/README.md#embedding-the-viewer-in-a-third-party-page).

- Credentials mode is set appropriately (e.g. `credentials: "same-origin"`) so cookies and CSRF protection work as expected.

---

## 6. Server-side proxy basics

On the server, there is a generic `/proxy/<alias>/...` handler that:

1. Reads the viewer configuration (`core.CORE.server.secure.proxies`).
2. Finds the proxy config for `alias`.
3. Optionally runs **auth verifiers**.
4. Forwards the request to the configured `baseUrl` + `targetPath`.
5. Merges static `headers` (e.g. API keys) from the config.

### 6.1. Proxy configuration

In your server config (e.g. `config.json`):

    "server": {
      "secure": {
        "proxies": {
          "cerit": {
            "baseUrl": "https://llm.ai.e-infra.cz/v1/",
            "headers": {
              "Authorization": "Bearer <CERIT_API_KEY>"
            },
            "auth": {
              "enabled": true,
              "verifiers": ["jwt"],
              "mode": "all",
              "jwt": {
                "secret": "<% VIEWER_JWT_SECRET %>",
                "issuer": "https://login.example.com/",
                "audience": "xopat-viewer",
                "forward": false,
                "userClaimHeader": "x-user-sub"
              }
            }
          }
        }
      }
    }

Fields:

- `baseUrl`  
  The upstream base URL to forward to (e.g. CERIT, OpenAI, internal gateway).

- `headers`  
  Static headers always added to upstream requests (API keys, custom headers).

- `auth.enabled` (boolean)  
  Whether viewer-level auth should be enforced for this proxy.

- `auth.verifiers` (object map, or array of strings)  
  Which verifiers must run. Two accepted shapes:

      "verifiers": { "jwt": { "secret": "<% VIEWER_JWT_SECRET %>" } }   // preferred
      "verifiers": ["jwt"]                                              // shorthand

  The **map** form is preferred and is what the rest of the docs use: it is the
  only one that can carry per-verifier configuration. The **array** form is
  shorthand for "these verifiers, with empty config", and then the settings must
  come from the sibling block (`auth.jwt` below). Both are normalized identically
  on every backend — `getVerifierEntries` in `server/node/auth.js`.

  Note this is the **proxy** `auth` block. RPC uses a separate
  `server.secure.rpcVerifiers` section with the same two shapes — see
  [`AUTH.md`](AUTH.md).

- `auth.mode` (`"all"` or `"any"`)
    - `"all"`: all listed verifiers must pass.
    - `"any"`: at least one must pass.

- `auth.jwt` (object, optional)  
  Per-proxy JWT settings (see below).

---

## 7. Proxy auth verifiers

The server has a small framework for verifiers:

- Registry:

  registerProxyAuthVerifier("name", async ({ req, res, core, alias, proxyConfig, upstream }) => {
  // throw or return false to fail
  // mutate upstream.headers as needed
  return true;
  });

- Main function:

  await verifyProxyAuth(req, res, core, alias, proxyConfig, upstreamState);

`upstreamState` is:

    {
      headers: { ... },   // mutable headers object to send upstream
      targetPath: string, // e.g. "/v1/chat/completions"
    }

Verifiers can:

- Inspect the request (`req.headers`, `req.user`, etc.).
- Validate tokens or other credentials.
- Add or remove headers in `upstream.headers` before the request is sent to the upstream service.

If auth fails, `verifyProxyAuth` sends `401 Unauthorized` and the proxy stops.

---

## 8. JWT verifier (HS256)

> **Server support.** The JWT verifier described here runs as a **proxy** verifier
> on **both** the Node and PHP servers (the two implementations are kept at
> parity). **RPC** verifiers (§7's `rpcVerifiers`, used to gate `/__rpc/...`) are
> **Node-only** — the PHP server has no RPC endpoint, so on PHP, JWT applies to the
> proxy only. See [Generic Deployment → PHP server](../docs/web/generic_deployment.md).

There is a built-in `"jwt"` verifier that:

1. Extracts `Authorization: Bearer <token>` from the request.
2. Parses the JWT (header, payload, signature).
3. Verifies that:
    - `header.alg === "HS256"`, `header.typ === "JWT"`.
    - Signature matches using the configured secret.
    - `exp` has not passed, `nbf` (if present) is valid.
    - `iss` and `aud` match configured values (if set).

Configuration sources:

- Global: `core.CORE.server.auth.jwt`
- Per-proxy: `proxyConfig.auth.jwt` (overrides global)

Example JWT config:

    "server": {
      "auth": {
        "jwt": {
          "secret": "<% VIEWER_JWT_SECRET %>",
          "issuer": "https://login.example.com/",
          "audience": "xopat-viewer",
          "clockSkewSec": 60,
          "forward": false,
          "userClaimHeader": "x-user-sub"
        }
      }
    }

Per-proxy can override specific keys:

    "server": {
      "secure": {
        "proxies": {
          "cerit": {
            "auth": {
              "enabled": true,
              "verifiers": ["jwt"],
              "mode": "all",
              "jwt": {
                "forward": false,
                "userClaimHeader": "x-user-sub"
              }
            }
          }
        }
      }
    }

Behavior after verification:

- If valid, sets `req.user = payload` (decoded JWT claims).
- If `jwtCfg.forward !== true`, removes `Authorization` from `upstream.headers` so the upstream service does not see the viewer’s JWT.
- If `jwtCfg.userClaimHeader` is set and `payload.sub` exists, adds:

  upstream.headers[jwtCfg.userClaimHeader.toLowerCase()] = payload.sub;

Thus, the upstream can see the user identity via a custom header, but not the full JWT.

---

## 9. Client ⇄ Proxy auth alignment

To make everything coherent:

- For a proxy that **requires viewer auth**:
    - Set `auth.enabled: true` + `verifiers: ["jwt"]` on the server.
    - On the client, construct `HttpClient` with:
        - `proxy: "<alias>"`,
        - `auth.contextId` set to your auth context,
        - `auth.required: true`,
        - no `auth.types` — the module owning the context supplies them.

- For a proxy that uses **only API keys, no viewer auth**:
    - Set `auth.enabled: false` (or omit `auth`) on the server.
    - On the client, use:
        - `proxy: "<alias>"`,
        - `auth` either omitted or `required: false` and `types: []`.

This way:

- Server is the ultimate gatekeeper (rejects unauthenticated requests).
- Client only controls whether it *tries* to send auth headers and logs helpful warnings when misconfigured.

---

## 10. Summary

- Use `HttpClient` for all viewer-side HTTP.
- Use `proxy` when talking to external APIs (LLMs, cloud services) so secrets stay on the server.
- Configure `auth` in both:
    - viewer (what headers to send),
    - server (what verifiers to run and how to forward to upstream).
- The JWT verifier ensures that:
    - viewer tokens are valid,
    - upstream only sees what it needs (API keys + optional user ID header),
    - headers can be cleaned/reshaped per proxy.

With this setup, you have a **flexible, secure, and configurable** pipeline for LLMs and other external services that can evolve to support additional auth methods simply by registering new verifiers.

---

## 11. Vetting a library's networking

A library that talks to the network on its own is the usual way a native `fetch`
gets into the page. Before adding one (and before adding a `net-audit` allowlist
entry), go through this in order:

1. **Does it take a custom `fetch` / client?** Pass `HttpClient.createAdapter()`
   — a `fetch`-shaped function that routes each URL to the client owning it and
   everything else through the application's client. This is how `geotiff`,
   `webtiff` and the flex renderer are wired. No allowlist entry needed.
2. **Can xOpat fetch and hand over the bytes?** Fetch with a client, give the
   library an `ArrayBuffer` / `Blob` / parsed object. Same for a **worker**: a
   worker has no `HttpClient`, so the main thread fetches and transfers.
3. **Is everything it loads a same-origin static asset** (its own `.wasm`, a
   worker script) — `GET`, no credential, no data sent? That is an allowlist
   entry of the "static asset" class.
4. **Otherwise it does not ship as is.** Wrap it server-side
   (`XOPAT_SERVER.http()`), ask upstream for an injectable transport
   ([`UPSTREAM.md`](../UPSTREAM.md)), or pick another library.

| What the library does | Verdict |
|---|---|
| Accepts a `fetch` option | Use it with `createAdapter()` |
| Fetches only its own assets from the viewer's origin | Allowlist, class "static asset" |
| Is the identity-provider client that *obtains* the credential | Allowlist — it cannot depend on what it issues |
| Opens `new WebSocket` itself | Not in the browser. Server-side, hand it `XOPAT_SERVER.socket.webSocketConstructor()` |
| Calls a fixed third-party host (telemetry, CDN lookups, license checks) | Refuse, or disable that feature |
| Fetches a URL taken from user data, with no hook | Refuse — route the data through a client first |

The audit (`server/utils/grunt/tasks/net-audit.js`) has two rule sets: browser
code may not use `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`,
`sendBeacon` or `axios`; server code (`*.server.*`, an element's `server/`
directory, `server/node/`) may not use the global `fetch` or `WebSocket`, which
skip the SSRF guard. Every allowlist entry carries its reason, printed when the
audit fails.
