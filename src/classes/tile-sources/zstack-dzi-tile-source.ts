/**
 * `OpenSeadragon.ZStackDziTileSource` — static multi-plane DeepZoom.
 *
 * NOT A STANDARD. Deep Zoom has no focal-plane axis and no common convention
 * adds one; this is an xOpat extension of DZI for z-stacks that live as plain
 * files on any static server. For real acquisitions prefer a format that
 * standardises z: DICOM WSI (the `dicom` plugin) or OME-TIFF / OME-Zarr.
 *
 * Descriptor (JSON) — the DZI `Image` object inside a `ZStack` envelope, so the
 * stock `DziTileSource` (which claims any `Image` root) never claims it:
 *
 *     {"ZStack": {"planes": 5, "spacingUm": 2, "labels": ["-4 µm", …],
 *                 "Image": {"xmlns": "…/deepzoom/2008", "Format": "png", …}}}
 *
 * Tiles: `<descriptor-name>_files/p<plane>/<level>/<col>_<row>.<format>` — one
 * ordinary DeepZoom pyramid per plane (e.g. `vips dzsave` once per plane).
 *
 * Implements the core z-stack contract (`src/ZSTACK.md`):
 *  - `zStack` — `{count, index, spacingUm?, labels?}` from the descriptor;
 *  - `setZDepth(i)` — identity state only, synchronous, no fetching;
 *  - `getTileUrl` — the active plane is part of the path (`p<z>/…`);
 *  - `getTileHashKey` — plane-INDEPENDENT and carrying `fileId`.
 *
 * Auto-detected by OSD (`supports()`); the class name must keep the
 * `…TileSource` suffix for `TileSource.determineType`.
 */

interface ZStackDescriptor {
    count: number;
    index: number;
    spacingUm?: number;
    labels?: string[];
}

const OSD = window.OpenSeadragon as any;

OSD.ZStackDziTileSource = class ZStackDziTileSource extends OSD.DziTileSource {

    zStack?: ZStackDescriptor;
    fileId?: string;
    declare width: number;
    declare height: number;
    declare maxLevel: number;

    constructor(options: any) {
        super(options);
        if (options && options.zStack) {
            this.zStack = {...options.zStack};
            if (this.zStack!.labels) this.zStack!.labels = [...this.zStack!.labels];
        }
        this.fileId = options && options.fileId;
    }

    supports(data: any, _url: string): boolean {
        return !!(data && typeof data === "object" && data.ZStack && data.ZStack.Image);
    }

    /**
     * Called by OSD with `this` bound to a generic autodetect instance: only
     * the arguments and the global class are used here.
     */
    configure(data: any, url: string, postData: string | null): any {
        const z = data.ZStack;
        const options = OSD.DziTileSource.prototype.configure.call(this, {Image: z.Image}, null, postData);
        const base = String(url || "").replace(/\?.*$/, "");
        options.tilesUrl = base.replace(/\.json$/, "") + "_files/";
        options.queryParams = "";

        const count = Math.max(1, parseInt(z.planes, 10) || 1);
        const spacing = Number(z.spacingUm);
        const zStack: ZStackDescriptor = {count, index: 0};
        if (Number.isFinite(spacing) && spacing > 0) zStack.spacingUm = spacing;
        // Labels are display text from a remote descriptor: accept only a
        // string array that names every plane, otherwise drop them.
        if (Array.isArray(z.labels) && z.labels.length === count && z.labels.every((l: unknown) => typeof l === "string")) {
            zStack.labels = z.labels.slice();
        }
        options.zStack = zStack;
        options.fileId = "zstack-dzi:" + base;
        return options;
    }

    setZDepth(index: number): void {
        if (!this.zStack || this.zStack.count <= 1) return;
        this.zStack.index = Math.max(0, Math.min(this.zStack.count - 1, Math.round(Number(index)) || 0));
    }

    getTileUrl(level: number, x: number, y: number): string {
        const self = this as any;
        const plane = this.zStack ? this.zStack.index : 0;
        return `${self.tilesUrl}p${plane}/${level}/${x}_${y}.${self.fileFormat}`;
    }

    getTileHashKey(level: number, x: number, y: number): string {
        return `${x}_${y}/${level}/${this.fileId}`;
    }

    equals(other: any): boolean {
        return !!other && other.fileId === this.fileId;
    }

    getDisplayMetadata(): TileSourceDisplayMetadata {
        const fields: TileSourceDisplayField[] = [];
        if (this.width != null && this.height != null) {
            fields.push({label: $.t("main.zStackDzi.dimensions"), value: `${this.width} × ${this.height} px`});
        }
        if (Number.isFinite(this.maxLevel)) {
            fields.push({label: $.t("main.zStackDzi.levels"), value: this.maxLevel + 1});
        }
        if (this.zStack) {
            fields.push({label: $.t("main.zStackDzi.planes"), value: this.zStack.count});
            if (this.zStack.spacingUm) {
                fields.push({
                    label: $.t("main.zStackDzi.spacing"),
                    value: $.t("main.depthRuler.offsetUm", {value: this.zStack.spacingUm}),
                });
            }
        }
        return [{title: $.t("main.zStackDzi.title"), description: $.t("main.zStackDzi.notStandard"), fields}];
    }
};

export {};
