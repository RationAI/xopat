# Modules

Are basically plugins for plugins - available feature extensions, libraries.
Basically, there are two types of modules: general 'extensions' and true 'xOpat modules' (see below).
Modules are declared by ``include.json``.

#### `include.json`
It's structure is similar to plugin's, but instead of `modules` key we 
define a dependency on other modules with `requires` key - also accepts a list of modules. Circular
dependencies are detected and result in error.
````json
{
    "id": "module_id",
    "name": "Module Name",
    "includes" : [
        "dependency1.js",
        "dependency2.js",
        "implementation.js"
    ],
    "requires": []
}
````
Exception to this rule is a workspace module, which is set to use NPM ([see development basics](../DEVELOPMENT.md)).

Using third party hosted scripts: an include array item should (instead of a string) look like this:
````json
{
    "src": "https://host.xy/file.js",
    "integrity": "hashalgo-hashofthefilesothatitsintegrityisverified",
    "crossOrigin": "anonymous"
}
````
Note that this is meant mainly for a module/deployment maintainer to set-up the plugin default, static configuration.
Moreover, it is advised to use ENV setup (see `/env/README.md`) to override necessary configurations. 
- `id` is a required value that defines module ID as well as it's variable name (everything is set-up automatically)
- `name` is the module name
- `description` is a text displayed to the user to let them know what the module does: it should be short and concise
- `author` is the module author
- `includes` is a list of JavaScript files relative to the module folder to include. In production (`client.production`, built with `npm run minify`) local `.js` includes are concatenated into `index.min.js` and local `.mjs` modules are bundled into `index.min.mjs`; remote, `.min.js` and object-form includes stay separate. Mark a local `.js` that must not be bundled (e.g. a Web Worker source) with `{ "src": "x.js", "bundle": false }`. See `plugins/README.md` → *Production minification* for the full rule.
- `requires` array of id's of required modules (libraries)
- `enabled` is an option to allow or disallow the module to be loaded into the system, default `true`
- `permaLoad` always loads the module within the system if set to `true`, default `false`
- `stability` is a maturity marker, one of `"stable"` (the default when the key is absent), `"experimental"` or `"deprecated"`. Presentation-only, never gates loading: the docs catalogue renders a badge on the module page. Overridable per deployment through `ENV.modules[<id>]`, readable with `getStaticMeta("stability")` or `moduleMeta(id, "stability")`.
- `devOnly: true` **does** gate loading, and is the one marker that does: the loader refuses to register the module unless the server reports dev mode (`--dev` / `XOPAT_DEV_MODE`), and a plugin that requires it refuses up front with the same reason. Declare it on a development harness — anything that exists to give a developer, or a model driving one, access the application would not otherwise grant. Keep the element's own runtime check as well; this is the wall in front of it, not a replacement for it. `modules/chat-based-tester` is the reference case.
- `engines` declares compatibility, e.g. `"engines": {"xopat": ">=3.0.0"}`. A module out of range is **refused at registration**, and any plugin requiring it refuses to load with that reason. See `plugins/README.md` for the supported range syntax and the prerelease rule.
- Presentation metadata shared with plugins — `longDescription`, `categories`, `keywords`, `homepage`, `repository`, `bugs`, `docsUrl`, `license`, and `"%key%"` translation references for `name`/`description`/`longDescription` — behaves exactly as documented in `plugins/README.md`; for modules it surfaces in the docs catalogue (modules are not user-selectable). `moduleMeta(id, key)` resolves the `%key%` form.
- `requiredConfig` is an array of dot-paths (e.g. `["serviceUrl", "proxyAlias"]`) within the module's `<id>` namespace that must be configured by the deployment for the module to be shipped under the server-side `"available"` selection mode. Each path is resolved against TWO deployment-controlled sources; a path is satisfied if EITHER source carries a non-`undefined`/non-`null`/non-empty value:
    1. `ENV.modules[<id>]` — env.json's top-level `modules` object, keyed by module id.
    2. `CORE.server.secure.modules[<id>]` — env.json's `core.server.secure.modules`. Never shipped to the browser.
  Same configured/missing semantics as the plugin field (booleans `false` and the number `0` count). **Include.json defaults are NOT consulted** — only what the deployment explicitly sets in either bucket satisfies the gate. The `"whitelist"` mode does NOT apply to modules (modules are infrastructure pulled in by plugins; dropping a required module surfaces as a plugin-level missing-dep error). See `plugins/README.md` and `server/README.md` for the full reference.

