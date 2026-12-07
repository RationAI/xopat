/**
 * The session status and the last error, as alerts.
 *
 * Shared by the panel and the analyses window. Errors raised from the window —
 * run, stop, visibility — used to land in a banner only the panel rendered, so
 * while the window was in use a failure was simply invisible.
 */

const { div, span, button, i } = globalThis.van.tags;

/** Connecting / not embedded / failed. Renders nothing once the session is up. */
export function statusBanner(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const s = plugin.state;
    return () => {
        switch (s.status.val) {
            case "loading":
                return div({ class: "alert alert-info py-2" },
                    span({ class: "loading loading-spinner loading-sm" }),
                    span(t("status.connecting")));
            case "not-embedded":
                return div({ class: "alert alert-warning py-2 flex-col items-start" },
                    span({ class: "font-semibold" }, t("status.notEmbeddedTitle")),
                    span({ class: "text-xs" }, t("status.notEmbedded")));
            case "failed":
                return div({ class: "alert alert-error py-2 flex-col items-start" },
                    span({ class: "font-semibold" }, t("status.failedTitle")),
                    span({ class: "text-xs break-words" }, s.statusMessage.val || ""));
            default:
                return div();
        }
    };
}

/** The last action's error, dismissible. */
export function errorBanner(plugin) {
    const s = plugin.state;
    return () => s.error.val
        ? div({ class: "alert alert-error py-2 text-xs break-words flex items-start gap-2" },
            span({ class: "flex-1" }, s.error.val),
            button({
                type: "button",
                class: "btn btn-ghost btn-xs btn-square",
                title: $.t("common.Close"),
                "aria-label": $.t("common.Close"),
                onclick: () => { s.error.val = ""; },
            }, i({ class: "ph-light ph-x" })))
        : div();
}
