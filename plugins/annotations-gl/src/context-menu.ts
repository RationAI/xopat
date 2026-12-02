import type {Host} from "./env";
import type {AnnotationActions, MenuItem} from "./actions";

/**
 * The slide's right-click menu for annotations. Registered as a
 * `CanvasContextMenu` provider, so entries of other providers (measurements,
 * the playground) sit next to these; the annotation list opens the same menu
 * with the annotation it was opened on (`ctx.active`).
 */
export function registerContextMenu(host: Host, actions: AnnotationActions) {
    const registry = (globalThis as any).CanvasContextMenu;
    if (!registry?.register) return;
    const gl = host.gl;
    const id = host.id;
    // The engine's own, shorter menu steps aside (its veto during a drawing stays).
    gl.setContextMenuEnabled(false);

    registry.register(id, (ctx: any): MenuItem[] | null | false => {
        const layer = gl.layerFor(ctx?.viewer);
        if (!layer || !gl.visible || !gl.interactionEnabled) return null;
        // A drawing in progress, or a right button that draws: no menu at all.
        if (layer.tool.busy || layer.secondaryClaimed) return false;
        const source: string = ctx.source ?? "canvas";
        const onCanvas = source === "canvas";
        const ev = ctx.event;
        const at = onCanvas && ev && Number.isFinite(ev.clientX) ? layer.imagePointFromClient(ev.clientX, ev.clientY) ?? undefined : undefined;
        let target: number | undefined = typeof ctx.active === "number" ? ctx.active : undefined;
        if (target === undefined) {
            if (onCanvas && at) target = layer.hitTest(at.x, at.y)[0];
            // The pill's "more" button is about the annotation it sits on.
            else if (!onCanvas && source.endsWith(":pill")) target = layer.selectedIds().slice(-1)[0];
        }
        if (target !== undefined && !layer.isSelected(target)) layer.selectIds([target]);
        const items = actions.build({layer, target, at, source});
        if (!items.length) return null;
        // On the slide the entries fold under one parent, next to other providers'; a list shows them flat.
        return onCanvas ? [{title: host.t("context.annotation"), icon: "ph-shapes", children: items}] : items;
    }, 20);
    registry.registerSelectionResolver?.(id, (viewer: any) => gl.layerFor(viewer)?.selectedIds() ?? []);

    host.onDispose(() => {
        registry.unregister?.(id);
        registry.unregisterSelectionResolver?.(id);
        gl.setContextMenuEnabled(true);
    });
}