## Plain Modules
Any code can be a module. You can clone a npm package and export as xopat module (there is a task for it).
You can add requirement for another module and just extend/integrate new feature. You can
export global window variable. And so on. Note though, that due to loosely coupled architecture,
you should think about how other access your code - usually, you want to attach to a global variable or namespace.

## xOpat Modules
xOpat modules bring powerful features - configurable options, IO support, and more - the list is below.
Modules can be defined JUST ONCE per a module, and the module class is auto-exported as ``xmodules`` variable.
The list of features is below. Similar to plugins, you need to call ``addModule(id, Class)`` to register the module.


##### Built-in options
Unlike plugins, module options are usually built-in centered, or used to cache values - vales
are actually not stored anywhere, unless the cache itself is being persisted by overriding xOpat storage API.
- `ignorePostIO` - see below the default IO lifecycle
- `capabilities` — top-level array of rights-capabilities the module exposes for the role-based UI gating layer. Each entry is `{ "id": "mymodule.<gate>", "default": "allow" | "deny", "label": "..." }`. Entries listed under `io.capabilities[]` are auto-derived and need not be repeated. See `src/USER_ROLES.md`.

#### Basic DO's
The integration to the global scope, application etc. is left to the module itself.
You should not pollute the global scope (`window`...) and follow the following:
 - attach itself to a hierarchy of existing dependencies if you depend on them logically
    - OSD snapshots and OSD plugins usually attach themselves to ``window.OpenSeadragon`` 'namespace'
 - otherwise, add only few new elements to the ``window`` object (especially make sure these are visible, later 
 modules and plugins will be included in `<script>` mode `module`)
    - prefer the use of XOpat API where possible
    - extend with helper classes your main class namespace
    - expose only what's needed, possibly instantiate as singleton if the module should exist just once, such as annotations canvas
 - any attached HTML to the DOM must be attached by the provided API (see `USER_INTERFACE` global variable)
    - avoid working with HTML in modules where possible - modules should implement logics, not UI
    - if you need to add HTML to DOM, think rather about splitting your implementation to the module (logics) and
    a plugin (UI)
 - do not add HTML to DOM directly (unless you operate a new window instance), use ``window.USER_INTERFACE`` API instead
If your entity works with a viewer instance, the xOpat viewer can have multiple viewers open at the same time.
 Make sure you know viewer lifecycle from events of the VIEWER_MANAGER and that you use ``viewer.uiqueId`` to
 reference the viewer. There is also ``viewer.id`` which is suitable to use only if you care about the viewer
 position/element, **not the data it opens**.

> **IMPORTANT.** Please respect the viewer API and behavior. Specifically, 
> respect the ``APPLICATION_CONTEXT.secureMode`` flag parameter
> and provide necessary steps to ensure secure execution if applicable.

## NPM Support and UI
Please, [see development basics](../DEVELOPMENT.md) on how to develop with NPM and have live UI support.
Also, [read ui specification](../ui/README.md) and get to know available UI elements.

### Rendering markdown / rich text

Never re-implement "parse markdown, sanitize, degrade closed". Depend on the
[`markdown`](markdown/README.md) module and call
`singletonModule("markdown").renderInto(host, text)`. It also owns the
`#xopat-<kind>?…` link mechanism: register a kind there and a link written in one
subsystem's text (an assistant message, a questionnaire description, a recorder
overlay) becomes clickable in all of them. The built-in `region` kind navigates a
viewer to a slide region.
    
## Modules: Extensions
Extensions are unconstrained code libraries with no (or little) constrains; but without features. Only basic rules 
above apply; the module is self-organizing. Note that many features (translation, data IO, access to metadata) is
not supported. Example are `colormaps`, adding only a dictionary of static data definition, or `webgl` module that
is implemented in a way not relying on xOpat core which makes it use-able with any OpenSeadragon library. 

The text 
below describes ``xOpat Modules`` features only.

## Modules: xOpat Modules
More advanced modules extend one of ``XOpatModule`` or `XOpatModuleSingleton` classes that provide numerous features 
(localization, metadata and options data access, IO support and more). Should the plugin create and export data,
the ``XOpatElement`` API should be used so that IO is handled flawlessly.


