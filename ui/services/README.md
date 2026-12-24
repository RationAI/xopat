# UI Services

Unlike classes, UI services have no common UI base class, and unlike components that
are meant to be re-used, these services represent a single core UI concept that is used
in a single place and must not be instanced multiple times. The API of these services is often
used by other plugins, modules, and parts of the viewer to add and control different menus and UI elements.

## Core Services

- **`AppBar` (Top menu)**
  Manages the top navigation bar. It exposes APIs to add custom actions, submenus, and buttons. 
  It hosts core viewer controls like View, Edit, and Plugins menus. Plugins often use `AppBar.Edit` or `AppBar.View` to insert their controls into the main application.

  `AppBar.View` groups its checkable rows into categories declared in `View.structure`: `appearance` (visual state drawn over the slide — the analysis capture markers, the scalebar), `sideViewerMenu`, `toolbarMenu` and `globalMenuTabs` (the window/menu groups). Register into one with `View.registerViewComponent(category, {id, icon, title, visibilityManager})`; specs sharing an `id` across viewports collapse into a single row that fans a click out to all of them, so the `id` must be the component *kind*, not a per-viewer id. `View.append(...)` is the un-categorised path and is for plugin **windows** only — a preference registered through it renders as a loose row above every group. Owners that flip a registered component from outside the registry (e.g. the Settings panel) should call `View.refresh()` so the checkmark follows.

  `AppBar.Chrome` is an opt-in registry that backs the "hide UI" button in the top-right. Components register a `VisibilityManager` (or any `{ is, on, off }` / `{ is, set }` duck) with `AppBar.Chrome.register(id, vm)`; everything already routed through `AppBar.View.append()` or `AppBar.View.registerViewComponent()` is auto-enrolled. The button calls `AppBar.Chrome.toggle()`, which snapshots each registered `vm.is()` and calls `vm.off()` directly (bypassing `VisibilityManager.set()` so the user's persisted visibility choices in `AppCache` are not overwritten); the next press restores only the entries that were visible before. Not related to `FullscreenMenus` below.

  `AppBar.Actions` is a read-only, **live catalogue** of invocable actions aggregated from pluggable providers (`ui/services/appBarActions.mjs`). It exists so a renderer can enumerate "everything the user can trigger" without every registrant opting into a second registry. Built-in providers: `tools` (`AppBar.Tools` entries), `view` (`AppBar.View` visibility toggles — stateful, so their descriptors carry `selected`), `shortcut` (`APPLICATION_CONTEXT.shortcuts` specs that opted in with `quickAction: true`) and `custom`. Every entry is normalized to an immutable `ActionDescriptor` `{key: "<providerId>:<rawId>", label, icon, hint, kbd, group, disabled, selected?, pinnable, invoke}` — plain values only, so the renderer diffs snapshots instead of polling. Surface: `registerProvider(p) → off`, `register(rawId, {label, icon, invoke})` / `unregister(rawId)` (the escape hatch for functionality in no registry), `list()`, `get(key)`, `invoke(key, ev)`, `onChange(cb) → off` (rAF-coalesced), `onInvoke(cb) → off` (called with the key after every `invoke`, for usage counting). Providers notify; nothing polls. `Tools.list()/onChange()` and `View.list()/onChange()/toggleRow()` exist to back this.

  `AppBar.Catalog` is the enumerable map of the **whole** UI (`ui/services/uiCatalog.mjs`), the backing of the `ui` scripting namespace through which the chat assistant explores the interface instead of guessing. It owns no UI and no registrations: built-in providers read the existing registries — `appbar:` (top menus, header buttons and dropdown rows), `fullscreen:` (`FullscreenMenus.list()`: panels + plugin sub-tabs), `viewer-tab:` (`RightSideViewerMenu.listTabs()`, viewer-scoped), `viewer-control:` (`ViewerControls`, viewer-scoped), `dock:` (`LAYOUT.listTabs()`), `toolbar:` (`LAYOUT.listToolbars()` + rendered `[data-toolbar-item]` buttons), `action:` (`AppBar.Actions`, minus shortcuts) and `shortcut:` (every `APPLICATION_CONTEXT.shortcuts` spec, grouped under `shortcut:all`). Each node is `{id, kind, label, hint?, owner?, parent?, viewerScoped?, state, shortcut?}` plus optional `open/close/invoke/anchor` operations taking `{viewer}`; `parent` is the node that must be open for this one to be reachable, so `open`/`reveal`/`locate` open ancestors root-first. Surface: `list(filter, ctx)` (no filter = roots only), `get`, `ancestors`, `openNodes`, `open`, `close`, `invoke`, `reveal`, `locate` (→ on-screen element, falling back to the nearest visible ancestor), `serialize`, `registerProvider(p) → off`, `onChange(cb)`. **Anything registered through the registries above is discoverable for free** — reach for `registerProvider` only for UI that lives in none of them.

  `AppBar.QuickActions` renders the *pinned* subset as icon-only buttons inside `#top-side-left` (already `Chrome`-enrolled, and unlike a new `#top-menus` sibling it does not compete with the `flex-1` toolbar embed slot). Configuration is a two-tier trust split (AGENTS.md §7): `ENV core.setup.quickActions` is operator-trusted and may carry `{id, icon, label}` presentation overrides, while the per-user list resolved through `getOption` can come from a URL param or an imported peer session and is therefore reduced to **id strings only** — otherwise a hostile bundle could relabel `tools:core.sync.reset` as "Save" (and `componentIconNode` accepts image URLs, so `icon` would double as a beacon). `core.setup.quickActionsUserEditable: false` freezes the bar and hides the *Settings → Quick actions* card. `quickActionsMaxVisible` (default 5) caps the buttons; the remainder spills into one trailing overflow menu. That cap is deliberately **static** — collapsing reactively on `ToolbarSlot.onRoom` would widen the slot, which re-expands the bar, which re-collapses it. For the same reason a toolbar pinned into that slot is never ejected for lack of room: when it is wider than the slot it scrolls horizontally in place (wheel / touch, faded edges, no scrollbar), and only the user un-docks it. Below `maxMobileWidthPx` the whole strip hides; `MobileBottomBar` is the right host there and can reuse the same catalogue.

- **`ViewerControls` (`USER_INTERFACE.ViewerControls`)**
  Per-viewport icon buttons in the viewer chrome — the viewer-scoped counterpart of `AppBar.Tools` (`ui/services/viewerControls.mjs`). Today the slot lives in the scalebar magnification strip, visible whether the panel is collapsed or expanded; slide-info's prev/next slide arrows are the reference consumer. Core registers `core.closeViewer` (order 1000, shown only with more than one viewport), backed by `APPLICATION_CONTEXT.closeViewer(viewer)`. `register(id, {label, icon, hint?, kbd?, order?, detached?, visible?(viewer), onClick({viewer})})` (`detached: true` renders the control in a second group set apart from the rest and in the error colour — for close/delete, which must not sit flush against a button clicked in quick succession; same id replaces, missing keys kept), `unregister(id)`, `has(id)`, `list()` (sorted by `order`), `invoke(id, viewer)`, `onChange(cb) → off`, and `refresh()` for owners whose `visible()` inputs changed without a re-register. Entries are declarative — the service renders the buttons (title `label (kbd)`, `data-viewer-control=<id>`), so no owner markup reaches the chrome. Every click passes the viewer whose slot was clicked, never the focused one (AGENTS.md §6). Viewer chrome hosts a slot with `mount(container, viewer) → unmount` and must call `unmount` on teardown. `AppBar.Catalog` lists each entry as a viewer-scoped `viewer-control:<id>` action.

- **`MobileBottomBar`**
  A separate navigation bar service used exclusively on narrow/mobile viewports to provide touch-friendly counterparts to the AppBar items. "Viewer N" closes any open menu and shows the active viewer's slide; with several viewers a caret beside it opens the viewer selection. While Viewer Menu is open the bar re-applies the active viewer's menu on every touch, always respecting panels hidden through their `VisibilityManager`.

- **`FloatingManager`**
  Handles z-index ordering and focus state for floating panels (e.g. `FloatingWindow` components). It ensures that multiple floating UI windows properly overlap and the newly focused window always comes to the front.
  A closed `FloatingWindow` is **hidden, not removed**: its content (rendered once and reused) stays connected, because van permanently drops bindings on nodes that are detached when their state changes — a removed window reopened frozen. `open()` shows it again; a new instance mounted under the same id replaces the hidden one; `remove()` takes it away for good. The manager ignores hidden elements for Escape and outside clicks.

- **`FullscreenMenus`**
  Manages full-screen overlay menus (e.g., settings, data panels). Ensures that only one fullscreen menu is visible at a time and provides API to toggle or switch them.

  **Tab body layout helpers.** Plugin tab bodies look out of place when they ship their own ad-hoc DOM, so two thin van.js helpers on the service render the same DaisyUI cards core *Settings* uses:

  ```js
  const fs = USER_INTERFACE.FullscreenMenu;
  return fs.layout(
      fs.card("Export options", checkbox1, select1),
      fs.card("Display", checkbox2),
  );
  ```

  `fs.layout(...sections)` returns the outer flex shell + 2-column responsive grid; `fs.layout(title, ...sections)` adds a 2xl in-body header above the grid (matches the look of core *Settings*). `fs.card(title, ...children)` is a single titled card. All are optional — use them for visual parity with core, drop down to raw van.js when you need custom chrome. Pass `null`/`""` as the title to either helper to render the chromeless variant.

  **Tab bodies are resolved eagerly.** `register()` calls a function `body` immediately (`_normalizeBody`), so the tab's DOM is built at registration — for core *Settings* that is inside `FullscreenMenu.init()` (`src/app.ts:252`), before plugins load and before `src/app.ts` registers its own `AppBar.Tools` entries. The body is **not** rebuilt when the panel opens. Any settings UI that must reflect runtime state therefore has to keep a stable container and re-render it from a change signal — see `_quickActionsCard()`, which repopulates from `AppBar.Actions.onChange` and `AppBar.QuickActions.onPinsChange`.

  **Sidebar grouping.** `FullscreenMenus.register(item, ns)` places the tab under the namespace `ns` (default `NAMESPACE.PLUGINS`). The sidebar renders `SYSTEM` and `PLUGINS` groups with a divider + uppercase label between them — `Menu.NAMESPACE.SYSTEM` (order 10) vs `Menu.NAMESPACE.PLUGINS` (order 20). Explicit `item.namespace` overrides the `ns` argument.

  **Plain chrome.** `AppBar.Plugins.setMenu(...)` and `FullscreenMenus.setMenu(...)` accept a final `opts` argument; pass `{ chrome: "plain" }` to skip the default rounded outer card around the plugin tab body. Use this when the tab renders its own cards via `fs.card(...)` and you'd otherwise see nested borders. Default `chrome: "card"` preserves the existing look for plugins that aren't migrating.

- **`FloatingWindow` external mode**
  Detached browser windows are now handled directly by `FloatingWindow` with `external: true`, including inherited UI assets/theme support and Monaco-backed editor windows.

- **`GlobalTooltip`**
  A singleton tooltip service that allows components to display contextual help text without needing localized tooltip DOM structures everywhere.

- **Tutorials (`USER_INTERFACE.Tutorials`)**
  The tutorial launcher. `Tutorials.show()` opens the `UI.TutorialsModal` (an `IllustratedModal`-backed two-pane modal); each card kicks off a walk through the registered steps, driven by `APPLICATION_CONTEXT.tutorials` (`src/classes/app/tutorial/`). Author new tutorials via `USER_INTERFACE.Tutorials.add(pluginId, name, description, icon, steps, prerequisites?)` and consult `src/TUTORIALS.md` for the selector cookbook and step grammar (`next` / `click` actions, `runIf` guards, viewer-agnostic `[id$="-…"]` selectors).
