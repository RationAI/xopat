import type { ViewerLikeRecord } from "./types";

/**
 * Region-of-interest capture, encapsulating ALL annotations-module specifics so
 * the designer/runtime never reach into the module directly (AGENTS.md: couple
 * low-level details together). The module is consulted conditionally — every
 * entry point degrades to a no-op when annotations are not loaded.
 *
 * Strategy: rather than drive the module's draw-mode/preset/factory machinery
 * (fragile, version-specific), we *consume* whatever the user draws with the
 * existing annotation tools — capture the single selected annotation, serialize
 * it, and store the result as the answer. "Show" re-focuses/zooms to it later.
 *
 * Both annotation engines are served: the WebGL engine (`annotations`;
 * `annotations-gl` before the engine rename) and the deprecated fabric engine
 * (`annotations-fabric`, `OSDAnnotations.engine === "fabric"`). Answers stored
 * under either keep working: `bounds` and `object` have the same shape.
 */

type Box = { left: number; top: number; width: number; height: number };
type FabricWrapper = {
  canvas?: { getObjects?: () => unknown[] };
  getSelectedAnnotations?: () => any[];
  /** Highlight + zoom to a live annotation object (multi-image safe). */
  focusObjectOrArea?: (object: unknown, incrementId?: number, adjustZoom?: boolean) => unknown;
  /** Zoom to a plain image-space bbox (multi-image safe). */
  focusArea?: (bbox: Box, incrementId?: number, adjustZoom?: boolean) => unknown;
};
type FabricModule = {
  getFabric?: (viewer: unknown) => FabricWrapper | undefined;
  /** Active-viewer fabric wrapper (fallback when no viewer list is available). */
  fabric?: FabricWrapper;
};
type GLBounds = { minX: number; minY: number; maxX: number; maxY: number };
type GLLayer = {
  selectedIds(): number[];
  get(id: number): { id: number; type: number; uid?: string | number } | null;
  bbox(id: number): GLBounds | null;
  idOfUid(uid: string | number): number | undefined;
  focus(id: number, options?: { zoom?: boolean }): void;
  focusBounds(region: { x: number; y: number; width: number; height: number }, options?: { zoom?: boolean }): void;
};
type GLModule = {
  active?: boolean;
  layerFor(viewer: unknown): GLLayer | undefined;
  kind(code: number): { id: string } | undefined;
  toNativeModel(layer: GLLayer, ids?: number[]): { objects?: unknown[] };
};

const win = () => window as unknown as {
  singletonModule?: (id: string) => any;
  OSDAnnotations?: { engine?: string; instance?: () => FabricModule };
};

/** The WebGL engine, when it is this deployment's engine. */
function glModule(): GLModule | undefined {
  // `window.xmodules` holds module *class exports*, not instances — resolve the
  // live singleton via the loader's `singletonModule(id)`.
  return ["annotations", "annotations-gl"].map((id) => win().singletonModule?.(id))
    .find((m) => m && typeof m.layerFor === "function" && m.active !== false);
}

/** The deprecated fabric engine, when it is this deployment's engine. */
function fabricModule(): FabricModule | undefined {
  const g = win().OSDAnnotations;
  return g?.engine === "fabric" ? g.instance?.() : undefined;
}

export function isAnnotationsAvailable(): boolean {
  return !!glModule() || !!fabricModule();
}

export type CapturedRegion = {
  /** Runtime id at capture time; meaningful only while the slide stays open. */
  incrementId?: number;
  /** Persisted identity of the annotation, when it had one: survives a reload. */
  uid?: string | number;
  factoryID?: string;
  bounds?: Box;
  /** Serialized fabric-shaped object (geometry); portable JSON for the IO pipeline. */
  object?: unknown;
  viewerId?: string;
  capturedAt?: string;
};