### Interface XOpatModule
Modules that inherit from `XOpatModule` support following features:
````js
/**
 * Load localization data
 * @param locale the current locale if undefined
 * @param data possibly custom locale data if not fetched from a file
*/
async loadLocale(locale=undefined, data=undefined);
/**
 * Read static metadata - include.json contents and additional meta attached at runtime
 * @param metaKey key to read
 * @param defaultValue
 * @return {undefined|*}
 */
getStaticMeta(metaKey, defaultValue);
/**
 * Root to the modules folder
 */
static ROOT;
````

### Interface XOpatModuleSingleton extends XOpatModule
Modules that inherit from `XOpatModuleSingleton` should instantiate the module as `ModuleClass.instance()`.
````js
/**
 * Get instance of the singleton
 * (only one instance can run since it captures mouse events)
 * @static
 * @return {XOpatModuleSingleton} manager instance
 */
static instance();
/**
 * Check if instantiated
 * @return {boolean}
 */
static instantiated();
````

> #### Note on `XOpatViewerSingleton`
> The `XOpatViewerSingleton` is not a module (do not confuse it like so), it is instantiated per viewer.
> Unlike modules, you need to call ``registerViewerSingleton(XOpatModuleViewerSingleton)``.
> Multiple such classes can exist within a module, as they do not define a module.
> Instead of ``registerViewerSingleton``, you can call `requireViewerSingletonPresence`
> to ensure that the singleton is instantiated along with each viewer without explicitly telling it so.

### Selected global API functions
#### `APPLICATION_CONTEXT::getOption(key, defaultValue=undefined)`
Returns stored value if available, supports cookie caching and the value gets exported with the viewer. The value itself is
read from the `params` object given to the constructor, unless cookie cache overrides it. Default value can be ommited
for build-in defaults, defined in the viewer core.

> **⚠️ Security / trust boundary.** `getOption` values are **per-session and third-party-controllable** (viewer URL, POST_DATA, imported peer sessions). Never gate an auth/security decision on them — read deployment settings (auth mode/context, `requiresLogin`, credentials, endpoints, scripting limits) from `getStaticMeta` (ENV/`include.json`) or server-secure config instead. See root `AGENTS.md` §3 / §7.

#### `APPLICATION_CONTEXT::setOption(key, value, cache=true)`
Stores value under arbitrary `key`, caches it if allowed. The value gets exported with the viewer. 
The value itself is stored in the `params` object given to the constructor.

#### `APPLICATION_CONTEXT::getData(key)`
Return data exported with the viewer if available. Exporting the data is done through events.

#### Viewer/session mutation entrypoints
Modules that need to drive viewer state should use the public runtime entrypoints instead of mutating config/world state directly.

- `APPLICATION_CONTEXT.openViewerWith(...)`
  - main transaction entrypoint for opening or synchronizing viewer state
- `APPLICATION_CONTEXT.updateViewerSelection(viewerIndex, selection, opts?)`
  - viewer-targeted switch of background and/or visualization for one viewer
- `APPLICATION_CONTEXT.replaceVisualizations(visualizations, newData?, activeVizIndex?)`
  - session-level visualization-list replacement
- `APPLICATION_CONTEXT.updateVisualization(...)`
  - compatibility alias; new code should prefer `replaceVisualizations(...)`

These methods are ambiently declared in `src/types/app.d.ts`, so workspace modules can use them without cross-importing from the core runtime.


### Events
Modules (and plugins) can have their own event system - in that case, the `EVENTS.md` description
should be provided. These events require OpenSeadragon.EventSource implementation (which it is based on).

Events can furthermore be broadcasted if the instance you want to raise on is ``XOpatViewer*Instance*`` like object,
which is alive once per active viewer window. The events to call are ``broadcastHandler`` and `cancelBroadcast`, 
the syntax is similar to the other handlers. Asynchronous versions are not yet available.

### Localization
Can be done using ``this.loadLocale(locale, data)`` which behaves like plugin's `loadLocale` function
(both ``locale`` and `data` can be undefined). 
````javascript
//load default locale
this.loadLocale() 
//load raw data for 'cs'
this.loadLocale('cs', {"x":"y"}) 
````
Override ``getLocaleFile`` function to describe module-relative path to the locale file for given `locale` string.

