/**
 * Ambient type of the legacy `OSDAnnotations` global served by the
 * `annotations-legacy` module over the WebGL engine. Deliberately loose: it
 * describes the old fabric API for old code; new code uses the WebGL engine's
 * types (`modules/annotations/annotations-gl.ext.d.ts`). See README.md.
 */
declare class OSDAnnotations {
    /** "gl" for this compatibility layer, "fabric" for the deprecated fabric engine. */
    static readonly engine: "gl" | "fabric";
    static readonly isLegacyShim?: boolean;
    static instance(): any;
    static instantiated(): boolean;
    static registerAnnotationFactory(FactoryClass: any, atRuntime?: boolean): void;
    static resolveFactoryID(factoryID: string): string;
    static FabricWrapper: any;
    static AnnotationObjectFactory: any;
    static AnnotationState: any;
    static StateCustomCreate: any;
    static Preset: any;
    static Layer: any;
    static PresetManager: any;
    static PolygonUtilities: any;
    static Convertor: any;
    static makeMagicWand(): { traceContours(mask: { width: number; height: number; data: ArrayLike<number> }): { inner: boolean; points: { x: number; y: number }[] }[] };
}
