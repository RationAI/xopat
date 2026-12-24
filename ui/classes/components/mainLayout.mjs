import van from "../../vanjs.mjs";
import { BaseComponent } from "../baseComponent.mjs";
import { Div } from "../elements/div.mjs";
import { Button } from "../elements/buttons.mjs";
import { PhIcon, iconComponentFor } from "../elements/ph-icon.mjs";
import { TabsMenu } from "./tabsMenu.mjs";
import { RawHtml } from "../elements/rawHtml.mjs";
import { Dropdown } from "../elements/dropdown.mjs";
import { bindHorizontalWheel, trackScrollEdges } from "../elements/horizontalScroll.mjs";
import { VisibilityManager } from "../mixins/visibilityManager.mjs";
import { DockableWindow } from "./dockableWindow.mjs";

const { div } = van.tags;

/**
 * MainLayout
 * Wraps the viewer container and a configurable side dock. The dock can be placed on
 * the left or right, be collapsed/expanded, resized via a drag handle, and will
 * responsively move below the viewer on narrow screens.
 *
 * Usage:
 *   new MainLayout(options)
 *
 * Notes:
 * - If you provide an array of tabs via options.tabs, a TabsMenu is created automatically.
 * - Alternatively, you can pass an existing TabsMenu instance via options.menu.
 * - On narrow screens (window.innerWidth < collapseBreakpointPx), the dock is placed below.
 */

/**
 * @typedef {Object} MainLayoutTab
 * @property {string} id - Unique tab identifier.
 * @property {string} [icon] - Icon class name, e.g., "ph-info".
 * @property {string} [title] - Human-readable title.
 * @property {VisibilityManager} [visibilityManager] - The visibility manager for this tab. Required.
 * @property {Array<string|import('../elements/rawHtml.mjs').RawHtml|HTMLElement>} [body] - Tab content definition.
 */

/**
 * @typedef {Object} MainLayoutOptions
 * @property {string} [id] - Root element id for the layout container.
 * @property {('left'|'right')} [position="right"] - Side where the dock appears on wide screens.
 * @property {number} [initialWidth=360] - Initial dock width in pixels.
 * @property {number} [minWidth=220] - Minimum dock width in pixels.
 * @property {number} [maxWidth=640] - Maximum dock width in pixels.
 * @property {number} [collapseBreakpointPx=900] - Viewport width (px) below which dock moves below viewer.
 * @property {MainLayoutTab[]} [tabs] - Initial array of tab definitions.
 * @property {TabsMenu} [menu] - Optional pre-built TabsMenu to attach instead of creating from tabs.
 */
export class MainLayout extends BaseComponent {
    /**
     * Create a MainLayout component.
     * @param {MainLayoutOptions} [options] - Layout configuration and initial tabs/menu.
     * @param {Array<BaseComponent|HTMLElement|string>} children - Additional child nodes/components.
     */
    constructor(options = undefined, ...children) {
        options = super(options, ...children).options;

        this.position = (options.position || "right").toLowerCase();
        this.minWidth = options.minWidth ?? 220;
        this.maxWidth = options.maxWidth ?? 640;
        this.collapseBreakpointPx = options.collapseBreakpointPx ?? 900;
        this._widthCacheKey = `${this.id}-dock-width`;
        this.widthPx = this._clampDockWidth(
            APPLICATION_CONTEXT.AppCache.get(this._widthCacheKey, options.initialWidth ?? 360)
        );
        this._collapsedCacheKey = `${this.id}-dock-collapsed`;
        // user-intent collapse (drag-to-close / collapse()) persisted separately
        // from the transient responsive collapse on narrow viewports
        this._userCollapsed = APPLICATION_CONTEXT.AppCache.get(this._collapsedCacheKey, false) === true;
        this.collapsed = this._userCollapsed;

        // Dock interaction mode: "docked" (flex sibling that pushes the viewer,
        // stays open when open — the classic behavior) vs "overlay" (dock hides
        // to a thin edge rail and floats over the viewer on hover/focus, no
        // viewer reflow). Resolution precedence — deliberately the inverse of
        // getUiOption's "explicit-param-wins": the runtime AppCache pin choice
        // is a user preference (like `-dock-width` / `-dock-collapsed` above),
        // so it wins over the session/deployment config default. getUiOption is
        // boolean-only and can't carry this string, so we read config directly.
        this._modeCacheKey = `${this.id}-dock-mode`;
        const _normMode = m => (m === "overlay" || m === "docked") ? m : null;
        const cfgMode = _normMode(APPLICATION_CONTEXT?.config?.params?.ui?.globalMenuMode)
            ?? _normMode(APPLICATION_CONTEXT?.config?.defaultParams?.ui?.globalMenuMode);
        const cachedMode = _normMode(APPLICATION_CONTEXT.AppCache.get(this._modeCacheKey, null));
        this._dockMode = cachedMode ?? cfgMode ?? "overlay";
        // transient: overlay panel currently revealed by hover/focus/explicit open
        this._overlayExpanded = false;
        // transient: carry the overlay-expanded state through a VM off()->on()
        // cycle (e.g. AppBar.Chrome hide/show) so the panel is restored, not the
        // bare rail. Not persisted — the resting state stays the rail.
        this._reopenOverlayExpanded = false;
        // grace-period handle so moving the pointer rail→panel doesn't close it
        this._overlayCloseTimer = null;
        // Hovering the rail opens nothing: it sits right beside the outermost
        // viewer's side menu, and a pointer reaching for that menu must not pop
        // this one over it. Closing, however, does follow the pointer — see
        // `_scheduleOverlayClose`.
        this._overlayDismissBound = false;
        // The floating panel never opens by itself during load: tabs registering
        // and plugins calling `showTab()` while the app boots would otherwise
        // greet the user with a panel over the slide they came to see. It rests
        // as the rail until the user has done anything at all.
        this._userInteracted = false;
        if (typeof window !== "undefined") {
            const markInteracted = () => {
                this._userInteracted = true;
                window.removeEventListener("pointerdown", markInteracted, true);
                window.removeEventListener("keydown", markInteracted, true);
            };
            window.addEventListener("pointerdown", markInteracted, true);
            window.addEventListener("keydown", markInteracted, true);
        }
        this._onOverlayDismissPointer = e => {
            if (!this._holdCount && this._viewerEl?.contains(e.target)) this._closeOverlay();
        };
        this._onOverlayDismissKey = e => {
            // An open dropdown inside the panel owns this Escape.
            if (e.key === "Escape" && !this._holdCount && !this._overlayHeldByPopup()) this._closeOverlay();
        };
        // see `holdOpen`
        this._holdCount = 0;
        this._holdBefore = null;
        // true while the overlay panel is being drag-resized (holds it open)
        this._resizingOverlay = false;

        // fullscreen-on-narrow state
        this._isFullscreen = false;
        this._prevViewerDisplay = null;
        this._prevDockInlineStyles = null;

        this._tabsArr = [];
        this._menu = options.menu || null;

        this._shellEl = this._viewerEl = this._dockEl = this._handleEl = this._knobEl = null;
        this._dockViewItemId = `${this.id}-global-menu`;
        this._dockViewTabCategory = "globalMenuTabs";
        this._registeredTabViewIds = new Set();

        this._wrapperRegistry = new Map();
        this._dockedWrappers = new Map();
        this._pendingDockableRegistrations = new Set();

        this._toolbarEmbedWideEnabled = !!options.toolbarEmbeddingWide;
        this._toolbarEmbeddingPosition = options.toolbarEmbeddingPosition === "above" ? "above" : "below";
        this._toolbarEmbeddedCollapsed = APPLICATION_CONTEXT.AppCache.get(`${this.id}-toolbar-embedded-collapsed`, false) === true;
        this._toolbars = new Map();
        this._activeToolbarId = APPLICATION_CONTEXT.AppCache.get(`${this.id}-active-toolbar`, null) || null;
        this._toolbarAboveEl = null;
        this._toolbarBelowEl = null;
        this._toolbarFloatingEl = null;
        this._toolbarHiddenEl = null;
        this._toolbarHostBarEl = null;
        this._toolbarContentEl = null;
        this._toolbarPeekEl = null;
        this._toolbarDropdown = null;
        this._toolbarSwitcherWrap = null;
        this._toolbarCollapseBtn = null;
        this._toolbarFloatBtn = null;

        // A pinned toolbar never leaves the app bar for lack of room: its
        // content scrolls horizontally inside the slot instead (ejecting to
        // floating made it jump in and out on small screens / iframes).
        this._toolbarSlotRoomUnsub = null;
        this._refreshToolbarScrollEdges = null;
        // toolbar last shown in the shared host, to reset its scroll on a switch
        this._toolbarHostShownId = null;

        this._syncingDockRequestedState = false;
        // `params.ui.globalMenu` (or `setup.ui.globalMenu` deployment default)
        // decides the dock's first-boot state — handy for notebook embeddings
        // that should not steal screen real estate until the user opts in.
        // When the flag is unset we leave `visibleNow` undefined so the
        // VisibilityManager falls back to its own AppCache key (= preserve
        // user's last manual toggle; written by `_setDockRequestedOpen`
        // when the change carries explicit user intent).
        // `params.ui.globalMenu = false` is a persistent "default hidden"
        // hint — the dock starts hidden, but every user-initiated open
        // (View-menu tab click, AppBar globe, mobile open) flows normally.
        const initialDockVisible = APPLICATION_CONTEXT?.getUiOption?.("globalMenu");
        // Sticky suppression for the deferred-sync race: cached docked tabs
        // call `showTab → showGlobalMenu → _setDockRequestedOpen(true)`
        // during boot, which would otherwise reopen a dock the session
        // explicitly hid (or the user last left closed — see the re-assign
        // after the VM init below). The latch is cleared by any explicit
        // user action — see `showTab`, `toggleGlobalMenu`,
        // `openGlobalMenuMobile`, and the VM on-callback below.
        // `_isFlushingDeferredSync` is true only while `addTab` is draining
        // a wrapper's deferred-sync, so `showTab` can distinguish boot-race
        // calls from user clicks.
        this._sessionInitialHidden = initialDockVisible === false;
        this._isFlushingDeferredSync = false;
        this.visibilityManager = new VisibilityManager(this._dockViewItemId).init(
            () => {
                if (!this._syncingDockRequestedState) {
                    // VM.on() is reached by explicit user toggles (View
                    // menu → vm.set(true), Chrome.show() restoring the
                    // pre-hide snapshot). Clear the session-initial hide
                    // latch so subsequent programmatic opens flow.
                    this._sessionInitialHidden = false;
                    this._dockRequestedOpen = true;
                }
                this._applyDockVisibility();
                // Restore the overlay panel if it was expanded before an off()
                // (e.g. the Chrome hide sweep) closed it — otherwise the show
                // path only re-reveals the rail and the panel looks closed.
                if (this._reopenOverlayExpanded) {
                    this._reopenOverlayExpanded = false;
                    this._openOverlay();
                }
            },
            () => {
                if (!this._syncingDockRequestedState) {
                    this._dockRequestedOpen = false;
                    this._emptyOpenAllowed = false;
                }
                // Snapshot the transient overlay-expanded state synchronously,
                // before it is torn down, so on() can restore it. Captured here
                // (not via a timer) to beat the mouseleave auto-close race.
                this._reopenOverlayExpanded = this._dockMode === "overlay" && !!this._overlayExpanded;
                if (this._isFullscreen) {
                    this._closeFullscreen();
                }
                this._applyDockVisibility();
            },
            initialDockVisible === false ? false : undefined
        );

        // `is()` reads from the v::id cache. When config explicitly hides the
        // dock, win over a stale cache (e.g. the user toggled it open in a
        // previous notebook session).
        this._dockRequestedOpen = initialDockVisible === false
            ? false
            : !!this.visibilityManager?.is?.();

        // Re-assert the latch now that the VM restored the persisted state
        // (its init-time on-callback above resets it): a dock the user last
        // left closed must behave like `params.ui.globalMenu = false` —
        // boot-time deferred syncs of cached-visible tabs must not pop it
        // open. Explicit user opens clear the latch and persist as usual.
        this._sessionInitialHidden = initialDockVisible === false || !this._dockRequestedOpen;

        // Unlocks the empty-dock presentation. `_dockRequestedOpen` restored
        // from the cache is not enough: tabs register asynchronously, so "open
        // with nothing visible" during boot means the panels have not arrived
        // yet — rendering the placeholder then would flash it on every reload.
        // Only an explicit user open of a dock that has nothing to show sets it.
        this._emptyOpenAllowed = false;

        // Tie the dock into the AppBar "hide chrome" registry so that
        // `params.ui.appBar = false` (which calls Chrome.hide()) collapses it
        // alongside the rest of the chrome.
        USER_INTERFACE?.AppBar?.Chrome?.register?.(this._dockViewItemId, this.visibilityManager);

        if (Array.isArray(options.tabs)) {
            for (const tab of options.tabs) {
                const normalized = this._normalizeDockableTab(tab, { wrapInDockableWindow: true });
                if (!normalized) continue;
                this._tabsArr.push(normalized.tab);
                this._wrapperRegistry.set(normalized.id, normalized.wrapper);
                this._dockedWrappers.set(normalized.id, normalized.wrapper);
            }
        }

        this._viewerMobileSyncBound = () => this.syncActiveViewerMobile();
    }

