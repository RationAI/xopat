export function createErrorHandlers(plugin) {
    // Toast messages carry links, but inline onclick="" is stripped by the toast
    // sanitizer. Wire behaviour through the toast `actions` map instead: the
    // message markup uses `data-action="<key>"` and the handler binds the key
    // to a function. Keeps the links working without any executable HTML.
    return {
        W_NO_PRESET: (e) => {
            Dialogs.show(
                plugin.t('annotations.errors.noPresetSelect'),
                3000, Dialogs.MSG_WARN,
                // Open the class picker itself: the link takes the user to
                // the control, not to a spot they then have to decode.
                { actions: { selectPreset: () => plugin._presetSwatchButton?.open?.() } }
            );
            return false;
        },
        W_OUTSIDE_WORKSPACE: () => {
            Dialogs.show(plugin.t('annotations.workspace.outsideWarning'), 3000, Dialogs.MSG_WARN);
            return false;
        },
        W_AUTO_CREATION_FAIL: () => {
            Dialogs.show(
                plugin.t('annotations.errors.autoCreateFail'),
                5000, Dialogs.MSG_WARN
            );
            return false;
        },
        E_AUTO_OUTLINE_INVISIBLE_LAYER: () => {
            Dialogs.show(
                plugin.t('annotations.errors.autoOutlineInvisibleLayer'),
                5000, Dialogs.MSG_WARN
            );
            return false;
        }
    };
}

export const handlerMethods = {
    initHandlers() {
        VIEWER_MANAGER.broadcastHandler('background-image-swap', () => this.setupActiveTissue());
        VIEWER_MANAGER.broadcastHandler('warn-user', (e) => this._errorHandlers[e.code]?.apply(this, [e]));

        this.context.addHandler('import', () => {
            this.updatePresetsHTML?.();
            this._refreshAllPresetLists?.();
            this._refreshAllAuthorLists?.();
            this._refreshAllAnnotationFilterBadges?.();
            this._refreshAllBoardPanels?.();
        });
        this.context.addHandler('annotation-filter-change', () => {
            this._refreshAllAnnotationFilterBadges?.();
            this._refreshAllBoardPanels?.();
        });
        this.context.addHandler('enabled', this.annotationsEnabledHandler.bind(this));
        this.context.addHandler('preset-select', () => {
            this._refreshAllPresetLists?.();
            this.updatePresetsHTML?.();
        });

        this.context.addHandler('preset-create', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        this.context.addHandler('preset-update', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        this.context.addHandler('preset-delete', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        this.context.addHandler('preset-meta-add', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        this.context.addHandler('preset-meta-remove', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        // A vocabulary arriving (or going away) changes what the editor may offer
        // at all — free-text creation becomes a picker and existing classified
        // presets become read-only — so the whole preset UI is rebuilt, not just
        // its list.
        this.context.addHandler('preset-vocabulary-changed', () => {
            this.updatePresetEvent?.();
            this._refreshAllPresetLists?.();
        });

        // Broadcast from every viewer's canvas: repaint the one that raised it.
        this.context.addFabricHandler('annotation-set-private', (e) => {
            e.eventSource.rerender();
            this._refreshAllBoardPanels?.();
        });

        // The padlock icon and the row badge both read the resolved lock state, and
        // interactivity was already re-derived by the setter — this is the repaint.
        this.context.addFabricHandler('annotation-lock-change', (e) => {
            e.eventSource.rerender();
            this._refreshAllBoardPanels?.();
        });

        this.context.Modes.FREE_FORM_TOOL_ADD.customControls =
            this.context.Modes.FREE_FORM_TOOL_REMOVE.customControls =
                this.context.Modes.FREE_FORM_TOOL_CORRECT.customControls =
                    this.freeFormToolControls.bind(this);

        this.context.addHandler('free-form-tool-radius', (e) => {
            if (this._fftSizeInput) this._fftSizeInput.value = e.radius;
        });
    },

    setupTutorials() {
        // Plugin-locale lookups must go through `this.t(...)` so i18next picks
        // the correct namespace (the plugin id, set by XOpatElement.t). The
        // selectors use the `[id$="-…"]` viewer-agnostic pattern documented
        // in src/TUTORIALS.md; per-viewer ids (`${viewerId}-annotations-*`)
        // are emitted by methods/viewerMenu.mjs.
        USER_INTERFACE.Tutorials.add(
            this.id,
            this.t('annotations.tutorial.title'),
            this.t('annotations.tutorial.description'),
            'ph-pencil-simple-line',
            [
                { 'click [id$="-right-menu-menu-b-opened-gui_annotations"]': this.t('annotations.tutorial.openPanel'),
                    runIf: () => !USER_INTERFACE.Tutorials.isSidePanelOpen('gui_annotations') },
                { 'next [id$="-annotations-enable-toggle"]': this.t('annotations.tutorial.enable'), visible: ['side-menu:gui_annotations'] },
                { 'next [id$="-annotations-settings"]': this.t('annotations.tutorial.settings'), visible: ['side-menu:gui_annotations'] },
                { 'next #viewer-container': this.t('annotations.tutorial.canvas') },
            ]
        );
    },

    annotationsEnabledHandler() {
        this._updateViewerControls?.();
        const toolBar = document.getElementById('annotations-tool-bar');
        const enabled = !this.context.disabledInteraction;
        if (toolBar) toolBar.classList.toggle('disabled', !enabled);
    },

    /**
     * Mode-options panel content for the three brush modes (the mode
     * `customControls()` contract): nodes with a real change listener, laid out
     * as a label-over-control column because the panel is narrow and vertical.
     * Widths are inline — the purged `tailwind.min.css` drops many utilities.
     */
    freeFormToolControls() {
        const { div, label } = globalThis.van.tags;
        const hint = this.t('annotations.modeOptions.brushRadiusHint');
        const tool = this.context.freeFormTool;
        // Kept so the 'free-form-tool-radius' handler can mirror wheel changes.
        this._fftSizeInput = new UI.Input({
            id: 'fft-size',
            onChange: function () { tool.setSafeRadius(Number.parseInt(this.value)); },
            extraProperties: {
                type: 'number', min: 5, max: 100, step: 1, name: 'freeFormToolSize',
                autocomplete: 'off', title: hint, style: 'width:100%;',
                value: tool.screenRadius,
            },
        }).create();
        return div(
            { style: 'display:flex;flex-direction:column;gap:0.25rem;width:14rem;max-width:100%;padding:0.25rem;' },
            label({ class: 'text-xs font-medium opacity-70', for: 'fft-size', title: hint },
                this.t('annotations.modeOptions.brushRadius')),
            this._fftSizeInput,
        );
    }
};
