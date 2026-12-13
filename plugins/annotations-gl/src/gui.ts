import type {GL, Host} from "./env";
import {PresetController} from "./presets/controller";
import type {PresetScope} from "./presets/controller";
import {PresetEditor, RENDER_EVENT} from "./presets/editor";
import {AnnotationToolbar} from "./toolbar";
import {AnnotationShortcuts, normalizeQuickDraw} from "./shortcuts";
import {SideMenu} from "./side-menu";
import {AnnotationActions} from "./actions";
import {registerContextMenu} from "./context-menu";
import {BoardPanel} from "./board/panel";
import {AnnotationFiles, AUTO_FORMAT, formatInfo} from "./io";
import {CommentsWindow} from "./comments";
import type {ClosedMethod} from "./comments";
import {createSettingsMenu} from "./settings-menu";
import {Measurements} from "./measure/ui";
import {registerMeasurementScripting} from "./measure/scripting";
import {tags} from "./env";
import {installLegacyAliases} from "./legacy-aliases";
import {RoiController} from "./roi";

export const PLUGIN_ID = "gui_annotations_gl";
const MODULE_ID = "annotations-gl";
/** The fabric-based UI this plugin takes the place of; the two never share a page. */
const FABRIC_PLUGIN_ID = "gui_annotations";
export const SETTINGS_MENU_ID = "annotations-gl-settings";

/**
 * User interface of the annotations-gl module: toolbar, classes, the
 * annotation list, comments and file import/export. The engine lives in the
 * module; this plugin renders it and turns clicks into calls on it.
 */
export class AnnotationsGLGui extends (XOpatPlugin as any) implements Host {
    // Inherited from XOpatPlugin (the base is untyped here).
    declare readonly id: string;
    declare t: (key: string, options?: Record<string, unknown>) => string;
    declare cache: {get(key: string): unknown; set(key: string, value: unknown): void};
    gl!: GL;
    presetModify = true;
    shapes: string[] = [];
    presets!: PresetController;
    editor!: PresetEditor;
    toolbar!: AnnotationToolbar;
    shortcuts!: AnnotationShortcuts;
    sideMenu!: SideMenu;
    actions!: AnnotationActions;
    files!: AnnotationFiles;
    comments!: CommentsWindow;
    measurements!: Measurements;
    rois!: RoiController;
    /** False when the plugin stood down (the fabric UI is loaded, or the module is missing). */
    mounted = false;
    private readonly _disposers: (() => void)[] = [];
    private _logger: any;

    constructor(id: string) {
        super(id);
        this._logger = (globalThis as any).APPLICATION_CONTEXT?.log?.(`plugin.${PLUGIN_ID}`) ?? null;
    }

    // ------------------------------------------------------------ Host

    onDispose(fn: () => void) {
        this._disposers.push(fn);
    }

    log(level: "warn" | "error", ...args: unknown[]) {
        if (this._logger?.[level]) this._logger[level](...args);
        else (console as any)[level](`[${PLUGIN_ID}]`, ...args);
    }

    // ------------------------------------------------------------ lifecycle

