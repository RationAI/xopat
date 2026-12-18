# Transport: HTTP and WebSocket clients, browser and server

xOpat has four outbound clients and one inbound socket surface. They share one
vocabulary, so code that knows one knows the others:

| | Browser | Server (`*.server.*`) |
|---|---|---|
| **HTTP** | `HttpClient` — [`HTTP_CLIENT.md`](HTTP_CLIENT.md) | `XOPAT_SERVER.http(options)` |
| **WebSocket** | `SocketClient` | `XOPAT_SERVER.socket(options)` |
| **Inbound socket** | — | `serverApi.registerSocketRoute(name, handler, policy)` |

Ambient types for all of it: [`src/types/transport.d.ts`](types/transport.d.ts).

**The rule** (AGENTS.md §4): never call the platform `fetch`, `XMLHttpRequest`
or `new WebSocket(...)` for an upstream. In the browser they bypass auth, proxy
aliases and session handling; on the server they bypass the SSRF guard — and
Node's global `WebSocket` cannot be guarded at all.

Existing server code that calls `XOPAT_SERVER.safeFetch` / `safeRequest` directly
is fine and stays; `XOPAT_SERVER.http()` is what **new** code should use.

---

## 1. One vocabulary

| Concept | Meaning everywhere |
|---|---|
| `baseURL` | Absolute URL, or a path under the alias when `proxy` is set |
| `proxy` | An alias from `core.server.secure.proxies`. Browser: routes through `/proxy/<alias>`. Server: resolves the alias's `baseUrl` + operator headers directly (the server *is* the proxy) |
| `timeoutMs` | HTTP: per-request deadline. Socket: connect + handshake |
| `maxRetries` | HTTP: retries of a retriable failure. Socket: reconnect attempts |
| `resolveUrl(path)` | Joins under `baseURL`; a path that escapes it through dot segments throws `outside baseURL` |
| Errors | `HTTPError` / `SocketError`, both with `statusCode` and `retriable` |

A capability one side cannot have is **absent** there, never renamed: the server
clients have no `auth.contextId` (there is no logged-in user in a server
process — pass `auth.headers`), the browser `SocketClient` has no `headers`
option (a browser cannot set them).

---

## 2. `SocketChannel`

Every socket — opened by the browser, opened by the server, or handed to a
socket route — is the same object, built by `src/classes/transport-core.ts`
(the browser bundles that file; the server loads the very same source).

```ts
const channel = await APPLICATION_CONTEXT.socketClient.connect("/__socket/module/my-module/live");

channel.sendJson({ hello: "world" });
channel.send(new Uint8Array([1, 2, 3]));

for await (const message of channel.messages()) {      // {type:"text"|"binary", data}
    if (message.type === "text" && message.data === "done") break;   // leaving the loop closes
}
const { code, reason } = await channel.closed;          // never rejects
```

| Member | Behaviour |
|---|---|
| `id` | Server-assigned once the handshake completes |
| `state` | `"open" \| "reconnecting" \| "closing" \| "closed"` |
| `send(data)` / `sendJson(value)` | Throws `SocketError` when not open or over `maxMessageBytes` |
| `messages()` | Every message in order. **One consumer.** Finishing or `break`ing closes the channel. An abnormal close throws `SocketError`; a clean one (1000/1001) just ends the loop |
| `json()` | Text frames parsed as JSON. A malformed or binary frame **throws** — it is never skipped |
| `close(code?, reason?)` | Idempotent |
| `closed` | Promise of `{code, reason}`, however the socket ended |
| `bufferedAmount` | Bytes queued and not yet on the wire — check it before sending bulk data |

**Backpressure.** Unread messages are bounded (8 × `maxMessageBytes`). On the
server the peer is paused while nobody reads; a browser cannot pause, so an
unread queue that overflows closes the channel `4413`. Consume what you open.

### Close codes

A refusal that would have been an HTTP status closes with **`4000 + status`**, and
`SocketError.statusCode` maps it back, so sockets are handled like requests.

| Close code | `statusCode` | Meaning |
|---|---|---|
| 1000, 1001 | 0 | Clean close / going away — not an error |
| 4401 | 401 | No session, or credentials refused (`reason` says which) |
| 4403 | 403 | Bad CSRF, capability denied, deployment not bound |
| 4408 | 408 | Idle timeout, or no hello within the handshake deadline |
| 4413 / 1009 | 413 | Message too large, or unread queue overflow |
| 4429 | 429 | Route or alias at capacity |
| 4503 / 1012 / 1013 | 503 | Unavailable / restarting (a hot-reloaded route and a shutting-down server close `1012`, so `reconnect: true` reaches another worker) |
| 1006 | 502 | Died without a close frame (network) |
| 1011 / other | 500 | Handler threw |

`retriable` is true for 408 / 429 / 502 / 503 / 504.

### Reconnect