    /** ---- dynamic tab API ---- */
    /**
     * Add a tab to the dock menu (creates the menu if missing).
     * Plain tab payloads are normalized into DockableWindow wrappers so they can
     * later be undocked without changing the external API.
     *
     * @param {MainLayoutTab|DockableWindow} mainLayoutTab - Tab definition or an already wrapped dockable.
     * @param {{wrapInDockableWindow?: boolean}} [options]
     * @returns {DockableWindow|null}
     */
    addTab(mainLayoutTab, options = undefined) {
        const candidateId = mainLayoutTab instanceof DockableWindow
            ? (mainLayoutTab._tabId || mainLayoutTab.id)
            : mainLayoutTab?.id;

        // Same-id reentry can happen while _normalizeDockableTab() is still
        // constructing a DockableWindow and its VisibilityManager.init() fires.
        if (candidateId && this._pendingDockableRegistrations.has(candidateId)) {
            return mainLayoutTab instanceof DockableWindow
                ? mainLayoutTab
                : this._wrapperRegistry.get(candidateId) || null;
        }

        if (candidateId) {
            this._pendingDockableRegistrations.add(candidateId);
        }

        try {
            if (!this._menu) this._ensureMenu();

            const normalized = this._normalizeDockableTab(mainLayoutTab, options);
            if (!normalized) return null;

            const { id, tab, wrapper } = normalized;

            const existingIndex = this._tabsArr.findIndex(existingTab => existingTab.id === id);
            if (existingIndex >= 0) {
                this._tabsArr.splice(existingIndex, 1, tab);
            } else {
                this._tabsArr.push(tab);
            }

            this._wrapperRegistry.set(id, wrapper);
            this._dockedWrappers.set(id, wrapper);
            wrapper.markTabRegistered?.(true);

            if (this._menu?.tabs?.[id]) {
                this._menu.remove?.(id);
                delete this._menu.tabs?.[id];
            }

            this._menu?.addTab(tab);
            this._syncMenuTabs();

            // Wrap the deferred-sync flush so `showTab(...)` calls
            // originating from a cached-visible tab's auto-show chain can
            // be distinguished from explicit user/programmatic showTabs.
            // The dock-suppression latch (`_sessionInitialHidden`) only
            // clears in the explicit case — see showTab().
            this._isFlushingDeferredSync = true;
            try {
                // Now that the wrapper is actually registered, it is safe to
                // apply its initial cached visibility state once.
                wrapper._flushDeferredVisibilitySync?.();
            } finally {
                this._isFlushingDeferredSync = false;
            }

            this._updateDockVisibility();
            return wrapper;
        } finally {
            if (candidateId) {
                this._pendingDockableRegistrations.delete(candidateId);
            }
        }
    }

    /**
     * Register an already created DockableWindow with the dock.
     * @param {DockableWindow} dockableWindow
     * @returns {DockableWindow|null}
     */
    addDockableWindow(dockableWindow) {
        return this.addTab(dockableWindow, { wrapInDockableWindow: false });
    }

    /**
     * Detach a docked tab from the dock while keeping its DockableWindow wrapper registered.
     * Used when a wrapper is switching from docked to floating mode.
     *
     * @param {string} id - The tab id to detach.
     * @returns {void}
     */
    detachDockableTab(id) {
        if (!this._menu) return;

        const i = this._tabsArr.findIndex(t => t.id === id);
        if (i >= 0) this._tabsArr.splice(i, 1);

        this._menu.remove?.(id);
        delete this._menu.tabs?.[id];

        const wrapper = this._dockedWrappers.get(id);
        wrapper?.markTabRegistered?.(false);
        this._dockedWrappers.delete(id);
        this._updateDockVisibility();
    }

    /**
     * Remove a tab from the dock and unregister its wrapper.
     * @param {string} id - The tab id to remove.
     * @returns {void}
     */
    removeTab(id) {
        this.detachDockableTab(id);
        this._wrapperRegistry.delete(id);
        this._registeredTabViewIds.delete(id);
    }

    /**
     * Remove all tabs from the dock menu.
     * @returns {void}
     */
    clearTabs() {
        this._tabsArr.length = 0;
        if (this._menu?.clear) {
            this._menu.clear();
        } else if (this._menu?.tabs) {
            for (const id of Object.keys(this._menu.tabs)) {
                this._menu.remove?.(id);
            }
        }

        for (const wrapper of this._dockedWrappers.values()) {
            wrapper?.markTabRegistered?.(false);
        }

        this._dockedWrappers.clear();
        this._wrapperRegistry.clear();
        this._registeredTabViewIds.clear();
        this._updateDockVisibility();
    }

    /**
     * Current number of tabs in the dock.
     * @type {number}
     */
    get tabCount() { return this._tabsArr.length; }

    /** ---- helpers ---- */
    /**
     * Returns the DOM element where the OpenSeadragon viewer should mount.
     * @returns {HTMLElement|null}
     */
    getViewerMount() { return document.getElementById("osd"); }
    /**
     * Returns the dock body container element (menu body) for injecting external content.
     * If no menu exists yet, returns the dock element itself.
     * @returns {HTMLElement|null}
     */
    getDockBodyNode() {
        return this._menu ? document.getElementById(`${this._menu.id}-body`) : this._dockEl;
    }

    /** Collapse the dock. */
    collapse() { this._setUserCollapsed(true); }
    /** Expand the dock. */
    expand() { this._setUserCollapsed(false); }
    /** Toggle the dock collapsed/expanded state. */
    toggle() {
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (narrow) {
            this.toggleFullscreen();
        } else {
            this.collapsed ? this.expand() : this.collapse();
        }
    }

    /**
     * @param {boolean} [persist=false] true when the call carries explicit
     *   user intent — the open state is then written to AppCache so reloads
     *   restore it; derived/boot-time calls leave the cache untouched.
     * @param {boolean} [explicit=false] true when a user action asked for the
     *   dock. Only such a call may open a dock with no visible tabs (it then
     *   shows the empty-state placeholder); derived/boot-time opens of an
     *   empty dock are refused so an empty panel never steals screen space.
     */
    showGlobalMenu(persist = false, explicit = false) {
        // explicit show intent must also undo a drag-collapsed dock,
        // otherwise the dock stays at 0px and the call looks like a no-op;
        // boot-time deferred-sync calls keep the persisted collapse intact
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (!narrow && this.collapsed && !this._isFlushingDeferredSync) {
            this._setUserCollapsed(false);
        }
        if (!this._setDockRequestedOpen(true, persist, explicit)) return false;
        // In overlay mode an explicit open (View-menu tab click, plugin
        // showTab/focus) should actually reveal the floating panel — not just
        // arm the rail. It closes again once the pointer has been in the panel
        // and left for the viewer (see `_scheduleOverlayClose`).
        // Not during load, and not for a tab that merely finished registering.
        if (this._dockMode === "overlay" && this._userInteracted && !this._isFlushingDeferredSync) {
            this._openOverlay();
        }
        return this._isDockEffectivelyVisible();
    }

    /**
     * @param {boolean} [persist=false] see {@link showGlobalMenu}
     */
    hideGlobalMenu(persist = false) {
        this._setDockRequestedOpen(false, persist);
        return !this._isDockEffectivelyVisible();
    }

    /**
     * Keep the dock on screen until released, whatever its mode: an overlay
     * then ignores the pointer, clicks on the viewer and Escape. For callers
     * that point at the dock's content, such as a tutorial step. Nothing is
     * persisted, and the last release restores the state before the first hold.
     * @param {string} [tabId] panel to show; without it the focused one stays
     * @returns {function(): void} release, safe to call repeatedly
     */
    holdOpen(tabId = undefined) {
        const tab = tabId ? this._menu?.tabs?.[tabId] : undefined;
        if (tabId && !tab) console.warn("MainLayout.holdOpen: no such tab", tabId);

        if (!this._holdCount++) {
            this._holdBefore = {
                requestedOpen: this._dockRequestedOpen,
                emptyOpenAllowed: this._emptyOpenAllowed,
                sessionInitialHidden: this._sessionInitialHidden,
                overlayExpanded: !!this._overlayExpanded,
                collapsed: this.collapsed,
                focused: this._menu?._focused,
            };
        }
        this._clearOverlayCloseTimer();

        const revealed = !!tab && !this._isTabVisible(tab);
        if (revealed) this._setTabVisibleState(tab, true, false);
        if (tab) this._menu.focus(tabId, false);

        this._sessionInitialHidden = false;
        this._setDockRequestedOpen(true, false, true);
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (this.collapsed && !narrow) this._setUserCollapsed(false, false);
        this._openOverlay();

        let released = false;
        return () => {
            if (released) return;
            released = true;
            // The panel may be gone by now, or replaced by one of the same id.
            if (revealed && this._menu?.tabs?.[tabId] === tab) this._setTabVisibleState(tab, false, false);
            if (--this._holdCount) return;

            const before = this._holdBefore;
            this._holdBefore = null;
            const focusBefore = this._menu?.tabs?.[before.focused];
            if (focusBefore && this._isTabVisible(focusBefore)) this._menu.focus(before.focused, false);
            else this._ensureFocusedVisibleTab();
            if (before.collapsed && !this.collapsed) this._setUserCollapsed(true, false);
            if (!before.overlayExpanded) this._closeOverlay();
            if (!before.requestedOpen) this._setDockRequestedOpen(false);
            this._emptyOpenAllowed = before.emptyOpenAllowed;
            this._sessionInitialHidden = before.sessionInitialHidden;
            this._applyDockVisibility();
        };
    }

    toggleGlobalMenu() {
        // Explicit user intent clears the session-initial hide latch so the
        // open is honored. Subsequent programmatic opens are then allowed.
        this._sessionInitialHidden = false;
        // A toggle is user intent by definition (shortcut, quick action, script).
        this._userInteracted = true;
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (this._dockMode === "overlay" && !narrow && this._overlayExpanded) {
            // Overlay: toggle the floating panel, never the rail behind it.
            this._closeOverlay();
            return true;
        }
        if (this._dockMode === "overlay" && !narrow) {
            return this.showGlobalMenu(true, true);
        }
        return this.isOpened()
            ? this.hideGlobalMenu(true)
            : this.showGlobalMenu(true, true);
    }

    showTab(id) {
        // Called either by user action (View-menu tab toggle, plugin
        // `LAYOUT.showTab(...)`) or by the boot-time deferred-sync chain
        // that runs inside `addTab → _flushDeferredVisibilitySync`. Only
        // the former is "explicit user/programmatic intent" — clear the
        // dock-suppression latch in that case so the chain can open the
        // dock. Boot-time calls keep the latch set, preserving
        // `params.ui.globalMenu = false`.
        if (!this._isFlushingDeferredSync) {
            this._sessionInitialHidden = false;
        }
        const tab = this._menu?.tabs?.[id];
        if (!tab) return false;

        this._setTabVisibleState(tab, true);

        if (this._menu && typeof this._menu.focus === "function") {
            // Same intent split as the dock-suppression latch above: only a
            // real user/plugin call is a choice worth remembering.
            this._menu.focus(id, !this._isFlushingDeferredSync);
        }
        USER_INTERFACE?.AppBar?.View && (USER_INTERFACE.AppBar.View._visualMenuNeedsRefresh = true);
        return this.showGlobalMenu(!this._isFlushingDeferredSync, !this._isFlushingDeferredSync);
    }

    hideTab(id) {
        const tab = this._menu?.tabs?.[id];
        if (!tab) return false;

        this._setTabVisibleState(tab, false);

        if (!this._hasVisibleTabs()) {
            USER_INTERFACE?.AppBar?.View && (USER_INTERFACE.AppBar.View._visualMenuNeedsRefresh = true);
            return this.hideGlobalMenu(!this._isFlushingDeferredSync);
        }

        const nextVisible = this._getMenuTabs().find(menuTab => menuTab.id !== id && this._isTabVisible(menuTab));
        if (nextVisible?.id && typeof this._menu?.focus === "function") {
            this._menu.focus(nextVisible.id, !this._isFlushingDeferredSync);
        }

        this._applyDockVisibility();
        USER_INTERFACE?.AppBar?.View && (USER_INTERFACE.AppBar.View._visualMenuNeedsRefresh = true);
        return true;
    }