/** Find the single selected annotation across the given viewers and serialize it. */
export function captureSelectedRegion(viewers: ViewerLikeRecord[]): CapturedRegion | undefined {
  const gl = glModule();
  if (gl) {
    for (const rec of viewers) {
      const layer = gl.layerFor(rec.viewer);
      const ids = layer?.selectedIds() || [];
      if (!layer || ids.length !== 1) continue;
      const annotation = layer.get(ids[0]);
      if (!annotation) continue;
      const b = layer.bbox(annotation.id);
      let object: unknown;
      // The same fabric-shaped object the fabric engine stored here before.
      try { object = gl.toNativeModel(layer, [annotation.id]).objects?.[0]; } catch { object = undefined; }
      return {
        incrementId: annotation.id, uid: annotation.uid, factoryID: gl.kind(annotation.type)?.id,
        bounds: b ? { left: b.minX, top: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY } : undefined,
        object, viewerId: rec.uniqueId, capturedAt: new Date().toISOString(),
      };
    }
    return undefined;
  }

  const module = fabricModule();
  if (!module) return undefined;
  // Probe each known viewer's fabric wrapper; fall back to the module's active
  // fabric so capture still works when the viewer map is empty (e.g. the plugin
  // mounted before any viewer-create event was observed).
  const candidates: Array<{ fabric: FabricWrapper | undefined; viewerId?: string }> =
    viewers.map((rec) => ({ fabric: module.getFabric?.(rec.viewer), viewerId: rec.uniqueId }));
  if (module.fabric) candidates.push({ fabric: module.fabric, viewerId: viewers[0]?.uniqueId });
  for (const { fabric, viewerId } of candidates) {
    const selected = fabric?.getSelectedAnnotations?.() || [];
    if (selected.length === 1) {
      const obj = selected[0] as { incrementId?: number; id?: string; factoryID?: string; toObject?: () => unknown; getBoundingRect?: (a: boolean, b: boolean) => Box };
      let object: unknown;
      try { object = obj.toObject?.(); } catch { object = undefined; }
      let bounds: CapturedRegion["bounds"];
      try { const r = obj.getBoundingRect?.(true, true); if (r) bounds = { left: r.left, top: r.top, width: r.width, height: r.height }; } catch { /* ignore */ }
      return { incrementId: obj.incrementId, uid: obj.id, factoryID: obj.factoryID, bounds, object, viewerId, capturedAt: new Date().toISOString() };
    }
  }
  return undefined;
}

/** Is the live annotation `id` still the one captured: same kind, about the same box. */
function stillCaptured(gl: GLModule, layer: GLLayer, id: number, region: CapturedRegion): boolean {
  const live = layer.get(id);
  if (!live || (region.factoryID && gl.kind(live.type)?.id !== region.factoryID)) return false;
  const b = layer.bbox(id), r = region.bounds;
  if (!b || !r) return !r;
  // Bounds captured under the fabric engine include the stroke: a few pixels apart is the same shape.
  const tol = Math.max(10, 0.05 * Math.max(r.width, r.height));
  return Math.abs(b.minX - r.left) <= tol && Math.abs(b.minY - r.top) <= tol
    && Math.abs((b.maxX - b.minX) - r.width) <= tol && Math.abs((b.maxY - b.minY) - r.height) <= tol;
}

/** Focus and/or zoom to a previously captured region on the matching (or first) viewer. */
export function showRegion(viewers: ViewerLikeRecord[], region: CapturedRegion): boolean {
  if (!region) return false;
  const rec = viewers.find((v) => v.uniqueId === region.viewerId) || viewers[0];
  if (!rec) return false;

  const gl = glModule();
  if (gl) {
    const layer = gl.layerFor(rec.viewer);
    if (!layer) return false;
    // The persisted identity first; a runtime id only while it still names the
    // captured shape (an answer saved in another session may carry an id that
    // now belongs to something else).
    const byUid = region.uid !== undefined ? layer.idOfUid(region.uid) : undefined;
    const id = byUid ?? (region.incrementId != null && stillCaptured(gl, layer, region.incrementId, region)
      ? region.incrementId : undefined);
    if (id !== undefined) {
      layer.focus(id);
      return true;
    }
    if (region.bounds) {
      layer.focusBounds({ x: region.bounds.left, y: region.bounds.top, width: region.bounds.width, height: region.bounds.height });
      return true;
    }
    return false;
  }

  const fabric = fabricModule()?.getFabric?.(rec.viewer);
  if (!fabric) return false;
  // Delegate the zoom/highlight to the module's own focus API — it converts
  // image-space bounds with TiledImage.imageToViewportRectangle, which is the
  // multi-image-correct transform (Viewport.* warns and is inaccurate here).
  const existing = region.incrementId != null
    ? (fabric.canvas?.getObjects?.() || []).find((o) => (o as { incrementId?: number }).incrementId === region.incrementId)
    : undefined;
  if (existing && fabric.focusObjectOrArea) {
    fabric.focusObjectOrArea(existing);
    return true;
  }
  // No live object on canvas (e.g. captured in another session) — fall back to
  // the stored image-space bounds (copied: focusArea mutates the bbox in place).
  if (region.bounds && fabric.focusArea) {
    fabric.focusArea({ ...region.bounds });
    return true;
  }
  return false;
}

export function describeRegion(region: CapturedRegion | undefined): string {
  if (!region || (!region.bounds && region.incrementId == null)) return $.t("questionaire:roi.noRegion");
  const b = region.bounds;
  const size = b ? `${Math.round(b.width)}×${Math.round(b.height)} px` : $.t("questionaire:roi.regionFallback");
  return $.t("questionaire:roi.captured", {
    kind: region.factoryID || $.t("questionaire:roi.annotationFallback"),
    id: region.incrementId ?? "?",
    size,
  });
}