Off by default: a drop ends `messages()` with a `SocketError`. Opt in per connect:

```ts
const channel = await client.connect(path, { reconnect: true });          // client's maxRetries
const channel = await client.connect(path, { reconnect: { maxRetries: 5, backoffMs: 500 } });
```

A retriable drop then moves the channel to `"reconnecting"`, and **the same
iteration resumes** once it is back (with a new `id`). Messages the peer sent in
between are lost — the protocol on top must tolerate that or resynchronize.
`send` throws while reconnecting. In the browser, dialling waits while
`APPLICATION_CONTEXT.networkStatus` reports offline.

---

## 3. Browser: `SocketClient`

Same options as `HttpClient` (`baseURL`, `proxy`, `auth`), same base class, so
proxy composition, auth handlers and credential refresh are shared.

```ts
// The viewer's own origin — element socket routes.
const channel = await APPLICATION_CONTEXT.socketClient.connect("/__socket/module/my-module/live");

// From an element, for one of its own routes:
const channel = await this.openServerSocket("live", { signal });
const channel = await this.server().$socket.live({ signal });

// A third-party socket, through a proxy alias that opted in (§5) — from an element,
// declared once in its `upstreams` static meta (the entry `httpClient()` reads too):
const channel = await this.socketClient("live").connect("/v1/stream", { query: { lang: "cs" } });

// …or outside an element:
const upstream = SocketClient.forContext("core", { proxy: "realtime" });
```

`this.socketClient(name)` and `SocketClient.forContext(contextId, options)` are
the socket twins of `this.httpClient(name)` / `HttpClient.forContext`: same
`upstreams` entry, same auth binding, the context declared to the auth broker
for you. See [`HTTP_CLIENT.md`](HTTP_CLIENT.md) §0. `maxMessageBytes` is the one
entry field only sockets read.

> **A proxied socket needs the server's consent.** An `upstreams` entry cannot
> switch on WebSocket forwarding: the alias must set `websocket` in the server
> config (§5). A browser is not told why an upgrade was refused, so an alias
> without it surfaces as a plain `SocketError` with `statusCode: 502` — check
> the alias before debugging the element.

### How it authenticates

A browser cannot put a header on a WebSocket, so the credentials travel in the
**first frame**:

1. **Upgrade.** The session cookie rides along as on any same-site request. The
   server checks the `Origin` here and refuses with a plain HTTP status before a
   socket exists. One exception: a missing session (outside cookieless mode) is
   accepted and closed `4401 RPC_NO_SESSION`, because a browser cannot read the
   status of a failed upgrade and this is the verdict it must act on.
2. **Hello.** The client sends
   `{type:"xopat.hello", csrf, session?, deployment?, contextId?, auth?:{headers}}`
   — the CSRF token, the cookieless session id when the frame has no cookie jar,
   and whatever the auth handlers produced (e.g. `Authorization: Bearer …`).
   A hello may carry only **`authorization`** plus the header names an operator
   lists in `core.server.secure.socketHelloHeaders`. Any other name closes the
   socket `4403 SOCKET_HELLO_HEADER_NOT_ALLOWED`, with a server warning naming the
   header and a browser console error — never a silent drop. The reason: the
   hello is laid over the upgrade request a verifier reads, and a fronting proxy
   never sees the frame, so an identity header the proxy asserts
   (`x-auth-request-user`, `x-remote-user`, …) could otherwise be forged. List a
   name only if a verifier checks it cryptographically. Allowed hello headers
   override the upgrade's (as an explicit `fetch` header does), so a cached
   `Authorization: Basic` the browser adds to the upgrade does not shadow the
   Bearer.
3. **Ready.** The server answers `{type:"xopat.ready", id}`; only then does
   `connect()` resolve. A refusal closes with `4000 + status` instead, and
   `connect()` rejects with the matching `SocketError`.

Nothing secret is ever placed in the URL or the subprotocol — both end up in
access logs. The `deployment` id does ride in the query (it is a name, and the
server needs it before the socket exists).

A `4401` for a refused *credential* triggers one refresh (`requestSecretUpdate`)
and one reconnect, exactly like `HttpClient` on a 401. A `4401` for a dead
*xOpat session* (`RPC_NO_SESSION` / `RPC_BAD_CSRF`) goes to session recovery
instead — a new token cannot revive a session.

**Other origins get a bare socket.** There is no hello against a server that is
not xOpat, and no credential is sent (a warning is logged if the client was
configured with some). Route such a socket through a proxy alias.

---

## 4. Server: outbound