    /**
     * Whether the dock is currently showing anything at all — the same predicate
     * the AppBar "View" dropdown uses to decide if a tab row reads as "on".
     * @returns {boolean}
     */
    isDockVisible() {
        return this._isDockEffectivelyVisible();
    }

    /**
     * Id of the tab currently focused in the dock's tab strip. Only that tab's
     * content div is not `display-none`, so it is the other half of "is this
     * panel actually on screen" next to {@link isDockVisible}.
     * @returns {string|undefined}
     */
    getFocusedTabId() {
        return this._menu?._focused;
    }

    /**
     * Snapshot of the dock's tabs, for `AppBar.Catalog`.
     * @returns {Array<{id: string, title: string, visible: boolean, focused: boolean, buttonId?: string}>}
     */
    listTabs() {
        const dockVisible = this.isDockVisible();
        return this._getMenuTabs().map(tab => ({
            id: tab.id,
            title: typeof tab.title === "string" ? tab.title : tab.id,
            visible: this._isTabVisible(tab),
            focused: dockVisible && this._menu?._focused === tab.id,
            buttonId: tab.headerButton?.id,
        }));
    }

    /**
     * Snapshot of the registered toolbars, for `AppBar.Catalog`.
     * @returns {Array<{id: string, title: string, visible: boolean, toolbar: object}>}
     */
    listToolbars() {
        return this._getRegisteredToolbars().map(toolbar => ({
            id: toolbar.id,
            title: toolbar.getEmbeddedMeta?.()?.title || toolbar.id,
            visible: toolbar.isRequestedVisible?.() ?? true,
            toolbar,
        }));
    }

    isOpened() {
        const narrow = typeof window !== 'undefined' && window.innerWidth < this.collapseBreakpointPx;
        if (narrow) {
            return !!this._isFullscreen;
        }
        return this._isDockEffectivelyVisible() && !this.collapsed;
    }

    /** Toggle fullscreen overlay when in narrow viewport. */
    toggleFullscreen() {
        if (!this._isDockEffectivelyVisible()) return;
        this._isFullscreen ? this._closeFullscreen() : this._openFullscreen();
    }

    closeFullscreen() {
        this._closeFullscreen();
    }

    openGlobalMenuMobile() {
        // Explicit user intent — same latch-clearing as toggleGlobalMenu().
        this._sessionInitialHidden = false;

        // A phone has no comfortable way to walk the "…" config dropdown or the
        // AppBar "View" tree looking for panels the user (or a previous session)
        // hid. The bottom-bar button is the only affordance there is, so it must
        // always produce something: reveal everything that exists, and fall back
        // to the empty-state placeholder only when nothing does.
        if (!this._hasVisibleTabs() && this._hasTabs()) {
            this.revealAllTabs();
        }

        // Deliberately non-persisting: the mobile bottom bar switches panels
        // (viewer / viewer menu / global menu) as transient navigation — it
        // must not overwrite the desktop dock preference in AppCache.
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;

        if (!narrow) {
            return this.showGlobalMenu(false, true);
        }

        const shown = this.showGlobalMenu(false, true);
        if (!shown) return false;

        if (!this._isFullscreen) {
            this._openFullscreen();
        }
        return true;
    }

    /**
     * Unhide every tab the dock knows about and focus the first one. Used as the
     * mobile recovery path (see {@link openGlobalMenuMobile}) and by the
     * empty-state placeholder's "Show all panels" button.
     *
     * Persists per-tab visibility (`v::<tabId>`) like {@link showTab} does — an
     * explicit reveal is a choice worth remembering.
     * @returns {boolean} false when there is nothing to reveal
     */
    revealAllTabs() {
        const tabs = this._getMenuTabs();
        if (!tabs.length) return false;

        for (const tab of tabs) {
            this._setTabVisibleState(tab, true);
        }

        const first = tabs[0];
        if (first?.id && typeof this._menu?.focus === "function") {
            this._menu.focus(first.id, true);
        }

        USER_INTERFACE?.AppBar?.View && (USER_INTERFACE.AppBar.View._visualMenuNeedsRefresh = true);
        this._applyDockVisibility();
        return true;
    }

    closeGlobalMenuMobile() {
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;

        if (narrow && this._isFullscreen) {
            this._closeFullscreen();
        }

        // Non-persisting for the same reason as openGlobalMenuMobile().
        this.hideGlobalMenu();
        return true;
    }

    _openFullscreen() {
        if (!this._dockEl || !this._viewerEl || this._isFullscreen || !this._isDockEffectivelyVisible()) return;
        this._isFullscreen = true;
        // save inline state to restore later
        this._prevViewerDisplay = this._viewerEl.style.display || "";
        // also save the OSd (image) element display and top-side styles so we can keep top panel visible
        const osdEl = document.getElementById('osd');
        this._prevOsdDisplay = osdEl ? (osdEl.style.display || '') : null;
        this._osdElement = osdEl;
        const topSide = document.getElementById('top-side');
        this._topSideElement = topSide;
        if (topSide && !topSide.getAttribute('data-prev-style')) {
            const prev = {
                position: topSide.style.position || '',
                top: topSide.style.top || '',
                left: topSide.style.left || '',
                width: topSide.style.width || '',
                zIndex: topSide.style.zIndex || ''
            };
            topSide.setAttribute('data-prev-style', JSON.stringify(prev));
        }

        this._prevDockInlineStyles = {
            width: this._dockEl.style.width || "",
            height: this._dockEl.style.height || "",
        };

        // apply fullscreen styles to dock and hide viewer
        this._dockEl.style.width = "100%";
        this._dockEl.style.height = "100%";
        // hide only the image/container, keep top-side visible
        if (this._osdElement) this._osdElement.style.display = "none";
        // pin top-side to fixed so it stays visible above the fullscreen dock
        if (this._topSideElement) {
            this._topSideElement.style.position = 'fixed';
            this._topSideElement.style.top = '0';
            this._topSideElement.style.left = '0';
            this._topSideElement.style.width = '100%';
            this._topSideElement.style.zIndex = '10001';
        }
        try { document.documentElement.style.overflow = "hidden"; } catch (e) {}
        this._syncToolbars();
    }

    _closeFullscreen() {
        if (!this._dockEl || !this._viewerEl || !this._isFullscreen) return;
        this._isFullscreen = false;
        this._clearOverlayCloseTimer?.();
        const s = this._prevDockInlineStyles || {};
        this._dockEl.style.width = s.width;
        this._dockEl.style.height = s.height;
        // restore osd (image) display instead of whole viewer
        if (this._osdElement && this._prevOsdDisplay !== null) this._osdElement.style.display = this._prevOsdDisplay;
        else this._viewerEl.style.display = this._prevViewerDisplay;
        try { document.documentElement.style.overflow = ""; } catch (e) {}
        // restore top-side previous inline styles
        if (this._topSideElement) {
            const prevAttr = this._topSideElement.getAttribute('data-prev-style');
            if (prevAttr) {
                try {
                    const prev = JSON.parse(prevAttr);
                    this._topSideElement.style.position = prev.position || '';
                    this._topSideElement.style.top = prev.top || '';
                    this._topSideElement.style.left = prev.left || '';
                    this._topSideElement.style.width = prev.width || '';
                    this._topSideElement.style.zIndex = prev.zIndex || '';
                } catch (e) {}
                this._topSideElement.removeAttribute('data-prev-style');
            }
        }
        // ensure layout classes and visibility are correct after restoring
        this._applyResponsiveLayout();
        this._updateDockVisibility();
        this._syncToolbars();
        // The dock can leave fullscreen on its own (the user closed the last
        // card, a resize crossed the breakpoint). The mobile bar owns the
        // "which panel is showing" mark and the toolbar container, so it has to
        // hear about it — otherwise its Global Menu button stays lit and dead.
        USER_INTERFACE?.MobileBottomBar?.sync?.();
    }

    _setDockRequestedOpen(next, persist = false, explicit = false) {
        const desired = !!next;

        // An empty dock is a legal state — it renders the "here be dragons"
        // placeholder — but only a user asking for it may bring it up. Boot
        // restores (`ui.globalMenu`, the cached open state), deferred
        // visibility syncs and other derived opens must not pop a panel that
        // has nothing to show, so they are refused while no tab is visible.
        if (desired && !explicit && !this._hasVisibleTabs()) {
            return false;
        }
        // Track whether the *empty* presentation is unlocked, so a later
        // derived `_applyDockVisibility()` keeps showing what the user opened
        // (and a close relocks it).
        this._emptyOpenAllowed = desired ? (this._emptyOpenAllowed || explicit) : false;

        // While `params.ui.globalMenu === false` is still in effect (the
        // user hasn't yet explicitly opened the dock), late programmatic
        // opens — e.g. a docked wrapper's deferred visibility sync, a
        // plugin calling `showTab` during init — must not pop the dock
        // back open. Cleared by the user via toggleGlobalMenu /
        // openGlobalMenuMobile / View-menu toggle (vm.on callback).
        if (desired && this._sessionInitialHidden) {
            return false;
        }

        if (this._dockRequestedOpen === desired) {
            // Explicit intent still lands in the cache even when the live
            // state already matches (e.g. deferred sync opened the dock
            // before the user's own click could).
            if (persist) {
                this._syncingDockRequestedState = true;
                try {
                    this.visibilityManager?.set?.(desired);
                } finally {
                    this._syncingDockRequestedState = false;
                }
            }
            this._applyDockVisibility();
            return true;
        }

        this._dockRequestedOpen = desired;
        this._syncingDockRequestedState = true;

        try {
            // Explicit user intent persists via set() (writes the v::id
            // AppCache key so reloads restore the choice); derived/boot
            // transitions use the non-persisting on()/off().
            if (persist) {
                this.visibilityManager?.set?.(desired);
            } else if (desired) {
                this.visibilityManager?.on?.();
            } else {
                this.visibilityManager?.off?.();
            }
        } finally {
            this._syncingDockRequestedState = false;
        }

        this._applyDockVisibility();
        return true;
    }

    /** @private */
    _normalizeDockableTab(mainLayoutTab, options = undefined) {
        const wrapInDockableWindow = options?.wrapInDockableWindow !== false;

        if (!mainLayoutTab) return null;

        if (mainLayoutTab instanceof DockableWindow) {
            const wrapper = mainLayoutTab;
            wrapper._layout = this;
            const tab = wrapper.toMainLayoutTab();
            return { id: tab.id, tab, wrapper };
        }

        if (mainLayoutTab.__dockableWindow instanceof DockableWindow) {
            const wrapper = mainLayoutTab.__dockableWindow;
            wrapper._layout = this;
            const tab = wrapper.toMainLayoutTab();
            return { id: tab.id, tab, wrapper };
        }

        if (!wrapInDockableWindow) {
            const wrapper = new DockableWindow({
                id: mainLayoutTab.id,
                title: mainLayoutTab.title || mainLayoutTab.id,
                icon: mainLayoutTab.iconName || mainLayoutTab.icon || "ph-frame-corners",
                tabId: mainLayoutTab.id,
                tabTitle: mainLayoutTab.title || mainLayoutTab.id,
                tabIcon: mainLayoutTab.iconName || mainLayoutTab.icon || "ph-frame-corners",
                defaultMode: "tab",
                layout: this,
                visibilityManager: mainLayoutTab.visibilityManager,
                floating: mainLayoutTab.floating,
            }, ...(mainLayoutTab.body || []));
            const tab = wrapper.toMainLayoutTab();
            return { id: tab.id, tab, wrapper };
        }

        const wrapper = new DockableWindow({
            id: mainLayoutTab.id,
            title: mainLayoutTab.title || mainLayoutTab.id,
            icon: mainLayoutTab.iconName || mainLayoutTab.icon || "ph-frame-corners",
            tabId: mainLayoutTab.id,
            tabTitle: mainLayoutTab.title || mainLayoutTab.id,
            tabIcon: mainLayoutTab.iconName || mainLayoutTab.icon || "ph-frame-corners",
            defaultMode: "tab",
            layout: this,
            visibilityManager: mainLayoutTab.visibilityManager,
            floating: mainLayoutTab.floating,
            onModeChange: mode => {
                if (mode === "floating") {
                    this.detachDockableTab(mainLayoutTab.id);
                } else {
                    this.addDockableWindow(wrapper);
                }
                this._updateDockVisibility();
            }
        }, ...(mainLayoutTab.body || []));

        const tab = wrapper.toMainLayoutTab();
        return { id: tab.id, tab, wrapper };
    }