> Modules must not wait with initialization after locales had been loaded: modules define dependency trees that
>are not explicitly synchronized. For delayed translations, re-run the core `data-i18n` pass over your subtree (`localizeDom(node)`, `src/classes/app/i18n-dom.ts`).
>However, most modules should act only when needed: instantiate your module after it had been used, then you are
>guaranteed your locales had been loaded if you did so at the module inclusion time.


### Talking to an upstream

Never the native `fetch`, `XMLHttpRequest` or `new WebSocket` — `npm run net-audit`
fails the build on them. Declare the upstream in `include.json`
(`"upstreams": {"default": {"proxy": "<alias>", "baseURL": "/api"}}`, beside
`authMode` / `authContext`) and call `this.httpClient()` / `this.socketClient()`;
the client is bound to the module's auth context and cached. A library that
takes a custom `fetch` gets `HttpClient.createAdapter()`. See
[`../src/HTTP_CLIENT.md`](../src/HTTP_CLIENT.md) §0 and §11.

## Dynamic Loading
As workers and js modules (recommended usage), the viewer does not offer advanced tools for
loading these scripts dynamically. You need to use **relative** file names and instantiate
your worker or import a module. Relative paths must begin in the repository root. With plugins and
modules, the easiest way is to extend appropriate interface and retrieve ``this.PLUGIN_ROOT`` or
``this.MODULE_ROOT`` respectively, against which you can import local files.

## Production Baking
When the deployment runs with `client.production` enabled, the server inlines
certain per-module assets directly into the served page so the client makes no
runtime requests for them. To benefit, follow the conventions:
 - **Locales**: ship `locales/<lang>.json`; it is baked into the page's i18next
   resources under your module id (the same namespace `this.loadLocale()`
   registers). A missing language file simply falls back to the runtime fetch.
 - **Scripting type declarations**: place `.d.ts` files in `scripting/*.d.ts`
   (preferred) or as `<module-dir>/*.scripts.d.ts`, and reference them from your
   `dtypesSource` via a URL under `APPLICATION_CONTEXT.url`. See
   `src/classes/scripting/README.md` → "Shipping type declarations".

Only scanned+enabled elements are baked; disabled or config-gated elements cost
nothing. Dev mode never bakes — files stay hot-editable, and the client falls
back to cached fetches. Production bakes are computed once per server process;
restart the server to pick up changed files.

## Server-side code (`*.server.*`) and the release binary

A module's server files (`*.server.{ts,mts,cts,js,mjs,cjs}`) are **bundled at build
time** by `npm run build` (→ `grunt serverBuild`) into `<module>/.server-dist/` and
recorded in `server/node/server-build-manifest.json`. The standalone binary carries
no compiler, so an entry that was not built cannot be compiled later — it simply
answers `RPC_UNKNOWN_METHOD`. Two consequences for authors:

- **Write whatever module style you like.** `import`, `require`, `import()`, an
  ESM-only dependency and a CJS one can be mixed freely; the bundler resolves it all.
  The one exception is **top-level await**, which the CJS output cannot express (the
  build fails naming your file — see `server/node/README.md`).
- **If something cannot be bundled, declare it** rather than reaching for an esbuild
  `external` flag, because "external" means "resolve it at runtime" and a packaged
  binary has no `node_modules`:

  ```jsonc
  // include.json
  "server": {
    "external": ["sharp"],              // kept out of the bundle AND copied into
                                        // .server-dist/node_modules/ so it resolves
    "assets": ["vendor/**/*.node"]      // recorded in the build manifest ONLY
  }
  ```

  `assets` is currently bookkeeping: `grunt serverBuild` writes it into
  `server-build-manifest.json`, but nothing feeds it to the binary packager. A file
  the binary needs must also match a glob in the root `package.json` → `pkg.assets`
  (or `pkg.scripts`). The same holds for a vendored external: only its
  `.js`/`.cjs`/`.json` files are covered by the `pkg.scripts` globs, so a native
  `.node` inside it is not packaged either. Native `.node` addons additionally
  cannot be executed from inside a snapshot: copy one out to the server cache dir
  before requiring it. Both keys are deployment-trusted build-time config
  (`include.json`), never session input.

## Caveats
Modules should support IO, otherwise the user will have to re-create
the state on each reload - which might be fatal wrt. user experience. Also, you can set dirty state
using ``APPLICATION_CONTEXT.setDirty()`` so that the user gets notified if they want to leave.