    async pluginReady() {
        await this.loadLocale().catch(() => this.loadLocale("en"))
            .catch((e: unknown) => this.log("warn", "locale load failed:", e));

        if (this._fabricPresent()) {
            this.log("warn", `'${FABRIC_PLUGIN_ID}' or its module is loaded: this plugin stays unmounted. Load one annotation UI per deployment.`);
            return;
        }
        const gl = singletonModule(MODULE_ID) as unknown as GL | undefined;
        if (!gl) {
            this.log("error", `module '${MODULE_ID}' is not available; nothing is mounted.`);
            return;
        }
        this.gl = gl;
        // Tool titles and hints come from the module's bundle; labels built before it lands would stay raw keys.
        await gl.whenLocaleReady();

        this._readOptions();
        this.presets = new PresetController(this);
        this.editor = new PresetEditor(this, this.presets, (name, payload) => this.raiseEvent(name, payload));
        this.shortcuts = new AnnotationShortcuts(this, this.presets, {
            classSlots: this.getStaticMeta("classSlots", true) !== false,
            quickDrawShapes: this.getStaticMeta("quickDrawShapes", true) !== false,
            // A session entry replaces the deployment's entry with the same id.
            quickDraw: normalizeQuickDraw(this.getStaticMeta("quickDraw", []), this.getOption("quickDraw", [], false)),
        });
        this.toolbar = new AnnotationToolbar(this, this.presets, () => this.editor.open(), () => this.rois.toggleConstraint());
        this.actions = new AnnotationActions(this, this.presets);
        this.rois = new RoiController(this);
        this.actions.rois = this.rois;
        registerContextMenu(this, this.actions);
        const focusWithZoom = this.getOption("focusWithZoom") !== false;
        this.sideMenu = new SideMenu(this, this.presets, {
            openEditor: () => this.editor.open(),
            openSettings: () => USER_INTERFACE.AppBar.Plugins.openSubmenu(this.id, SETTINGS_MENU_ID),
            panel: viewer => new BoardPanel(this, viewer, this.presets, this.actions, {
                focusWithZoom,
                // For listeners that follow what the user picks in the list.
                onPick: (id, event) => this.raiseEvent("history-select", {viewer, id, originalEvent: event}),
            }),
            section: viewer => this.rois.section(viewer),
        });
        // Before the menu is registered: viewers that are already open get their tab built at once.
        this.mounted = true;
        this.registerViewerMenu((viewer: any) => this.mounted ? this.sideMenu.build(viewer) : null);
        this._mountSettings();
        this.measurements = new Measurements(this, this.presets);
        registerMeasurementScripting(this, this.measurements.engine);
        this._gateRights();
        this._registerTutorial();
        // The fabric UI's public members (`AnnotationsGUI`, importFromFile, …) for code written against it.
        installLegacyAliases(this as any);

        // The fabric UI may still arrive (a plugin loaded on demand): stand down then.
        const onPlugin = (e: any) => { if (e?.id === FABRIC_PLUGIN_ID) this.unmount(); };
        VIEWER_MANAGER.addHandler("plugin-loaded", onPlugin);
        this.onDispose(() => VIEWER_MANAGER.removeHandler("plugin-loaded", onPlugin));
    }

    private _fabricPresent(): boolean {
        // The engine marker, not the global: the legacy-API layer over the WebGL
        // engine defines `OSDAnnotations` too.
        return !!plugin(FABRIC_PLUGIN_ID) || (globalThis as any).OSDAnnotations?.engine === "fabric";
    }

    /** Take the UI's hands off the engine. The toolbar entry stays; its tools no longer act. */
    unmount() {
        if (!this.mounted) return;
        this.mounted = false;
        this.editor?.close();
        for (const fn of this._disposers.splice(0).reverse()) {
            try { fn(); } catch (e) { this.log("warn", "teardown step failed:", e); }
        }
        this.log("warn", `'${FABRIC_PLUGIN_ID}' was loaded: the annotations-gl UI stood down.`);
    }

    // ------------------------------------------------------------ configuration

    private _readOptions() {
        const gl = this.gl;
        // Shapes the deployment offers, in its order, as far as the engine has a tool for them.
        const wanted = this.getOption("factories");
        this.shapes = (Array.isArray(wanted) ? wanted : ["polygon"])
            .filter((id): id is string => typeof id === "string" && !!gl.tools.get(id));
        // A session may take class editing away; only the deployment can grant it.
        this.presetModify = this.getStaticMeta("enablePresetModify", true) !== false
            && this.getOption("enablePresetModify") !== false;
        // A user preference the fabric UI took as its own option (`plugins.gui_annotations.commentsEnabled`
        // in sessions and deployments written for it); here it is a setting of the engine.
        const comments = this.getOption("commentsEnabled");
        if (typeof comments === "boolean") gl.updateSettings({commentsEnabled: comments});
        // Classes a session brings along (validated by the registry like any import).
        const presets = this.getOption("staticPresets", undefined, false);
        if (Array.isArray(presets)) for (const raw of presets.slice(0, 1000)) gl.presets.upsert(raw);
    }