    /** @private */
    _resolveDockable(tabOrId) {
        const id = typeof tabOrId === "string" ? tabOrId : tabOrId?.id;
        if (!id) return null;
        return this._dockedWrappers.get(id)
            || this._wrapperRegistry.get(id)
            || tabOrId?.__dockableWindow
            || null;
    }

    /** ---- internals ---- */
    /**
     * @private
     * The dock's tab strip. `focusCacheKey` makes it reopen on the tab the user
     * last selected; `focusFilter` keeps that restore from landing on a tab the
     * user has hidden through the "View" dropdown.
     */
    _createMenu() {
        return new TabsMenu({
            id: `${this.id}-menu`,
            scrollableTabs: true,
            configMenu: true,
            focusCacheKey: `${this.id}-menu-focused`,
            focusFilter: (tab) => this._isTabVisible(tab),
        }, ...this._tabsArr);
    }

    /** @private */
    _ensureMenu() {
        if (!this._menu) {
            const menu = this._createMenu();
            this._menu = menu;
            this._setupMenuConfig(menu);
            if (this._dockEl) {
                menu.attachTo(this._dockEl);
                // Nothing to sync for an empty strip, and `create()` now builds
                // the menu before the layout is in the document — where focus /
                // close-button wiring has no nodes to work with. `addTab` runs
                // the sweep itself once a tab actually exists.
                if (this._tabsArr.length) this._syncMenuTabs();
            }
        }
    }

    /**
     * @private
     * Wire the tab strip's "…" config menu: the docked<->overlay toggle (former
     * corner pin) plus routing the generic hidden-panel reveal through this
     * dock's own visibility bookkeeping (`v::<id>` / _setTabVisibleState), so
     * the config menu stays in sync with the AppBar "View" dropdown.
     */
    _setupMenuConfig(menu) {
        if (!menu || menu.__configWired) return;
        menu.__configWired = true;

        menu.addConfigSection({
            id: "dock-behavior",
            title: $.t('main.menu.headerBehavior'),
            order: 10,
            build: () => {
                const docked = this._dockMode === "docked";
                return [{
                    id: "dock-pinned",
                    icon: docked ? "ph-push-pin" : "ph-push-pin-slash",
                    label: $.t('main.menu.dockPinned'),
                    selected: docked,
                    // Block body on purpose: setDockMode returns `true`, and a
                    // Dropdown item whose onClick returns `true` keeps the menu open.
                    onClick: () => { this.setDockMode(docked ? "overlay" : "docked"); },
                }];
            },
        });

        // Route hidden-panel detection/reveal through the dock's visibility store
        // (showTab also focuses the tab, opens the dock and refreshes the AppBar
        // "View" dropdown, keeping both surfaces in sync).
        menu._isTabHidden = (tab) => !this._isTabVisible(tab);
        menu._revealTab = (tab) => { if (tab?.id) this.showTab(tab.id); };
        menu._openTab = (tab) => { if (tab?.id) this.showTab(tab.id); };
    }

    _getMenuTabs() {
        return Object.values(this._menu?.tabs || {});
    }

    _isTabVisible(tab) {
        if (!tab) return false;
        if (typeof tab.hidden === "boolean") {
            return !tab.hidden;
        }
        if (typeof tab.visibilityManager?.is === "function") {
            return !!tab.visibilityManager.is();
        }
        return true;
    }

    _setTabVisibleState(tab, visible, persist = true) {
        if (!tab?.id) return false;

        tab.hidden = !visible;
        if (persist) APPLICATION_CONTEXT.AppCache.set(`v::${tab.id}`, !!visible);

        // The owning wrapper keeps its own VisibilityManager, and consumers read
        // THAT (not `tab.hidden`). Hand the decision over or it answers from the
        // boot-time cache value forever. `adoptTabVisibility` is a no-op when the
        // state already matches, which is what keeps the `_syncMenuTabs` sweep
        // and the wrapper's own open()/close() from cycling back here.
        this._resolveDockable(tab)?.adoptTabVisibility?.(visible);

        if (tab.headerButton?.setClass) {
            tab.headerButton.setClass("display", visible ? "" : "hidden");
        } else {
            const headerNode = tab.headerButton?.id ? document.getElementById(tab.headerButton.id) : null;
            if (headerNode) {
                headerNode.classList.toggle("hidden", !visible);
            }
        }

        if (tab.contentDiv?.setClass) {
            const shouldShowContent = visible && this._menu?._focused === tab.id;
            tab.contentDiv.setClass("display", shouldShowContent ? "" : "display-none");
        } else {
            const contentNode = tab.contentDiv?.id ? document.getElementById(tab.contentDiv.id) : null;
            if (contentNode) {
                const shouldShowContent = visible && this._menu?._focused === tab.id;
                contentNode.classList.toggle("display-none", !shouldShowContent);
            }
        }

        this._syncEmptyState();
        return true;
    }

    _hasVisibleTabs() {
        const tabs = this._getMenuTabs();
        const sourceTabs = tabs.length ? tabs : this._tabsArr;
        return sourceTabs.some(tab => this._isTabVisible(tab));
    }

    /**
     * @private
     * Whether any panel is registered at all, hidden or not. The distinction
     * from {@link _hasVisibleTabs} is what tells "this deployment ships no dock
     * panels" apart from "they are all hidden and can be brought back".
     */
    _hasTabs() {
        return this._getMenuTabs().length > 0 || this._tabsArr.length > 0;
    }

    _isDockEffectivelyVisible() {
        if (!this._dockRequestedOpen) return false;
        // An open dock with nothing in it is a legal state — it renders the
        // empty-state placeholder — but only after a user explicitly asked for
        // it (`_emptyOpenAllowed`). Boot-restored open state with no tabs yet
        // means the panels are still registering, not that the dock is empty.
        return this._hasVisibleTabs() || this._emptyOpenAllowed;
    }

    /**
     * @private
     * The dock's empty-state placeholder. Built once and reused: the two cases
     * it covers — nothing registered at all vs. everything hidden — differ only
     * in the icon, the copy and whether the reveal button is offered, so a tab
     * appearing or disappearing never rebuilds DOM.
     */
    _createEmptyState() {
        const icon = van.tags.i({
            class: "ph-light ph-ghost",
            "aria-hidden": "true",
            style: "font-size:2.75rem; line-height:1; opacity:0.5;",
        });
        const title = van.tags.strong({ style: "font-size:1rem;" }, $.t("main.globalMenu.emptyTitle"));
        const body = van.tags.p({ style: "max-width:24rem; font-size:0.85rem; opacity:0.7; margin:0;" });
        const revealButton = new Button({
            id: `${this.id}-empty-reveal`,
            size: Button.SIZE.SMALL,
            onClick: () => this.revealAllTabs(),
        }, $.t("main.globalMenu.showAllPanels")).create();

        const node = div({
            id: `${this.id}-empty`,
            class: "flex flex-col items-center justify-center text-center select-none w-full h-full",
            style: "gap:0.6rem; padding:2rem 1rem;",
        }, icon, title, body, revealButton);

        this._emptyStateEls = { node, icon, body, revealButton };
        return node;
    }

    /**
     * @private
     * Show the placeholder whenever the dock is open with no visible tab, and
     * keep its copy in step with *why* it is empty. Cheap enough to call from
     * every visibility mutation.
     */
    _syncEmptyState() {
        const show = this._isDockEffectivelyVisible() && !this._hasVisibleTabs();

        if (!show) {
            if (this._emptyStateEls?.node) this._emptyStateEls.node.style.display = "none";
            return;
        }

        if (!this._emptyStateEls) this._createEmptyState();
        const { node, icon, body, revealButton } = this._emptyStateEls;

        // The body node only exists once the menu is in the document; until then
        // there is nothing on screen to place the placeholder in either.
        const host = this.getDockBodyNode();
        if (host && node.parentNode !== host) host.appendChild(node);

        const recoverable = this._hasTabs();
        icon.className = recoverable ? "ph-light ph-eye-slash" : "ph-light ph-ghost";
        body.textContent = $.t(recoverable
            ? "main.globalMenu.emptyHiddenBody"
            : "main.globalMenu.emptyBody");
        revealButton.style.display = recoverable ? "" : "none";
        node.style.display = "";
    }

    _applyDockVisibility() {
        if (!this._dockEl || !this._handleEl || !this._viewerEl) return;

        this._syncEmptyState();

        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        // "menu available" = the user/plugins want the menu present. In docked
        // mode this means the dock is shown; in overlay mode it means the rail
        // is shown and the panel opens on hover/focus. An explicitly opened dock
        // with no visible tab stays available and shows the empty-state
        // placeholder — force-closing it here is what used to make the menu
        // look broken.
        const menuAvailable = this._isDockEffectivelyVisible();
        const overlay = this._dockMode === "overlay" && !narrow;

        if (!menuAvailable && this._isFullscreen) {
            this._closeFullscreen();
        }

        if (!menuAvailable) {
            this._resetOverlayState();
            this._dockEl.style.display = "none";
            this._dockEl.style.position = "relative";
            this._resetHandleStatic();
            this._handleEl.style.display = "none";
            this._setKnobVisible(false);
            this._viewerEl.style.flex = "1 1 100%";
            return;
        }

        if (overlay) {
            // Floating dock: never reflow the viewer. The rail is the resting
            // affordance; the panel is layered on top only while expanded (so a
            // hover-open panel is NOT hidden by the not-requested-open path).
            this._viewerEl.style.flex = "1 1 100%";
            this._setKnobVisible(true);

            if (this._overlayExpanded) {
                this.widthPx = this._clampDockWidth(this.widthPx);
                this._positionOverlayDock();
                this._dockEl.style.display = "";
                this._dockEl.style.width = `${this.widthPx}px`;
                this._dockEl.style.height = "100%";
                // Resize affordance for the floating panel: the flex handle is
                // useless here (dock is absolute), so mount it on the panel's
                // inner edge instead. Dragging it is wired in `_wireResize`.
                this._positionOverlayHandle();
            } else {
                this._resetHandleStatic();
                this._handleEl.style.display = "none";
                this._dockEl.style.display = "none";
            }
            return;
        }

        // Docked mode: dock is a flex sibling that pushes the viewer.
        this._resetOverlayState();
        this._resetHandleStatic();
        this._dockEl.style.position = "relative";
        this._dockEl.style.zIndex = "";
        this._dockEl.style.display = "";
        this._viewerEl.style.flex = "1 1 auto";
        this._applyVisibility();
    }

    /** @private mount the resize handle on the overlay panel's inner edge */
    _positionOverlayHandle() {
        const h = this._handleEl;
        if (!h) return;
        h.style.position = "absolute";
        h.style.top = "0";
        h.style.height = "100%";
        h.style.zIndex = "41"; // above the floating panel (z-index 40)
        // Wider hit area than the docked 4px flex handle, straddling the
        // panel's inner edge — a floating panel closes on mouseleave, so the
        // grab target must be easy to hit without slipping off the panel.
        const grabPx = 12;
        h.style.width = `${grabPx}px`;
        if (this.position === "left") {
            h.style.left = `${this.widthPx - grabPx / 2}px`;
            h.style.right = "";
        } else {
            h.style.right = `${this.widthPx - grabPx / 2}px`;
            h.style.left = "";
        }
        h.style.display = "";
    }

    /** @private return the resize handle to the flex flow (docked mode) */
    _resetHandleStatic() {
        const h = this._handleEl;
        if (!h) return;
        h.style.position = "";
        h.style.top = "";
        h.style.height = "";
        h.style.left = "";
        h.style.right = "";
        h.style.width = "";
        h.style.zIndex = "";
    }

    /** @private absolute-position the floating overlay dock on the outer edge */
    _positionOverlayDock() {
        const d = this._dockEl;
        d.style.position = "absolute";
        d.style.top = "0";
        d.style.height = "100%";
        d.style.zIndex = "40";
        if (this.position === "left") {
            d.style.left = "0";
            d.style.right = "";
        } else {
            d.style.right = "0";
            d.style.left = "";
        }
    }

    /** @private */
    _updateDockVisibility() {
        this._applyDockVisibility();
    }

    _getDockWidthLimit() {
        if (typeof window === "undefined") {
            return this.maxWidth;
        }

        const viewportWidth = Math.max(window.innerWidth || 0, this.minWidth);
        const safeViewportLimit = Math.max(this.minWidth, viewportWidth - 24);
        return Math.max(this.minWidth, Math.min(this.maxWidth, safeViewportLimit));
    }

    _clampDockWidth(width) {
        const parsed = Number(width);
        const fallback = Number.isFinite(parsed) ? parsed : this.minWidth;
        return Math.max(this.minWidth, Math.min(this._getDockWidthLimit(), fallback));
    }

