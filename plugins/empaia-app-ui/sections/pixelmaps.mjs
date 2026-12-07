const van = globalThis.van;
const { div, span, p, h3, select, option, input, label, i, button } = van.tags;

/** Colour maps offered for continuous / discrete pixel maps. Mirrors `colormaps.ts`. */
const COLOR_MAPS = ["viridis", "magma", "inferno", "jet", "hot", "cool", "grayscale", "redblue"];

/**
 * Pixel-map overlays produced by one analysis.
 *
 * The layers themselves are ordinary xOpat shader layers, so *opacity* and
 * layer order stay in the shader panel where every other layer is controlled.
 * Visibility, however, follows the analysis: a map is painted when the run that
 * produced it is shown, which is why there is no per-map eye here.
 *
 * What belongs here is what only a pixel map has: which channel to read, and
 * how to colour it — nominal maps get their colours from the app description
 * and are shown as a legend instead.
 */
export function createPixelmapsSection(plugin, pixelmaps) {
    const t = (key, args) => plugin.t(key, args);
    if (!pixelmaps?.length) return div();

    return div({ class: "flex flex-col gap-1" },
        h3({ class: "font-semibold text-xs" }, t("pixelmaps.title")),
        p({ class: "text-xs opacity-60" }, t("pixelmaps.hint")),
        ...pixelmaps.map(pixelmap => pixelmapCard(plugin, pixelmap, pixelmaps)),
    );
}

/** EAD / server name of a class value, never the raw dotted id. */
function classLabel(plugin, value) {
    return plugin.workbench.getClassLabel?.(value) || String(value ?? "");
}

/** Map name, with its time when another map in the list shares the name (module owns the rule). */
export function pixelmapName(plugin, map, maps) {
    return plugin.workbench.getPixelmapName?.(map, maps) || map?.name || String(map?.id ?? "");
}

function pixelmapCard(plugin, pixelmap, siblings = []) {
    const t = (key, args) => plugin.t(key, args);
    const id = String(pixelmap.id);
    const nominal = pixelmap.type === "nominal_pixelmap";

    return div({ class: "rounded bg-base-200 p-2 flex flex-col gap-1" },
        div({ class: "flex items-center gap-2" },
            i({ class: "ph-light ph-grid-nine" }),
            span({ class: "flex-1 truncate", title: pixelmap.description || id }, pixelmapName(plugin, pixelmap, siblings)),
            span({ class: "badge badge-ghost badge-xs" }, t(`pixelmaps.type.${pixelmap.type}`)),
        ),

        pixelmap.channel_count > 1
            ? labelled(t("pixelmaps.channel"), select({
                class: "select select-bordered select-xs flex-1",
                onchange: (e) => plugin.setPixelmapChannel(id, e.target.value),
            }, ...channelOptions(pixelmap)))
            : span(),

        nominal ? legend(plugin, id) : colorMapControls(plugin, id),
        tileStatus(plugin, id),
    );

    function channelOptions(map) {
        return pixelmapChannelOptions(plugin, map, plugin.workbench.getPixelmapSource?.(id));
    }
}

/**
 * Channel choices for a multi-channel map.
 *
 * The current selection is marked: the card is rebuilt on every refresh, and a
 * select without `selected` snapped back to channel 0 while the layer kept
 * drawing the one the user picked. Nominal maps also offer "All channels"
 * (`-1`), which draws every class mask at once.
 */
export function pixelmapChannelOptions(plugin, map, source) {
    const t = (key, args) => plugin.t(key, args);
    const names = new Map((map.channel_class_mapping ?? [])
        .map(entry => [entry.number_value, entry.class_value]));
    const selected = source?.getChannel?.() ?? 0;
    const all = map.type === "nominal_pixelmap"
        ? [option({ value: "-1", selected: selected < 0 }, t("pixelmaps.allChannels"))]
        : [];
    return [...all, ...Array.from({ length: map.channel_count }, (_, index) =>
        option({ value: String(index), selected: selected === index },
            names.has(index) ? classLabel(plugin, names.get(index)) : t("pixelmaps.channelN", { index })))];
}