    private _mountSettings() {
        const method = this.getOption("commentsClosedMethod");
        this.files = new AnnotationFiles(this);
        this.comments = new CommentsWindow(this, {
            closedMethod: (["none", "global", "individual"].includes(method) ? method : "global") as ClosedMethod,
            defaultOpened: this.getOption("commentsDefaultOpened") !== false,
            cache: this.cache,
            setOption: (key, value) => this.setOption(key, value),
        });
        // Options a session hands every format (a coordinate offset of the slide server).
        const shared = this.getOption("convertors", undefined, false);
        if (shared && typeof shared === "object" && !Array.isArray(shared)) {
            for (const [name, value] of Object.entries(shared).slice(0, 64)) {
                const offset = name === "imageCoordinatesOffset" && Array.isArray(value) ? {x: Number(value[0]) || 0, y: Number(value[1]) || 0} : value;
                this.gl.setFormatOption("*", name, offset);
            }
        }
        // The user's last pick outranks the deployment's default; an unknown format falls back to detection.
        const remembered = this.cache.get("ioFormat");
        const wanted = typeof remembered === "string" && remembered ? remembered : this.getOption("ioFormat");
        const container = tags.div({id: `${this.id}-settings-container`});
        // "plain": the body renders its own cards.
        USER_INTERFACE.AppBar.Plugins.setMenu(this.id, SETTINGS_MENU_ID, this.t("menu.title"), container, "", {chrome: "plain"});
        van.add(container, createSettingsMenu(this, {
            files: this.files,
            comments: this.comments,
            format: typeof wanted === "string" && (wanted === AUTO_FORMAT || formatInfo(wanted)) ? wanted : AUTO_FORMAT,
            // Only an explicit pick is remembered: a derived default must not outlive a change of deployment config.
            onFormat: format => this.cache.set("ioFormat", format),
            importReplace: this.getOption("importReplace") !== false,
            onImportReplace: replace => this.setOption("importReplace", replace),
        }));
    }

    /** Without the right to create annotations the engine goes read-only; selecting stays. */
    private _gateRights() {
        const gl = this.gl;
        const dispose = this.onCapabilityChange(`${MODULE_ID}.crud:annotation.create`, (allowed: boolean) => {
            if (!allowed) gl.setEditingEnabled(false);
            else if (!gl.editingEnabled) gl.setEditingEnabled(true);
        });
        if (typeof dispose === "function") this.onDispose(dispose);
    }

    private _registerTutorial() {
        USER_INTERFACE.Tutorials.add(this.id, this.t("tutorial.title"), this.t("tutorial.description"), "ph-pencil-simple-line", [
            {[`click [id$="-right-menu-menu-b-opened-${PLUGIN_ID}"]`]: this.t("tutorial.openPanel")},
            {'next [id$="-annotations-gl-enable-toggle"]': this.t("tutorial.enable")},
            {'next [id$="-annotations-gl-settings"]': this.t("tutorial.settings")},
            {"next #viewer-container": this.t("tutorial.canvas")},
        ]);
    }

    // ------------------------------------------------------------ for integrations

    /** Open the class editor. */
    showPresets() {
        this.editor?.open();
    }

    /** Classes to offer first in the pickers; the others are dimmed. An empty list lifts the preference. */
    setPreferredPresets(ids: Iterable<string>) {
        this.presets?.setPreferred(ids);
    }

    addPreferredPreset(id: string) {
        this.presets?.addPreferred(id);
    }

    removePreferredPreset(id: string) {
        this.presets?.removePreferred(id);
    }

    isUnpreferredPreset(id: string): boolean {
        return this.presets?.isUnpreferred(id) ?? false;
    }

    /**
     * Narrow the class pickers to one group of classes, with a switcher between
     * the groups and "all"; classes outside the shown group are listed apart.
     * Null lifts the grouping.
     */
    setPresetScope(scope: PresetScope | null) {
        this.presets?.setScope(scope);
    }

    get presetScope(): PresetScope | null {
        return this.presets?.scope ?? null;
    }

    /** Name of the plugin event listeners use to add entries to the class editor. */
    static readonly RENDER_PRESETS_EVENT = RENDER_EVENT;
}