    _persistDockWidth() {
        this.widthPx = this._clampDockWidth(this.widthPx);
        APPLICATION_CONTEXT.AppCache.set(this._widthCacheKey, this.widthPx);
    }

    /** @private threshold below which a resize drag snaps to fully collapsed */
    _collapseThresholdPx() {
        return this.minWidth * 0.5;
    }

    /** @private user-intent collapse: persisted, unlike the responsive narrow-viewport collapse */
    _setUserCollapsed(value, persist = true) {
        value = !!value;
        this.collapsed = value;
        this._userCollapsed = value;
        if (persist) {
            APPLICATION_CONTEXT.AppCache.set(this._collapsedCacheKey, value);
        }
        this._applyVisibility();
    }

    /** @private */
    _clearOverlayCloseTimer() {
        if (this._overlayCloseTimer) {
            clearTimeout(this._overlayCloseTimer);
            this._overlayCloseTimer = null;
        }
    }

    /**
     * Reveal the floating overlay panel (overlay mode only). Independent of
     * `_dockRequestedOpen` so the rail stays the resting affordance while the
     * panel shows on top. Guarded by `_isDockEffectivelyVisible()` so a hover
     * cannot resurrect a dock the AppBar.Chrome hide sweep turned off.
     * @private
     */
    _openOverlay() {
        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (this._dockMode !== "overlay" || narrow || !this._isDockEffectivelyVisible()) return;
        this._clearOverlayCloseTimer();
        if (this._overlayExpanded) return;
        this._overlayExpanded = true;
        this._bindOverlayDismiss(true);
        this._applyDockVisibility();
    }

    /** @private schedule an overlay close after a grace period (pointer back on the viewer) */
    _scheduleOverlayClose(delay = 900) {
        // Dragging the inner-edge resize handle moves the pointer off the panel;
        // don't let that close it mid-resize. The grace is long on purpose: an
        // accidental slip off the panel edge must be recoverable by moving back.
        if (this._dockMode !== "overlay" || !this._overlayExpanded
            || this._resizingOverlay || this._holdCount) return;
        this._clearOverlayCloseTimer();
        this._overlayCloseTimer = setTimeout(() => {
            this._overlayCloseTimer = null;
            if (!this._overlayHeldByPopup()) this._closeOverlay();
        }, delay);
    }

    /**
     * @private a dropdown opened from the panel is portaled to <body>; the
     * pointer travelling to it must not count as leaving the panel.
     */
    _overlayHeldByPopup() {
        return !!this._dockEl?.querySelector(".dropdown-open");
    }

    /** @private Escape / click-on-viewer dismissal, live only while the panel shows */
    _bindOverlayDismiss(bind) {
        if (typeof window === "undefined" || this._overlayDismissBound === bind) return;
        this._overlayDismissBound = bind;
        const method = bind ? "addEventListener" : "removeEventListener";
        // Capture phase on window: runs before a popup's own Escape handler
        // closes it, so `_overlayHeldByPopup` still sees that popup.
        window[method]("pointerdown", this._onOverlayDismissPointer, true);
        window[method]("keydown", this._onOverlayDismissKey, true);
    }

    /** @private drop every transient overlay state without touching the layout */
    _resetOverlayState() {
        this._clearOverlayCloseTimer();
        this._overlayExpanded = false;
        this._bindOverlayDismiss(false);
    }

    /** @private */
    _closeOverlay() {
        const wasExpanded = this._overlayExpanded;
        this._resetOverlayState();
        if (wasExpanded) this._applyDockVisibility();
    }

    /**
     * The live dock interaction mode ("docked" | "overlay"), resolved from the
     * runtime AppCache pin, session config, then default. Read this instead of
     * `getUiOption('globalMenuMode')` — the flag is a string and getUiOption is
     * boolean-only.
     * @returns {"docked"|"overlay"}
     */
    get dockMode() {
        return this._dockMode;
    }

    /**
     * Switch the dock between "docked" (pushes the viewer, stays open) and
     * "overlay" (hides to the edge rail, floats over the viewer on hover/focus).
     * The runtime choice persists to AppCache and overrides the session config
     * default on the next boot.
     * @param {"docked"|"overlay"} mode
     * @param {boolean} [persist=true]
     */
    setDockMode(mode, persist = true) {
        if (mode !== "docked" && mode !== "overlay") return false;
        if (this._dockMode === mode) return true;
        this._dockMode = mode;
        if (persist) {
            APPLICATION_CONTEXT.AppCache.set(this._modeCacheKey, mode);
        }
        this._resetOverlayState();

        if (mode === "docked") {
            // Re-enter the flow layout and reveal the pushing dock.
            this._dockEl.style.position = "relative";
            this._dockEl.style.zIndex = "";
            if (this._hasVisibleTabs() || this._emptyOpenAllowed) {
                if (this.collapsed) this._setUserCollapsed(false);
                this._setDockRequestedOpen(true, false, this._emptyOpenAllowed);
            }
        }
        // → overlay: keep _dockRequestedOpen so the rail shows; resting state is
        //   rail-only (panel closed) until hover/focus.

        this._updateDockAffordances();
        this._applyDockVisibility();
        return true;
    }

    /**
     * @private reflect the current dock mode on the edge rail.
     *
     * The pin toggle itself moved into the config menu, so `_pinBtn`/`_pinIcon`
     * no longer exist — their guard used to return early here and took the rail
     * tooltip with it.
     */
    _updateDockAffordances() {
        const docked = this._dockMode === "docked";
        const rail = this._knobEl;
        if (rail) {
            const rTitle = docked
                ? $.t("main.globalMenu.dragToOpen")
                : $.t("main.globalMenu.clickToOpen");
            rail.setAttribute("title", rTitle);
            rail.setAttribute("aria-label", rTitle);
            // Docked: the rail is a drag-to-size handle. Overlay: it is a
            // button — a resize cursor there told users nothing would open.
            rail.style.cursor = docked ? "col-resize" : "pointer";
        }
    }

    /** @private */
    _applyVisibility() {
        if (!this._dockEl || !this._isDockEffectivelyVisible()) return;

        const narrow = typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx;
        if (this._dockMode === "overlay" && !narrow) {
            // overlay geometry is owned by _applyDockVisibility / _openOverlay
            this._applyDockVisibility();
            return;
        }

        if (this._isFullscreen) {
            // The mobile fullscreen overlay owns the dock's geometry until
            // `_closeFullscreen` restores it. A narrow layout is permanently
            // `collapsed` (see `_applyResponsiveLayout`), so falling through
            // would set width/height to 0 and blank the panel on any incidental
            // re-layout — closing one of several tabs, a resize, a toolbar sync.
            this._dockEl.style.width = "100%";
            this._dockEl.style.height = "100%";
            this._handleEl.style.display = "none";
            this._setKnobVisible(false);
            return;
        }

        if (this.collapsed) {
            this._dockEl.style.width = "0px";
            this._dockEl.style.height = "0px";
            this._handleEl.style.display = "none";
            // reopen rail only makes sense on wide layouts — narrow viewports
            // use the fullscreen overlay / mobile bottom bar instead
            this._setKnobVisible(!narrow);
        } else {
            this.widthPx = this._clampDockWidth(this.widthPx);
            this._dockEl.style.width = `${this.widthPx}px`;
            this._dockEl.style.height = "";
            this._handleEl.style.display = "";
            this._setKnobVisible(false);
        }
    }

    /** @private */
    _setKnobVisible(visible) {
        if (!this._knobEl) return;
        this._knobEl.style.display = visible ? "" : "none";
    }

    /** @private */
    _applyResponsiveLayout() {
        if (!this._shellEl) return;
        const narrow = window.innerWidth < this.collapseBreakpointPx;

        this.widthPx = this._clampDockWidth(this.widthPx);

        this._shellEl.classList.toggle("flex-col", narrow);
        this._shellEl.classList.toggle("flex-row", !narrow);

        this._viewerEl.style.order = this.position === "left" ? "1" : "0";
        this._dockEl.style.order = this.position === "left" ? "0" : "2";

        if (narrow) {
            // default collapsed on narrow; fullscreen may be toggled separately
            this.collapsed = true;
        } else {
            // leaving narrow viewport: ensure any fullscreen overlay is closed and viewer restored
            if (this._isFullscreen) this._closeFullscreen();
            // restore the user's persisted collapse instead of force-expanding
            this.collapsed = this._userCollapsed;
        }

        this._applyDockVisibility();
    }

    registerToolbar(toolbar) {
        if (!toolbar?.id) return null;

        this._toolbars.set(toolbar.id, toolbar);

        // The toolbar self-initializes its embed preference from its persisted
        // value (if any) or its `defaultEmbedded` opt-in. Apply the deployment-
        // wide default on top when configured and the toolbar has no opt-in.
        if (this._toolbarEmbedWideEnabled && !toolbar.getEmbedPreference?.()) {
            toolbar.setEmbedPreference?.(true);
        }

        if (!toolbar.__mainLayoutVisibilityHooked && typeof toolbar.visibility?.set === "function") {
            const originalSet = toolbar.visibility.set.bind(toolbar.visibility);
            toolbar.visibility.set = (...args) => {
                const result = originalSet(...args);
                queueMicrotask(() => this._syncToolbars());
                return result;
            };
            toolbar.__mainLayoutVisibilityHooked = true;
        }

        if (!this._activeToolbarId) {
            this._activeToolbarId = toolbar.id;
        }

        this._syncToolbars();
        return toolbar;
    }

    unregisterToolbar(toolbarId) {
        if (!toolbarId) return false;
        this._toolbars.delete(toolbarId);
        if (this._activeToolbarId === toolbarId) {
            this._activeToolbarId = null;
        }
        this._syncToolbars();
        return true;
    }

    setToolbarEmbedding(enabled, position = undefined) {
        this._toolbarEmbedWideEnabled = !!enabled;
        if (position === "above" || position === "below") {
            this._toolbarEmbeddingPosition = position;
        }
        this._syncToolbars();
        return this._isToolbarEmbedActive();
    }

    setToolbarEmbeddingPosition(position) {
        if (position !== "above" && position !== "below") return false;
        this._toolbarEmbeddingPosition = position;
        this._syncToolbars();
        return true;
    }

    /** Intent: does this toolbar want to live in the app bar? (held on the toolbar) */
    getToolbarEmbedPreference(toolbarId) {
        return this._toolbars.get(toolbarId)?.getEmbedPreference?.() ?? false;
    }

    /** Effective state: is this toolbar currently shown in the embed host? */
    isToolbarEmbedded(toolbarId) {
        const tb = this._toolbars.get(toolbarId);
        return !!tb && tb.id === this._activeToolbarId
            && this.getToolbarEmbedPreference(toolbarId)
            && !this._toolbarEmbeddedCollapsed;
    }

    /**
     * Set a toolbar's embed preference. Embedding makes it the active embedded
     * toolbar, un-collapses the host, and ensures it is requested-visible.
     * The persisted preference survives the mobile bottom-bar relocation.
     */
    setToolbarEmbedded(toolbarId, embedded) {
        if (!toolbarId) return false;
        const tb = this._toolbars.get(toolbarId);
        // Preference lives on the toolbar (works even when AppCache is bypassed).
        tb?.setEmbedPreference?.(embedded);
        if (embedded) {
            this._activeToolbarId = toolbarId;
            APPLICATION_CONTEXT.AppCache.set(`${this.id}-active-toolbar`, toolbarId);
            this._toolbarEmbeddedCollapsed = false;
            APPLICATION_CONTEXT.AppCache.set(`${this.id}-toolbar-embedded-collapsed`, "false");
            if (tb && !(tb.isRequestedVisible?.() ?? true)) tb.visibility?.on?.();
        }
        this._syncToolbars();
        return true;
    }

    /** Toolbars whose persisted preference is "embedded" (switcher candidates). */
    _getEmbeddedToolbars() {
        return this._getRegisteredToolbars().filter(tb => this.getToolbarEmbedPreference(tb.id));
    }

    /**
     * Resolve a toolbar's effective slot. `appbar`/`bottombar` mean it occupies
     * the shared host; `floating` is a toolbar the user has not pinned; `hidden`
     * covers embedded-but-not-active and not-requested-visible toolbars. Room
     * is not a factor: a docked toolbar wider than its host scrolls inside it.
     */
    _resolveToolbarSlot(toolbar, ctx) {
        const requestedVisible = toolbar.isRequestedVisible?.() ?? true;
        // Phones: floating toolbars don't work, so every VISIBLE toolbar embeds
        // into the bottom bar (active shown, others reachable via the switcher),
        // regardless of the desktop app-bar pin preference.
        if (ctx.mobile) {
            if (!requestedVisible) return "hidden";
            return toolbar.id === ctx.activeId ? "bottombar" : "hidden";
        }
        // Desktop: only pinned toolbars dock into the app bar; others float.
        const pref = this.getToolbarEmbedPreference(toolbar.id);
        if (!pref) return "floating";
        if (!requestedVisible) return "hidden";
        return toolbar.id === ctx.activeId ? "appbar" : "hidden";
    }