Furthermore, the layout canvas setup can vary - if you work with canvas in any way relying on dimensions
or certain tile sources, make sure you subscribe to events related to modification of the canvas and update
the functionality appropriately. This includes:
 - tissue image swapping
 - visualization swapping
 
Also, **do not store reference** to any tiled images or sources you do not control.
Instead, use ``viewer.scalebar.getReferencedTiledImage();`` to get to the _reference_ of a Tiled Image: an image wrt. which
all measures should be done — where `viewer` is the instance derived from the event
(`e.eventSource`) or from `VIEWER_MANAGER`, never the global `window.VIEWER`.

This is especially important now that viewer opening supports surgical world updates: a `TiledImage` that happened to represent some data earlier may be reused, replaced, or removed as the pipeline synchronizes one viewer independently from others.

# Gotchas
Check plugin's README in case you did not. The available API is described there to greater detail.

## IO Handling

xOpat ships a generic IO pipeline (`src/classes/io/`) that decouples *what* a
module persists from *where* the bytes go. Modules declare capabilities;
admins bind them to sinks (file download, GitHub, HTTP REST, custom). See
[`src/IO_PIPELINE.md`](../src/IO_PIPELINE.md) for the full reference.

Two flavors of persistence are supported per element:

- **Bundle export/import** — the whole module's state as one blob
  (annotations bundle, recorder timeline, questionaire schema, …).
  Round-trips through whatever sink the admin binds.
- **Per-item CRUD** — each entity (annotation, recorder step, answer …)
  dispatched as `create`/`update`/`delete` to a sink. Comes with a
  durable outbox so offline edits replay on reconnect.

Both are opt-in. Declare them in `include.json` and wire them in your
constructor with `initIO` + `defineResource`. The legacy
`exportData`/`importData`/`exportViewerData`/`importViewerData` overrides
and `initPostIO()` helper have been removed; existing modules that used
them have migration notes in their own `MIGRATION.md` files (see
[`modules/annotations`](annotations/), [`modules/recorder`](recorder/MIGRATION.md)).

### Declare in `include.json`

```jsonc
{
  "id": "my-module",
  "io": {
    "capabilities": [
      { "id": "bundle-export", "kind": "bundle", "label": "My module export" },
      { "id": "bundle-import", "kind": "bundle", "label": "My module import" },
      { "id": "crud:thing",    "kind": "crud",   "label": "Thing" }
    ]
  }
}
```

Set `"io": false` to hard-disable IO regardless of admin bindings.

### Wire in the constructor

```js
constructor() {
    super();
    // …other init…
    this._initIOPipeline().catch(e => console.error("[my-module] IO init failed:", e));
}

async _initIOPipeline() {
    await this.initIO({
        bundleScope: "global",            // "global" | "per-viewer" | "both"
        exportBundle: async (ctx) => JSON.stringify(this._state),
        importBundle: async (ctx, data) => {
            try {
                await APPLICATION_CONTEXT.history.withoutRecording(() => {
                    this._state = typeof data === "string" ? JSON.parse(data) : data;
                    this._render();
                });
            } catch (e) {
                // Surface a user-facing toast via the pipeline. `userMessage`
                // escalates the dialog to error-level.
                const wrapped = new Error(`Failed to load: ${e?.message ?? e}`);
                wrapped.userMessage = "Could not load my-module data.";
                throw wrapped;
            }
        },
    });

    this.thingResource = this.defineResource({
        name: "thing",
        identityOf: t => String(t?.id ?? ""),
        coalesce: true,
        merge: (prev, next) => ({ ...prev, ...next }),
        persistOutbox: true,
        persistMaxEntries: 1000,
        persistMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
        validate: t => t?.id ? { ok: true } : { ok: false, refused: true, reason: "missing id" },
    });
}
```

`bundleScope: "per-viewer"` makes the pipeline call `exportBundle` /
`importBundle` once per active viewer (with `ctx.viewerId` set), which is
the right choice when state is keyed to a tiled image — see the
annotations module for a worked example. `"global"` is for module-wide
state spanning all viewers.

### Dispatch local mutations through the resource

Mirror in-process events to the resource so admins binding a CRUD sink get
free upstream sync:

```js
this.addHandler("thing-create", e => this.thingResource.create(e.thing));
this.addHandler("thing-update", e => this.thingResource.update(e.thing.id, e.patch));
this.addHandler("thing-delete", e => this.thingResource.delete(e.thing.id));
```