/**
 * Why this overlay is painting nothing, when it is painting nothing.
 *
 * An empty pixel map, one whose backend cannot be read, and one viewed at a zoom
 * it has no level for all look identical on the slide: nothing. Diagnosing the
 * difference used to mean reading server logs, so the tile source counts the
 * three outcomes and this line reports them.
 *
 * Silent when tiles are being served — the normal case must add no chrome.
 */
function tileStatus(plugin, pixelmapId) {
    const t = (key, args) => plugin.t(key, args);
    return () => {
        const health = plugin.workbench.getPixelmapSource?.(pixelmapId)?.getTileHealth?.();
        if (!health || health.served) return span();

        if (health.failed) {
            return warn("ph-warning-octagon", "text-error",
                t("pixelmaps.tilesFailing"), health.lastError);
        }
        // Nothing served, nothing failed: every tile was outside a declared
        // level. That is a zoom problem, not a broken analysis.
        if (health.blanked) {
            return div({ class: "flex items-start gap-1 text-xs text-warning" },
                i({ class: "ph-light ph-magnifying-glass-plus mt-0.5 shrink-0" }),
                span({ class: "flex-1" }, t("pixelmaps.noDataAtZoom")),
                plugin.zoomToPixelmapDetail
                    ? button({
                        type: "button",
                        class: "btn btn-ghost btn-xs",
                        onclick: () => plugin.zoomToPixelmapDetail(pixelmapId),
                    }, t("pixelmaps.zoomIn"))
                    : span(),
            );
        }
        return span();
    };

    function warn(icon, tone, text, title) {
        return div({ class: `flex items-start gap-1 text-xs ${tone}`, title: title || undefined },
            i({ class: `ph-light ${icon} mt-0.5 shrink-0` }),
            span(text));
    }
}

function colorMapControls(plugin, pixelmapId) {
    const t = (key, args) => plugin.t(key, args);
    return div({ class: "flex flex-col gap-1" },
        labelled(t("pixelmaps.colorMap"), select({
            class: "select select-bordered select-xs flex-1",
            onchange: (e) => plugin.setPixelmapColorMap(pixelmapId, e.target.value),
        }, ...COLOR_MAPS.map(name => option({ value: name }, t(`pixelmaps.colorMaps.${name}`))))),

        label({ class: "flex items-center gap-2 cursor-pointer" },
            input({
                type: "checkbox",
                class: "checkbox checkbox-xs",
                onchange: (e) => plugin.setPixelmapInverted(pixelmapId, e.target.checked),
            }),
            span({ class: "text-xs" }, t("pixelmaps.invert")),
        ),
    );
}

function legend(plugin, pixelmapId) {
    const t = (key, args) => plugin.t(key, args);
    return () => {
        const source = plugin.workbench.getPixelmapSource(pixelmapId);
        const entries = source?.getLegend?.() ?? [];
        if (!entries.length) return span({ class: "text-xs opacity-60" }, t("pixelmaps.noLegend"));

        return div({ class: "flex flex-wrap gap-2" }, ...entries.map(entry =>
            div({ class: "flex items-center gap-1" },
                span({
                    class: "inline-block w-3 h-3 rounded-sm border border-base-300",
                    // A colour swatch is the one place a computed style is the
                    // content; the value comes from our own LUT, never from input.
                    style: `background: rgb(${entry.color[0]}, ${entry.color[1]}, ${entry.color[2]})`,
                }),
                span({ class: "text-xs truncate", title: entry.classValue }, classLabel(plugin, entry.classValue)),
            )));
    };
}

function labelled(text, control) {
    return div({ class: "flex items-center gap-2" },
        span({ class: "text-xs opacity-60 shrink-0" }, text),
        control,
    );
}