    _parkToolbar(toolbar, target) {
        const root = toolbar.getRootNode?.();
        if (root && target && root.parentNode !== target) target.appendChild(root);
    }

    _mountToolbarHostInAppBar() {
        const slot = globalThis.USER_INTERFACE?.AppBar?.ToolbarSlot;
        if (!slot?.getNode?.() || !this._toolbarHostBarEl) return false;
        slot.mount(this._toolbarHostBarEl);
        // Blend into the 35px bar: no chrome (the bar is already glass), natural
        // height (~32px buttons) so it fits and centers via the bar. A toolbar
        // wider than the slot scrolls horizontally inside it — scrollbar hidden
        // (it would eat the bar's height), wheel/touch scroll and faded edges
        // instead (.xopat-appbar-toolbar-scroll in custom.css). Toolbar popups
        // detect the clipping ancestor and portal to <body>, so they still open
        // below the bar.
        this._toolbarHostBarEl.className = "items-center gap-1 px-1 w-full min-w-0";
        this._toolbarContentEl.classList.remove("xopat-mobile-toolbar-scroll");
        this._toolbarContentEl.classList.add("xopat-appbar-toolbar-scroll");
        this._toolbarContentEl.style.overflowY = "hidden";
        this._toolbarContentEl.style.flexWrap = "nowrap";
        // A faint well behind the toolbar *only* (the host bar is w-full and
        // would tint the whole remaining strip). Without it a docked toolbar is
        // indistinguishable from the app bar's own controls. The switcher and
        // the un-dock button are host siblings and stay outside the well, which
        // is what makes it read as "the toolbar is seated here".
        this._toolbarContentEl.classList.add("xopat-toolbar-dock-well", "px-1");
        this._toolbarContentEl.style.overflowX = "auto";
        // Collapse-to-peek is a phone affordance only; on the app bar the user
        // un-docks instead, so hide the collapse arrow here. The un-dock button
        // is meaningful on desktop (pops the toolbar back to floating).
        if (this._toolbarCollapseBtn) this._toolbarCollapseBtn.style.display = "none";
        if (this._toolbarFloatBtn) this._toolbarFloatBtn.style.display = "";
        return true;
    }

    _mountToolbarHostInBottomBar() {
        const mb = globalThis.USER_INTERFACE?.MobileBottomBar;
        if (!mb?.mountToolbarHost || !this._toolbarHostBarEl) return false;
        mb.mountToolbarHost(this._toolbarHostBarEl);
        // Own full-width row in the bottom bar; the content scrolls horizontally
        // when the toolbar is wider than the phone (there's vertical room here).
        // The marker class turns the native scrollbar into a clean, arrow-less,
        // touch-swipe scroll (see .xopat-mobile-toolbar-scroll in custom.css).
        this._toolbarHostBarEl.className = "items-center gap-1 w-full px-1 py-1 min-w-0";
        // the well is an app-bar affordance; the bottom bar is already its own row
        this._toolbarContentEl.classList.remove("xopat-toolbar-dock-well", "px-1", "xopat-appbar-toolbar-scroll");
        this._toolbarContentEl.classList.add("xopat-mobile-toolbar-scroll");
        this._toolbarContentEl.style.overflowX = "auto";
        this._toolbarContentEl.style.overflowY = ""; // the class scrolls tall toolbars vertically
        this._toolbarContentEl.style.flexWrap = "nowrap";
        if (this._toolbarCollapseBtn) this._toolbarCollapseBtn.style.display = "";
        // Floating toolbars never render on phones (every visible toolbar embeds
        // into the bottom bar), so the un-dock button is a dead control here.
        if (this._toolbarFloatBtn) this._toolbarFloatBtn.style.display = "none";
        return true;
    }

    _detachToolbarHost() {
        const el = this._toolbarHostBarEl;
        this._toolbarContentEl?.classList.remove("xopat-toolbar-dock-well", "px-1", "xopat-appbar-toolbar-scroll");
        this._toolbarHostShownId = null;
        if (el?.parentNode) el.parentNode.removeChild(el);
        globalThis.USER_INTERFACE?.MobileBottomBar?.unmountToolbarHost?.(el);
    }

    toggleEmbeddedToolbarCollapsed(force = undefined) {
        this._toolbarEmbeddedCollapsed = typeof force === "boolean"
            ? force
            : !this._toolbarEmbeddedCollapsed;

        if (!this._toolbarEmbeddedCollapsed) {
            this._ensureActiveToolbarVisible();
        }

        APPLICATION_CONTEXT.AppCache.set(
            `${this.id}-toolbar-embedded-collapsed`,
            this._toolbarEmbeddedCollapsed ? "true" : "false"
        );
        this._syncToolbars();
        return this._toolbarEmbeddedCollapsed;
    }

    openEmbeddedToolbar() {
        if (!this._toolbars.size) return false;
        this._ensureActiveToolbarVisible();
        this._toolbarEmbeddedCollapsed = false;
        APPLICATION_CONTEXT.AppCache.set(`${this.id}-toolbar-embedded-collapsed`, "false");
        this._syncToolbars();
        return true;
    }

    closeEmbeddedToolbar() {
        if (!this._toolbars.size) return false;
        this._toolbarEmbeddedCollapsed = true;
        APPLICATION_CONTEXT.AppCache.set(`${this.id}-toolbar-embedded-collapsed`, "true");
        this._syncToolbars();
        return true;
    }

    _isToolbarEmbedActive(width = window.innerWidth) {
        return width < this.collapseBreakpointPx || this._toolbarEmbedWideEnabled;
    }

    _getRegisteredToolbars() {
        return Array.from(this._toolbars.values());
    }

    _getRequestedVisibleToolbars() {
        return this._getRegisteredToolbars().filter(toolbar => toolbar?.isRequestedVisible?.() ?? true);
    }

    _ensureActiveToolbarId(toolbars = undefined) {
        const list = Array.isArray(toolbars) ? toolbars : this._getRegisteredToolbars();
        const active = list.find(toolbar => toolbar.id === this._activeToolbarId);
        if (active) return active.id;

        this._activeToolbarId = list[0]?.id || null;
        if (this._activeToolbarId) {
            APPLICATION_CONTEXT.AppCache.set(`${this.id}-active-toolbar`, this._activeToolbarId);
        }
        return this._activeToolbarId;
    }

    _ensureActiveToolbarVisible() {
        const activeId = this._ensureActiveToolbarId(this._getRegisteredToolbars());
        if (!activeId) return false;

        const toolbar = this._toolbars.get(activeId);
        if (!toolbar) return false;

        if (!(toolbar.isRequestedVisible?.() ?? true)) {
            toolbar.visibility?.on?.();
        }
        return true;
    }

    _setActiveToolbar(id, ensureVisible = false) {
        if (!id || !this._toolbars.has(id)) return false;

        this._activeToolbarId = id;
        APPLICATION_CONTEXT.AppCache.set(`${this.id}-active-toolbar`, id);

        if (ensureVisible) {
            this._toolbars.get(id)?.visibility?.on?.();
        }

        this._syncToolbars();
        return true;
    }

    _rebuildToolbarSwitcher(toolbars) {
        if (!this._toolbarDropdown || !this._toolbarSwitcherWrap) return;

        // The switcher only makes sense when there are 2+ embedded toolbars to
        // swap between; hide it otherwise so a lone toolbar shows no stray icon.
        this._toolbarSwitcherWrap.style.display = toolbars.length > 1 ? "" : "none";

        this._toolbarDropdown.clear();
        toolbars.forEach(toolbar => {
            const meta = toolbar.getEmbeddedMeta?.() || {
                id: toolbar.id,
                title: toolbar.id,
                icon: "ph-wrench"
            };

            this._toolbarDropdown.addItem({
                id: meta.id,
                icon: meta.icon,
                label: meta.title,
                onClick: () => {
                    this._setActiveToolbar(meta.id, true);
                }
            });
        });

        this._toolbarDropdown.setSelected?.(this._ensureActiveToolbarId(toolbars));
    }

    _mountToolbarHost(showHost = true) {
        if (!this._toolbarHostBarEl || !this._toolbarAboveEl || !this._toolbarBelowEl) return;

        const target = this._toolbarEmbeddingPosition === "above" ? this._toolbarAboveEl : this._toolbarBelowEl;
        if (this._toolbarHostBarEl.parentNode !== target) {
            target.appendChild(this._toolbarHostBarEl);
        }

        this._toolbarAboveEl.style.display = showHost && this._toolbarEmbeddingPosition === "above" ? "" : "none";
        this._toolbarBelowEl.style.display = showHost && this._toolbarEmbeddingPosition === "below" ? "" : "none";
    }

    _positionPeekButton(mobile = window.innerWidth < this.collapseBreakpointPx) {
        if (!this._toolbarPeekEl) return;
        this._toolbarPeekEl.style.top = "";
        this._toolbarPeekEl.style.bottom = "";

        // Anchor the peek tab just under the app bar (desktop) or just above the
        // mobile bottom bar — wherever the embedded host lives when collapsed.
        if (mobile) {
            const bottomBarHeight = document.getElementById("bottom-container")?.offsetHeight || 0;
            this._toolbarPeekEl.style.bottom = `${bottomBarHeight + 8}px`;
        } else {
            const topOffset = (document.getElementById("top-container")?.offsetHeight || 35) + 8;
            this._toolbarPeekEl.style.top = `${topOffset}px`;
        }
    }

    _syncToolbars() {
        if (!this._toolbarFloatingEl || !this._toolbarHiddenEl || !this._toolbarContentEl) return;

        this._ensureToolbarSlotRoomSub();

        const allToolbars = this._getRegisteredToolbars();
        const mobile = window.innerWidth < this.collapseBreakpointPx;

        // Legacy above/below viewer hosts are unused by the new flow (the embed
        // target is the app bar, or the bottom bar on mobile).
        this._toolbarAboveEl.style.display = "none";
        this._toolbarBelowEl.style.display = "none";

        // Mobile global-window overlay: park everything hidden (existing behavior).
        if (this._shouldHideToolbarsForMobileGlobalWindow()) {
            this._toolbarFloatingEl.style.display = "none";
            this._toolbarHostBarEl.style.display = "none";
            this._toolbarPeekEl.style.display = "none";
            this._detachToolbarHost();
            for (const toolbar of allToolbars) {
                toolbar.setManagedVisible?.(false);
                this._parkToolbar(toolbar, this._toolbarHiddenEl);
            }
            return;
        }

        // Switcher candidate set: on a phone every visible toolbar (floating is
        // unavailable there); on desktop only the pinned ones.
        const embeddedToolbars = mobile
            ? allToolbars.filter(tb => tb.isRequestedVisible?.() ?? true)
            : this._getEmbeddedToolbars();
        const embeddedVisible = embeddedToolbars.filter(tb => tb.isRequestedVisible?.() ?? true);
        let activeId = this._ensureActiveToolbarId(embeddedToolbars);
        if (embeddedVisible.length && !embeddedVisible.some(tb => tb.id === activeId)) {
            activeId = embeddedVisible[0].id;
            this._activeToolbarId = activeId;
            APPLICATION_CONTEXT.AppCache.set(`${this.id}-active-toolbar`, activeId);
        }

        const ctx = { mobile, activeId };

        // Route every toolbar to its effective slot. On mobile the floating
        // container is hidden (floating toolbars don't show on phones; the
        // embedded one relocates into the bottom bar).
        this._toolbarFloatingEl.style.display = mobile ? "none" : "";
        let activeSlot = null;
        for (const toolbar of allToolbars) {
            const slot = this._resolveToolbarSlot(toolbar, ctx);
            if (toolbar.id === activeId) activeSlot = slot;
            this._applyToolbarSlot(toolbar, slot);
        }

        // Host bar (switcher + active toolbar content) placement. Collapse-to-
        // peek only applies in the mobile bottom bar; the app bar never collapses.
        const embeddable = activeSlot === "appbar" || activeSlot === "bottombar";
        const collapsed = activeSlot === "bottombar" && this._toolbarEmbeddedCollapsed;
        const showHost = embeddable && !collapsed;
        const showPeek = embeddable && collapsed;

        if (showHost) {
            const mounted = mobile ? this._mountToolbarHostInBottomBar() : this._mountToolbarHostInAppBar();
            this._rebuildToolbarSwitcher(embeddedToolbars);
            this._toolbarHostBarEl.style.display = mounted ? "flex" : "none";
            // a different toolbar starts from its first tool, not the previous one's offset
            if (this._toolbarHostShownId !== activeId) {
                this._toolbarHostShownId = activeId;
                this._toolbarContentEl.scrollLeft = 0;
            }
            this._refreshToolbarScrollEdges?.();
        } else {
            this._toolbarHostBarEl.style.display = "none";
            this._detachToolbarHost();
        }

        this._positionPeekButton(mobile);
        this._toolbarPeekEl.style.display = showPeek ? "" : "none";
    }