```ts
const api = XOPAT_SERVER.http({ baseURL: "https://api.example.org/v1", auth: { headers: { Authorization: `Bearer ${key}` } }, log: "module.my-module:upstream" });
const data = await api.request("items", { query: { page: 2 } });          // parsed; throws HTTPError
const raw  = await api.fetchRaw("blob/7");                                // never throws on status
const feed = await api.stream("events", { method: "POST", body: { q } }); // NDJSON
for await (const line of feed.lines()) { /* … */ }

const live = XOPAT_SERVER.socket({ baseURL: "wss://rt.example.org", auth: { headers: { Authorization: `Bearer ${key}` } } });
const channel = await live.connect("/v1/stream", { reconnect: true, signal: ctx.signal });
```

Both go through the core SSRF guard: the destination is validated **at connect
time** (closing DNS rebinding), private / loopback / link-local / metadata
addresses are refused, and **redirects are never followed** (an upgrade answered
with a 3xx rejects with `SOCKET_REDIRECT`). A private upstream is reachable only
through the operator allowlist (`XOPAT_SSRF_ALLOWED_HOSTS` / `_CIDRS`), as for
HTTP. `auth.headers` are never sent to an absolute URL on another origin than
`baseURL`.

`proxy: "<alias>"` reuses a deployment's alias — its `baseUrl` and operator
headers — after the same credential gate the browser-facing proxy applies.

**An SDK that wants a `WebSocket` constructor** gets the guarded one:

```ts
createOpenAI({ fetch: safeFetchWrapper, webSocket: XOPAT_SERVER.socket.webSocketConstructor() });
```

---

## 5. Server: inbound socket routes

A route is a long-lived handler. Register it from the element's
`register.server.ts`:

```ts
export function register(serverApi) {
    serverApi.registerSocketRoute("live", async (ctx, channel) => {
        for await (const message of channel.json()) {
            channel.sendJson({ echo: message, user: ctx.principal });
        }
    }, {
        auth: { public: false, requireSession: true },
        capabilities: ["my-module.live"],
        runtime: { maxConcurrency: 32, idleTimeoutMs: 60_000, maxMessageBytes: 256 * 1024 },
    });
}
```

It is served at `/__socket/<plugin|module>/<id>/<name>`. The handler's lifetime
is the socket's: returning closes `1000`, throwing closes `1011` (or
`4000 + status` for an error carrying a 4xx `status`). `ctx` is RPC-shaped
(`principal`, `user`, `secure`, `deployment`, `signal`, `log`) but has no `res`.

**Admission is two-phase**, and a handler runs only after both:

| Phase | Checked | Refusal |
|---|---|---|
| Upgrade (no socket yet) | `Origin`, session cookie, deployment bound to the session, element enabled, route capacity | HTTP status |
| Hello (socket open, nothing delivered) | CSRF, the auth context's verifiers, `capabilities` | Close `4000 + status` |

Until the hello is accepted the server reads **one** text frame of at most
16 KiB and nothing else; anything different terminates the connection.

Policy is the RPC method policy's twin: `auth`, `capabilities`,
`capabilitiesMode`, and `runtime` — `maxConcurrency` (default 64,
deployment-wide, divided by the worker count), `idleTimeoutMs` (120 s),
`maxMessageBytes` (1 MiB), `maxLifetimeMs` (none), `handshakeMs` (5 s).

Details, cluster behaviour and the reverse-proxy requirement:
[`server/node/README.md`](../server/node/README.md) → *Socket routes*.

### Proxy aliases

`/proxy/<alias>/…` forwards a WebSocket only when the alias opted in:

```jsonc
"proxies": {
  "realtime": {
    "baseUrl": "https://rt.example.org",
    "headers": { "Authorization": "Bearer <% RT_KEY %>" },
    "auth": { "verifiers": { "oidc": {} } },
    "websocket": true            // or { "maxConnections": 16, "idleTimeoutMs": 60000, "maxMessageBytes": 1048576, "maxLifetimeMs": 0 }
  }
}
```

The same gates as the HTTP proxy apply (session, alias allowlist, CSRF, the
alias's verifiers, the credential gate), with the hello frame standing in for
the request headers. Offered subprotocols are passed upstream, but the one the
upstream selects is not echoed back to the browser — do not depend on it.

---

## 6. Limits (operator)

| Knob | Meaning | Default |
|---|---|---|
| `core.server.security.socketOrigins` | Extra origins allowed to open sockets, beyond the viewer's own | `[]` |
| `core.server.secure.socketHelloHeaders` | Credential header names a socket hello may carry besides `authorization` (per deployment). Only headers a verifier proves; never a proxy-asserted identity header | `[]` |
| `XOPAT_SOCKET_MAX_MESSAGE_BYTES` | Process-wide ceiling for any socket message | 16 MiB |
| `XOPAT_SOCKET_MAX_PENDING` | Sockets allowed to sit in the handshake at once | 256 |

A page embedded through `security.frameAncestors` does **not** thereby gain the
right to open sockets: framing the viewer and speaking to its socket routes are
separate grants. The viewer inside the frame is still same-origin with its
server and works unchanged.