When unbound the resource is inert and these calls are no-ops. When bound
they dispatch through the configured sink with the outbox handling
offline replay automatically.

### Hydration on boot

`initIO` triggers `IO_PIPELINE.tryRestoreImport({ ownerUid })` automatically
for global state, and the loader fires the per-viewer pass on each viewer
open. Wrap the body of your `importBundle` callback in
`APPLICATION_CONTEXT.history.withoutRecording(...)` so hydration doesn't
pollute the undo stack.

### Triggering exports

Programmatically: `await APPLICATION_CONTEXT.io.flushBundleExport({ ownerUid: "my-module" })`.
The user-facing Export action (`UTILITIES.export()`) fans out to every
owner with bundle capabilities. If every bound sink for your module
refuses, the pipeline's automatic `file-download` fallback kicks in so
the user always walks away with their data.

### Errors

Sink refusals (`{ ok: false, refused: true, userMessage }`) and exceptions
thrown from `importBundle` / `exportBundle` automatically surface as
12-second toasts (error-level when a `userMessage` is supplied,
warning-level otherwise) via `IOPipeline.surfaceRefusal`.

## Viewer Multiplexing
There can be multiple viewers open at once. You might need to create:
 - custom viewer-oriented menus: use ``VIEWER_MANAGER.getMenu(...)`` method to access desired menu component and add custom content
 - custom viewer-oriented data models: use ``XOpatViewerSingletonModule`` if you need the module API, or `XOpatViewerSingleton` if you need only instance per viewer.

### ``XOpatViewerSingleton``
The `XOpatViewerSingleton` or `XOpatViewerSingletonModule` comes with helper APIs that ease the multiplexing management. You can either keep ``XOpatViewerSingletonModule`` X instances per viewer,
or rather offer single module `XOpatModuleSingleton` interface that internally owns multiple `XOpatViewerSingleton`s, which is usually nicer to users. These classes
exists one per active viewer, and have ``destroy()`` you can use to react on viewer context being lost. By default, instances ARE NOT
created, only when one requests the instance with ```MyViewerSingleton.instance(viewerRefOrViewerUID)```. If you want to force
instance creation per viewer automatically, call ``requireViewerSingletonPresence(MyViewerSingleton)``.

For dynamically or lazily loaded singletons, use the loader helper APIs (similar to global singletons). Ensure that `className` accurately matches the expected context:

````js
// Wait for instance creation for a specific viewer
this.integrateWithViewerSingletonModule('MyViewerSingleton', viewerRef, async (module) => {
    //...
});

// Or attempt directly fetching it
const mod = viewerSingletonModule('MyViewerSingleton', viewerRef);
````

The following global accessors are part of the supported ambient surface for modules:

- `plugin(id)`
- `singletonModule(id)`
- `viewerSingletonModule(className, viewerRef)`
- `registerViewerSingleton(SingletonClass, className?)`
- `requireViewerSingletonPresence(SingletonClass)`

## Developing a Module in Its Own Repository

Same mechanism as plugins — see
[`plugins/README.md` § Developing a Plugin in Its Own Repository](../plugins/README.md#developing-a-plugin-in-its-own-repository).
Symlink your module's repository into `modules/<id>/`.

### Testing

Ship tests under `modules/<id>/test/{unit,integration,e2e}/*.test.mjs`,
importing `@xopat/test-harness`, and declare an optional `tests` block in
`include.json`. The contract, the fixtures and the two caveats that apply to
linked-in elements are documented once in
[`plugins/README.md` § Testing](../plugins/README.md#testing) and in
[`test/README.md`](../test/README.md); modules work identically.

`modules/human-readable-ids/test/unit/encode.test.mjs` is a worked example of a
pure-logic module suite, including how to load a browser-global script under
Node with `installBrowserGlobals()` / `loadBrowserScript()`.

#### Legacy: Cypress

Cypress tests under `modules/<id>/test/e2e/*.cy.js` are picked up
automatically — verified end-to-end against a genuine symlink (see
`plugins/README.md` § Testing): both the global commands
(`cy.launch`/`cy.canvas`/`cy.key`/`cy.draw`) and the relative-import
helpers (`waitForViewer`, `config`) work from outside this repository, as
long as the relative import walks back through the symlink to this
repo's real `test/support`/`test/fixtures` location.