    /** Apply embedded/floating styles and re-parent a toolbar for its slot. */
    _applyToolbarSlot(toolbar, slot) {
        switch (slot) {
            case "appbar":
                // App bar never collapses — always show in the host.
                toolbar.setEmbeddedMode?.(true);
                toolbar.setManagedVisible?.(true);
                this._parkToolbar(toolbar, this._toolbarContentEl);
                toolbar.onLayoutChange?.({ width: window.innerWidth });
                break;
            case "bottombar":
                toolbar.setEmbeddedMode?.(true);
                if (this._toolbarEmbeddedCollapsed) {
                    toolbar.setManagedVisible?.(false);
                    this._parkToolbar(toolbar, this._toolbarHiddenEl);
                } else {
                    toolbar.setManagedVisible?.(true);
                    this._parkToolbar(toolbar, this._toolbarContentEl);
                }
                toolbar.onLayoutChange?.({ width: window.innerWidth });
                break;
            case "floating":
                toolbar.setEmbeddedMode?.(false);
                toolbar.setManagedVisible?.(toolbar.isRequestedVisible?.() ?? true);
                toolbar.onLayoutChange?.({ width: window.innerWidth });
                this._parkToolbar(toolbar, this._toolbarFloatingEl);
                break;
            case "hidden":
            default:
                toolbar.setManagedVisible?.(false);
                this._parkToolbar(toolbar, this._toolbarHiddenEl);
                break;
        }
    }

    /** Subscribe once to app-bar slot width changes so the docked toolbar's
     * faded-edge hint follows bar pressure that isn't a window resize (tab
     * open, badge, etc.). Routing does not depend on the slot width. */
    _ensureToolbarSlotRoomSub() {
        if (this._toolbarSlotRoomUnsub) return;
        const slot = globalThis.USER_INTERFACE?.AppBar?.ToolbarSlot;
        if (!slot?.getNode?.() || typeof slot.onRoom !== "function") return;
        this._toolbarSlotRoomUnsub = slot.onRoom(() => this._refreshToolbarScrollEdges?.());
    }

    _buildToolbarHost() {
        if (this._toolbarAboveEl) return;

        // Containers are built with Van.js tags (the component-system primitive
        // already used by create()); geometry/visibility is driven imperatively
        // on the returned nodes, so the node refs below are kept as-is.
        this._toolbarAboveEl = div({ id: `${this.id}-toolbar-host-above`, class: "shrink-0 px-1 pt-1" });
        this._toolbarBelowEl = div({ id: `${this.id}-toolbar-host-below`, class: "shrink-0 px-1 pb-1" });

        this._toolbarFloatingEl = div({ id: "toolbars-container", class: "absolute inset-0 pointer-events-none" });
        this._toolbarFloatingEl.style.zIndex = "980";

        this._toolbarHiddenEl = div({ id: `${this.id}-toolbar-hidden` });

        this._toolbarDropdown = new Dropdown({
            id: `${this.id}-toolbar-switcher`,
            parentId: this.id,
            title: $.t("toolbar.switch"),
            icon: "ph-arrows-left-right",
            items: []
        });
        this._toolbarDropdown.iconOnly();

        this._toolbarHostBarEl = div({
            id: `${this.id}-toolbar-host-bar`,
            class: "items-center gap-1 glass border border-base-300 rounded-md shadow-sm px-1 py-1 max-w-full w-full justify-between"
        });

        this._toolbarSwitcherWrap = div({ style: "flex-shrink:0;" }, this._toolbarDropdown.create());

        // The toolbar lives here; the switcher and un-dock button (host siblings)
        // stay fixed/visible while this strip scrolls horizontally when the
        // toolbar is wider than its host. Scrollbar styling is set per host
        // (see the two _mountToolbarHostIn* methods).
        this._toolbarContentEl = div({
            id: `${this.id}-toolbar-content`,
            class: "min-w-0",
            style: "display:flex; align-items:center;"
        });
        // Wheel → horizontal only in the app bar: the bottom-bar host also
        // scrolls vertically, and the wheel must keep doing that there.
        bindHorizontalWheel(this._toolbarContentEl, {
            when: () => this._toolbarContentEl.classList.contains("xopat-appbar-toolbar-scroll")
        });
        this._refreshToolbarScrollEdges = trackScrollEdges(this._toolbarContentEl);

        // Detach (un-dock) the active embedded toolbar back to floating. This is
        // the embedded-mode counterpart of each toolbar's floating "dock" button.
        // ph-push-pin-slash, not a generic "pop out" glyph: it mirrors the
        // ph-push-pin the user pressed to dock (toolbar.mjs) and the pin/pin-slash
        // pair already used by the side-menu tabs, so the round trip reads.
        this._toolbarFloatBtn = new Button({
            base: "btn btn-ghost btn-xxs",
            extraProperties: { type: "button", title: $.t("toolbar.float") },
            onClick: event => {
                event.preventDefault();
                event.stopPropagation();
                if (this._activeToolbarId) this.setToolbarEmbedded(this._activeToolbarId, false);
            }
        }, iconComponentFor("ph-push-pin-slash")).create();
        this._toolbarFloatBtn.style.flexShrink = "0";

        this._toolbarCollapseBtn = new Button({
            base: "btn btn-ghost btn-xs",
            extraProperties: { type: "button", title: $.t("toolbar.collapse") },
            onClick: event => {
                event.preventDefault();
                event.stopPropagation();
                this.toggleEmbeddedToolbarCollapsed(true);
            }
        }, iconComponentFor("ph-caret-up")).create();

        this._toolbarHostBarEl.append(this._toolbarSwitcherWrap, this._toolbarContentEl, this._toolbarFloatBtn, this._toolbarCollapseBtn);

        this._toolbarPeekEl = new Button({
            id: `${this.id}-toolbar-peek`,
            base: "btn btn-sm",
            extraProperties: { type: "button", title: $.t("toolbar.open") },
            onClick: event => {
                event.preventDefault();
                event.stopPropagation();
                this.openEmbeddedToolbar();
            }
        }, iconComponentFor("ph-caret-left")).create();
        this._toolbarPeekEl.style.position = "fixed";
        this._toolbarPeekEl.style.right = "-6px";
        this._toolbarPeekEl.style.zIndex = "995";
        this._toolbarPeekEl.style.borderTopRightRadius = "0";
        this._toolbarPeekEl.style.borderBottomRightRadius = "0";
        this._toolbarPeekEl.style.paddingLeft = "0.6rem";
        this._toolbarPeekEl.style.paddingRight = "0.7rem";

        queueMicrotask(() => {
            const btn = document.getElementById(this._toolbarDropdown.headerButton.id);
            if (btn) {
                btn.classList.add("btn", "btn-sm");
                btn.style.minHeight = "2rem";
                btn.style.height = "2rem";
                btn.style.width = "2rem";
                btn.style.padding = "0.35rem";
            }
        });
    }

    _ensureViewCategory() {
        const view = globalThis.USER_INTERFACE.AppBar.View;
        if (!view?.structure) return null;

        if (!view.structure[this._dockViewTabCategory]) {
            view.structure[this._dockViewTabCategory] = {
                id: "global-menu-tabs",
                label: $.t("main.bar.globalMenus"),
                icon: "ph-tabs",
                section: "global-windows",
            };
            view._visualMenuNeedsRefresh = true;
        }

        return view;
    }

    _shouldHideToolbarsForMobileGlobalWindow() {
        return this._isFullscreen && window.innerWidth < this.collapseBreakpointPx;
    }

    _registerTabInView(tab) {
        if (!tab?.id || this._registeredTabViewIds.has(tab.id)) return;
        const view = this._ensureViewCategory();
        if (!view) return;

        const wrapper = this._resolveDockable(tab);
        const viewRegistration = wrapper?.getViewRegistration?.();

        view.registerViewComponent(this._dockViewTabCategory, {
            id: viewRegistration?.id || tab.id,
            title: viewRegistration?.title || tab.title || tab.id,
            icon: viewRegistration?.icon || tab.iconName || tab.icon || "ph-frame-corners",
            visibilityManager: {
                // Reflects what the user actually sees: a tab is "on" only
                // when the dock is currently open AND the tab itself is
                // unhidden. Without this, a `globalMenu:false` session
                // would render every tab row as checked even though the
                // dock (and the tab inside it) is invisible.
                is: () => this._isDockEffectivelyVisible() && this._isTabVisible(tab),
                set: next => next
                    ? this.showTab(tab.id)
                    : this.hideTab(tab.id),
                // Opt this tab out of the AppBar.Chrome "hide all UI" sweep: the
                // dock *container* VM already hides every tab with it (dock goes
                // display:none). Letting Chrome also off() each tab individually
                // (a) fires hideTab → persists `v::tabId=false` (transient state
                // leaking into AppCache) and (b) snapshots is()=false because the
                // container is offed first, so show() never restores them and the
                // dock force-closes on empty `_hasVisibleTabs()`. Pinning defers
                // the tab's hide/show entirely to its container.
                isPinned: () => true
            }
        });

        this._registeredTabViewIds.add(tab.id);
    }

    _syncMenuTabs() {
        if (!this._menu) return;
        this._ensureViewCategory();
        for (const tab of this._getMenuTabs()) {
            this._setTabVisibleState(tab, this._isTabVisible(tab));
            this._attachCloseButton(tab);
            this._registerTabInView(tab);
        }
        this._ensureFocusedVisibleTab();
        this._reserveHeaderPinSpace();
        this._syncEmptyState();
        USER_INTERFACE?.AppBar?.View && (USER_INTERFACE.AppBar.View._visualMenuNeedsRefresh = true);
    }

    /**
     * Pad the tab strip on the side the docked↔overlay pin occupies so the
     * absolutely-positioned pin (dock inner corner) never overlaps the first tab.
     * @private
     */
    _reserveHeaderPinSpace() {
        const header = this._menu && document.getElementById(`${this._menu.id}-header`);
        if (!header) return;
        const side = this.position === "left" ? "paddingRight" : "paddingLeft";
        header.style[side] = "1.6rem";
    }

    _ensureFocusedVisibleTab() {
        if (!this._menu || typeof this._menu.focus !== "function") return;

        const focusedId = this._menu._focused;
        const focusedTab = focusedId ? this._menu.tabs?.[focusedId] : null;
        if (focusedTab && this._isTabVisible(focusedTab)) {
            return;
        }

        const nextVisible = this._getMenuTabs().find(tab => this._isTabVisible(tab));
        if (nextVisible?.id) {
            // Derived fallback, never a user choice — must not be remembered.
            this._menu.focus(nextVisible.id, false);
            this._setTabVisibleState(nextVisible, true);
            return;
        }

        this._menu.unfocusAll?.();
    }

    _attachCloseButton(tab) {
        const headerId = tab?.headerButton?.id;
        if (!headerId) return;

        const headerEl = document.getElementById(headerId);
        if (!headerEl || headerEl.querySelector(`[data-main-layout-close="${tab.id}"]`)) return;

        headerEl.style.position = headerEl.style.position || "relative";

        const closeButton = new Button({
            base: "btn btn-ghost btn-xs",
            extraProperties: {
                type: "button",
                title: $.t("common.Close"),
                "data-main-layout-close": tab.id
            },
            onClick: event => {
                event.preventDefault();
                event.stopPropagation();
                this.hideTab(tab.id);
            }
        }, "×").create();
        closeButton.style.position = "absolute";
        closeButton.style.top = "-1px";
        closeButton.style.right = "0px";
        closeButton.style.minHeight = "1rem";
        closeButton.style.height = "1rem";
        closeButton.style.width = "1rem";
        closeButton.style.padding = "0";
        closeButton.style.lineHeight = "1";

        headerEl.append(closeButton);
    }

    /** @private */
    _wireResize() {
        if (!this._handleEl) return;
        let drag = false, startX = 0, startW = 0, previewCollapsed = false;

        const overlayMode = () => this._dockMode === "overlay"
            && !(typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx);

        const onMove = e => {
            if (!drag) return;
            const dx = e.clientX - startX;
            const newW = this.position === "left" ? startW + dx : startW - dx;

            if (overlayMode()) {
                // Floating panel resize: clamp only, never snap-collapse (the
                // overlay resting state is the rail, not a 0px dock). Keep it
                // open and move the handle to follow the inner edge.
                this._clearOverlayCloseTimer();
                this.widthPx = this._clampDockWidth(newW);
                this._dockEl.style.width = `${this.widthPx}px`;
                this._positionOverlayHandle();
                e.preventDefault();
                return;
            }

            if (newW < this._collapseThresholdPx()) {
                // dragged well past the minimum: snap-preview the fully
                // collapsed state; widthPx keeps the last real width so
                // reopening restores it
                previewCollapsed = true;
                this._dockEl.style.width = "0px";
            } else {
                previewCollapsed = false;
                this.widthPx = this._clampDockWidth(newW);
                this._dockEl.style.width = `${this.widthPx}px`;
            }
            e.preventDefault();
        };
        const onUp = () => {
            drag = false;
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
            if (this._resizingOverlay) {
                this._resizingOverlay = false;
                this._persistDockWidth();
                return;
            }
            if (previewCollapsed) {
                previewCollapsed = false;
                this._setUserCollapsed(true);
            } else {
                this._persistDockWidth();
            }
        };

        this._handleEl.addEventListener("mousedown", e => {
            if (!this._isDockEffectivelyVisible()) return;
            // Overlay: only resizable while the panel is revealed; docked: only
            // while not collapsed (collapsed uses the rail to reopen).
            if (overlayMode() ? !this._overlayExpanded : this.collapsed) return;
            drag = true;
            this._resizingOverlay = overlayMode();
            if (this._resizingOverlay) this._clearOverlayCloseTimer();
            startX = e.clientX;
            startW = this._dockEl.getBoundingClientRect().width;
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
            e.preventDefault();
        });
    }

    /**
     * Wire the collapsed-state edge knob: click reopens at the persisted
     * width, dragging it inward live-resizes and snaps open past the
     * collapse threshold (mirror of the handle's snap-close).
     * @private
     */
    _wireKnob() {
        if (!this._knobEl) return;
        let drag = false, startX = 0, moved = false;

        const overlayMode = () => this._dockMode === "overlay"
            && !(typeof window !== "undefined" && window.innerWidth < this.collapseBreakpointPx);

        const onMove = e => {
            if (!drag) return;
            if (Math.abs(e.clientX - startX) > 3) moved = true;
            const shellRect = this._shellEl.getBoundingClientRect();
            const candidate = this.position === "left"
                ? e.clientX - shellRect.left
                : shellRect.right - e.clientX;

            if (overlayMode()) {
                // Drag resizes the floating overlay panel; keep it open meanwhile.
                this._clearOverlayCloseTimer();
                if (candidate >= this._collapseThresholdPx()) {
                    this.widthPx = this._clampDockWidth(candidate);
                    if (this._overlayExpanded) {
                        this._dockEl.style.width = `${this.widthPx}px`;
                    } else {
                        this._openOverlay();
                    }
                }
                e.preventDefault();
                return;
            }

            if (candidate >= this._collapseThresholdPx()) {
                if (this.collapsed) {
                    // live-expand; persisted on mouseup
                    this.collapsed = false;
                    this._applyVisibility();
                }
                this.widthPx = this._clampDockWidth(candidate);
                this._dockEl.style.width = `${this.widthPx}px`;
            } else if (!this.collapsed) {
                // dragged back into the collapse zone
                this.collapsed = true;
                this._applyVisibility();
            }
            e.preventDefault();
        };
        const onUp = () => {
            drag = false;
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);

            if (overlayMode()) {
                if (!moved) this._openOverlay();
                else this._persistDockWidth();
                return;
            }

            if (!moved) {
                this._setUserCollapsed(false);
            } else {
                this._setUserCollapsed(this.collapsed);
                if (!this.collapsed) this._persistDockWidth();
            }
        };

        this._knobEl.addEventListener("mousedown", e => {
            if (!this._isDockEffectivelyVisible()) return;
            drag = true;
            moved = false;
            startX = e.clientX;
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
            e.preventDefault();
        });

        // Overlay-mode reveal is a click on the rail (mouseup above) or
        // Enter / Space on it — never hover: the rail is the side menu's
        // neighbour, and a pointer on its way to that menu's scrollbar passes
        // over or stops on it.
        //
        // Closing follows the pointer, after a grace that returning to the
        // panel cancels. It is keyed on the pointer *arriving on the viewer*,
        // not on it leaving the panel: a leave also fires
        // towards the resize handle, a dropdown portaled to <body>, or off the
        // window edge the menu sits on — none of which mean "done with it".
        const hold = () => {
            if (overlayMode() && this._overlayExpanded) this._clearOverlayCloseTimer();
        };
        const leave = () => { if (overlayMode()) this._scheduleOverlayClose(); };
        this._knobEl.addEventListener("keydown", e => {
            if (!overlayMode() || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            this._openOverlay();
        });
        this._knobEl.addEventListener("mouseenter", hold);
        this._dockEl.addEventListener("mouseenter", hold);
        this._dockEl.addEventListener("focusin", hold);
        this._handleEl.addEventListener("mouseenter", hold);
        this._viewerEl.addEventListener("mouseenter", leave);
        // Keyboard: focus moving from the panel into the viewer.
        this._viewerEl.addEventListener("focusin", leave);
    }

    /**
     * Create and return the root layout element. This builds the viewer area,
     * top/bottom menus containers, and the side dock with resizable handle.
     * @returns {HTMLElement} Root element to attach to the DOM.
     */
    create() {
        this._buildToolbarHost();

        // --- viewer core (IDs unchanged) ---
        const osd = div({ id:"osd", style:"position: absolute; top: 0; left: 0; right: 0; bottom: 0; pointer-events:auto;", class:"grow relative w-full overflow-hidden" });
        const viewerSurface = div(
            { class:"relative flex-1 min-h-0" },
            osd,
            new RawHtml(null, `<div id="fullscreen-menu" class="bg-base-100"></div>`).create(),
            this._toolbarFloatingEl
        );
        const viewerWrap = div(
            { class:"relative flex-1 min-w-0 min-h-0 flex flex-col" },
            this._toolbarAboveEl,
            viewerSurface,
            this._toolbarBelowEl,
            this._toolbarHiddenEl
        );

        const topSide = new Div({ id: "top-side-wrapper" }, new RawHtml(null, `
            <div id="top-side" class="flex-row w-full glass" style="display: flex; position: relative; align-items: center; height: 35px; pointer-events: none;">
                <div id="top-menus" class="flex flex-row items-center w-full">
                    <div id="top-side-left" class="flex flex-row" style="align-items: center; pointer-events: auto;"></div>
                    <div id="top-side-toolbar-slot" class="flex flex-row items-center min-w-0 flex-1 px-1" style="pointer-events: auto;"></div>
                    <div class="flex flex-row" style="align-items: center; margin-left: auto;">

                        <div id="top-side-badges" class="flex flex-row gap-1" style="align-items: center; margin-right: 6px; pointer-events: auto;"></div>
                        <div id="top-side-left-user" style="margin-left: 5px; margin-right: 5px; pointer-events: auto;"></div>
                        <div id="top-side-left-fullscreen" style="margin-left: 5px; pointer-events: auto;"></div>
                    </div>
                </div>
            </div>`).create());
        topSide.attachTo(document.getElementById('top-container'));

        // --- dock ---
        const dock = new Div({
            id:`${this.id}-dock`,
            extraClasses: {
                base: "bg-base-200 border-l border-base-300 shrink-0 overflow-hidden flex flex-col"
            },
            // position:relative anchors the absolute pin button (docked mode);
            // overlay mode overrides to position:absolute (also a context)
            extraProperties: { style: `width:${this.widthPx}px; position:relative;` }
        });

        this._dockEl = dock.create();

        // Built unconditionally, even with zero tabs: the strip carries the "…"
        // config dropdown (the desktop path back to hidden panels) and its body
        // hosts the empty-state placeholder. A lazily-created menu would also
        // attach *after* the placeholder and land below it in the DOM.
        this._ensureMenu();

        // The docked<->overlay toggle used to be a corner pin button; it now
        // lives in the tab strip's "…" config menu (see _setupMenuConfig).

        const handle = div({
            id: `${this.id}-handle`,
            class: `
w-1 shrink-0 cursor-col-resize
transition-transform duration-150
hover:bg-base-300/50
hover:scale-x-300
origin-center
`
        });
        const dockNode = this._dockEl;
        const shell = div({ id:this.id, class:"absolute w-full h-full top-0 left-0 flex flex-row" },
            this.position === "left" ? [dockNode, handle, viewerWrap] : [viewerWrap, handle, dockNode]
        );

        // Full-height edge rail shown while the dock is collapsed (docked) or
        // resting (overlay). Docked: click or drag it inward to reopen.
        // Overlay: click it to reveal the floating panel. It is a real flex gutter on the shell's outer edge, NOT an
        // absolute strip over the viewer: laid over the viewer it shared its
        // pixels with the outermost viewer's RightSideViewerMenu, which hid
        // the rail behind that menu and opened the panel on top of it whenever
        // the pointer reached for the menu's scrollbar.
        const knobOnLeft = this.position === "left";
        const railTitle = this._dockMode === "overlay"
            ? $.t("main.globalMenu.clickToOpen")
            : $.t("main.globalMenu.dragToOpen");
        // A plain strip with one muted caret in the middle, pointing the way
        // the menu opens. Deliberately quiet: it is permanent chrome on the
        // edge of the slide, not a control that should draw the eye.
        const knob = div({
            id: `${this.id}-knob`,
            // Surface and hover come from `.xo-menu-rail` (src/assets/custom.css):
            // it must not share the side menu's base-200 it sits next to.
            class: "xo-menu-rail shrink-0 select-none flex items-center justify-center text-base-content",
            // cursor is set inline (see `_updateDockAffordances`) so it wins
            // over Tailwind preflight's `[role]{cursor:pointer}`.
            style: `display:none; width:14px; touch-action:none;`
                + ` cursor:${this._dockMode === "overlay" ? "pointer" : "col-resize"};`,
            title: railTitle,
            tabindex: "0",
            role: "separator",
            "aria-orientation": "vertical",
            "aria-label": railTitle,
        }, div(
            { style: "font-size:12px; line-height:1; pointer-events:none;" },
            new PhIcon({ name: knobOnLeft ? "ph-caret-right" : "ph-caret-left" }).create(),
        ));

        this._shellEl = shell;
        this._viewerEl = viewerWrap;
        this._handleEl = handle;
        this._knobEl = knob;
        shell.appendChild(this._toolbarPeekEl);
        // Outermost flex child, so the viewer ends where the rail begins.
        if (knobOnLeft) shell.insertBefore(knob, shell.firstChild);
        else shell.appendChild(knob);

        this._syncMenuTabs();
        this._wireResize();
        this._wireKnob();
        this._applyResponsiveLayout();
        this._updateDockVisibility();
        this._syncToolbars();

        this.syncActiveViewerMobile();

        if (window.VIEWER_MANAGER?.addHandler) {
            VIEWER_MANAGER.addHandler("viewer-create", this._viewerMobileSyncBound);
            VIEWER_MANAGER.addHandler("viewer-remove", this._viewerMobileSyncBound);
        }

        return shell;
    }

    onLayoutChange(details) {
        this._applyResponsiveLayout();
        this._syncToolbars();
        this.syncActiveViewerMobile();
    }

    _getViewerLayoutCells() {
        const VM = window.VIEWER_MANAGER;
        const layout = VM?.layout;
        const viewers = Array.isArray(VM?.viewers) ? VM.viewers.filter(Boolean) : [];

        if (!layout || typeof layout.findCellById !== "function") {
            return [];
        }

        return viewers
            .map(viewer => ({
                viewer,
                cell: layout.findCellById(viewer?.id)
            }))
            .filter(entry => entry.viewer && entry.cell);
    }

    syncActiveViewerMobile() {
        const VM = window.VIEWER_MANAGER;
        const layout = VM?.layout;
        if (!layout) return;

        const isMobile = window.innerWidth < this.collapseBreakpointPx;
        const activeViewer = VM?.get?.() || null;
        const activeId = activeViewer?.id || null;

        if (isMobile && activeId && typeof layout.showOnly === "function") {
            layout.showOnly(activeId);
        } else if (typeof layout.showAll === "function") {
            layout.showAll();
        }

        requestAnimationFrame(() => {
            const currentActive = VM?.get?.() || activeViewer;
            if (currentActive) {
                try {
                    const container = currentActive.container;
                    //currentActive.viewport.resize(new OpenSeadragon.Point(container.clientWidth || 1, container.clientHeight || 1));
                    currentActive.forceRedraw();
                } catch (e) {
                    // no-op
                }
            }
        });
    }
}
