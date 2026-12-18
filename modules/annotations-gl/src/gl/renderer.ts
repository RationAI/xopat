/**
 * WebGL2 annotation renderer for one viewer.
 *
 * Draws chunk geometry in three passes (fills, strokes, dots/markers). Chunks
 * outside the viewport are skipped on the CPU; within a drawn chunk, per-feature
 * visibility and level of detail are decided in the vertex shader from the
 * feature textures, so neither selection nor zoom ever touches vertex buffers.
 *
 * Geometry is tessellated lazily, for visible chunks only, within a per-frame
 * time budget; until a chunk's shapes exist it is drawn as dots. Far chunks are
 * evicted LRU when GPU memory passes the budget.
 */
import type {AnnotationStore} from "../store";
import type {Chunk, ChunkIndex} from "../chunks";
import type {LayerRegistry, PresetRegistry} from "../presets";
import {colorBytes} from "../presets";
import {buildDots, buildShapes, drawnCounts} from "../tessellate";
import {KINDS} from "../kinds";
import type {StyleRegistry} from "../styles";
import {STYLE_COLUMNS, STYLE_ROWS} from "../styles";
import {Flag, Shape} from "../types";
import {pointPxAt} from "../marker-size";
import {ATTR, DOT_FS, DOT_VS, FILL_FS, FILL_VS, STROKE_FS, STROKE_VS} from "./shaders";
import {Suppress} from "../density";
import type {DensityMode, DensityPlan} from "../density";

export const FEAT_W = 4096;

export interface ViewState {
    /** image px → CSS px affine [a, b, c, d, e, f] */
    matrix: number[];
    cssW: number;
    cssH: number;
    dpr: number;
    /**
     * Split slide (see `region-views.ts`): one pass per region, each with its own
     * matrix, drawing only the annotations attributed to that region and only the
     * chunks overlapping its rectangle. Absent = one pass over everything with `matrix`.
     */
    passes?: ViewPass[];
}

export interface ViewPass {
    /** image px (parent-global) → CSS px affine of this region. */
    matrix: number[];
    /** Region index the annotations must carry (`GLRenderer.region`). */
    region: number;
    /** The region's rectangle in image px; chunks outside it are skipped. */
    rect: {minX: number; minY: number; maxX: number; maxY: number};
}

/** `GLRenderer.region` sentinel: attributed to no region. */
export const NO_REGION = 0xFFFF;

export interface RenderSettings {
    fillOpacity: number;
    strokeOpacity: number;
    /** CSS px */
    strokePx: number;
    dotPx: number;
    pointPx: number;
    /** Smallest point marker radius when zoomed out (CSS px), see `marker-size.ts`. */
    pointMinPx?: number;
    lodPx: number;
    dashPx: number;
    buildBudgetMs: number;
    gpuBudgetBytes: number;
    /** What happens to dots too dense to read, see `density.ts`. Absent = `"off"`. */
    densityMode?: DensityMode;
    /** `cull` mode: shapes smaller than this on screen (CSS px) are not drawn. */
    cullPx?: number;
    /** Estimated painted area ÷ region screen area above which dots are withheld. */
    densityCoverage?: number;
    /** `cluster` mode: a crowded region no wider than this (CSS px) becomes one count pill. */
    clusterCellPx?: number;
}

export interface RenderStats {
    chunks: number;
    visibleChunks: number;
    builtChunks: number;
    pendingBuilds: number;
    gpuBytes: number;
    lastFrameMs: number;
    lastBuildMs: number;
}

interface ChunkGpu {
    shapes: null | {
        vaoFill: WebGLVertexArrayObject | null;
        vaoStroke: WebGLVertexArrayObject | null;
        buffers: WebGLBuffer[];
        fillCount: number;
        segCount: number;
        ox: number; oy: number;
        bytes: number;
        /** Members largest first, with cumulative counts: see `drawnCounts`. */
        bySize?: {size: Float32Array; fillEnd: Uint32Array; segEnd: Uint32Array};
    };
    dots: null | {
        vao: WebGLVertexArrayObject;
        buffers: WebGLBuffer[];
        count: number;
        ox: number; oy: number;
        bytes: number;
    };
}

type Program = {prog: WebGLProgram; u: Record<string, WebGLUniformLocation | null>};

const UNIFORMS = ["u_feat", "u_size", "u_preset", "u_layer", "u_mat", "u_res", "u_scale", "u_lod", "u_featW",
    "u_fillOpacity", "u_strokePx", "u_strokeOpacity", "u_dashPx", "u_dotPx", "u_pointPx", "u_forceDots",
    "u_feat2", "u_style", "u_time", "u_dpr", "u_cull", "u_suppress", "u_feat3", "u_z", "u_zGhost", "u_region"];

/** Bits of the second per-slot byte (`extra`). */
export const Extra = {HIGHLIGHT: 1} as const;

const VISIBILITY_BITS = Flag.HIDDEN | Flag.FILTERED;

export class GLRenderer {
    readonly canvas: HTMLCanvasElement;
    gl: WebGL2RenderingContext | null = null;
    settings: RenderSettings;
    readonly stats: RenderStats = {
        chunks: 0, visibleChunks: 0, builtChunks: 0, pendingBuilds: 0, gpuBytes: 0, lastFrameMs: 0, lastBuildMs: 0,
    };
    /** Viewer-owned transient flag bits per slot (selection, hover, hidden-while-editing). */
    transient = new Uint8Array(0);
    /** Style table index per slot (0 = none), see `styles.ts`. */
    style = new Uint8Array(0);
    /** Viewer-owned extra bits per slot (`Extra.*`). */
    extra = new Uint8Array(0);
    /** Region index per slot on a split slide ({@link NO_REGION} = none), see `region-views.ts`. */
    region = new Uint16Array(0);
    /**
     * Current focal plane, or -1 when the viewer has no z-stack (every annotation
     * draws). Changing it is a uniform: no texel, buffer or chunk is touched.
     */
    zPlane = -1;
    /** Opacity factor of annotations on other planes; 0 hides them. */
    zGhost = 0;
    /** Called after chunks finished (re)building, with the chunks. */
    onBuilt: ((chunks: Chunk[]) => void) | null = null;
    /** Set when a frame left work for later; the owner schedules another frame. */
    needsAnotherFrame = false;

    private _fill!: Program;
    private _stroke!: Program;
    private _dot!: Program;
    private _texFeat: WebGLTexture | null = null;
    private _texSize: WebGLTexture | null = null;
    private _texPreset: WebGLTexture | null = null;
    private _texLayer: WebGLTexture | null = null;
    private _texFeat2: WebGLTexture | null = null;
    private _texFeat3: WebGLTexture | null = null;
    private _feat3Cpu = new Uint16Array(0);
    private _texStyle: WebGLTexture | null = null;
    private _feat2Cpu = new Uint8Array(0);
    private _styleRev = -1;
    private _corner: WebGLBuffer | null = null;
    private _featRows = 0;
    private _featCpu = new Uint8Array(0);
    private _sizeCpu = new Float32Array(0);
    private _dirtyMin = Infinity;
    private _dirtyMax = -1;
    private _presetRev = -1;
    private _layerRev = -1;
    private _frame = 0;
    private _gpuBytes = 0;
    private _visible: Chunk[] = [];
    private _lost = false;
    private _layerRank = new Uint16Array(256);

    constructor(canvas: HTMLCanvasElement,
                private store: AnnotationStore,
                private chunks: ChunkIndex,
                private presets: PresetRegistry,
                private layers: () => LayerRegistry,
                settings: RenderSettings,
                private styles?: StyleRegistry) {
        this.canvas = canvas;
        this.settings = settings;
        canvas.addEventListener("webglcontextlost", this._onLost, false);
        canvas.addEventListener("webglcontextrestored", this._onRestored, false);
        this._init();
    }

    get available(): boolean {
        return !!this.gl && !this._lost;
    }

    private _onLost = (e: Event) => {
        e.preventDefault();
        this._lost = true;
    };

    private _onRestored = () => {
        this._lost = false;
        for (const c of this.chunks.chunks) { c.gpu = null; c.dirty = c.dotsDirty = true; }
        this._gpuBytes = 0;
        this._init();
        this.markAll();
        this.needsAnotherFrame = true;
    };

    private _init() {
        const gl = this.canvas.getContext("webgl2", {
            alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
            preserveDrawingBuffer: false,
        }) as WebGL2RenderingContext | null;
        this.gl = gl;
        if (!gl) return;
        this._fill = this._program(FILL_VS, FILL_FS);
        this._stroke = this._program(STROKE_VS, STROKE_FS);
        this._dot = this._program(DOT_VS, DOT_FS);
        this._texFeat = null;
        this._texSize = null;
        this._texFeat2 = null;
        this._texFeat3 = null;
        this._texStyle = gl.createTexture();
        this._styleRev = -1;
        this._texPreset = gl.createTexture();
        this._texLayer = gl.createTexture();
        this._corner = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this._corner);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 2, 3]), gl.STATIC_DRAW);
        this._featRows = 0;
        this._presetRev = -1;
        this._layerRev = -1;
    }

    private _program(vs: string, fs: string): Program {
        const gl = this.gl!;
        const compile = (type: number, src: string) => {
            const sh = gl.createShader(type)!;
            gl.shaderSource(sh, src);
            gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
                const log = gl.getShaderInfoLog(sh);
                gl.deleteShader(sh);
                throw new Error("[annotations-gl] shader compile failed: " + log);
            }
            return sh;
        };
        const prog = gl.createProgram()!;
        const v = compile(gl.VERTEX_SHADER, vs), f = compile(gl.FRAGMENT_SHADER, fs);
        gl.attachShader(prog, v);
        gl.attachShader(prog, f);
        gl.bindAttribLocation(prog, ATTR.POS, "a_pos");
        gl.bindAttribLocation(prog, ATTR.SLOT, "a_slot");
        gl.bindAttribLocation(prog, ATTR.SEG, "a_seg");
        gl.bindAttribLocation(prog, ATTR.DIST, "a_dist");
        gl.bindAttribLocation(prog, ATTR.DOT, "a_dot");
        gl.bindAttribLocation(prog, ATTR.CORNER, "a_corner");
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
            throw new Error("[annotations-gl] program link failed: " + gl.getProgramInfoLog(prog));
        }
        gl.deleteShader(v);
        gl.deleteShader(f);
        const u: Record<string, WebGLUniformLocation | null> = {};
        for (const name of UNIFORMS) u[name] = gl.getUniformLocation(prog, name);
        return {prog, u};
    }

    // ------------------------------------------------------------ feature textures

    private _ensureFeatureTextures() {
        const gl = this.gl!;
        const rows = Math.max(1, Math.ceil(this.store.capacity / FEAT_W));
        if (this.transient.length < this.store.capacity) {
            const t = new Uint8Array(this.store.capacity);
            t.set(this.transient);
            this.transient = t;
        }
        this._growSideArrays(this.store.capacity);
        if (rows <= this._featRows && this._texFeat) return;
        const feat2 = new Uint8Array(rows * FEAT_W * 2);
        feat2.set(this._feat2Cpu.subarray(0, Math.min(this._feat2Cpu.length, feat2.length)));
        this._feat2Cpu = feat2;
        const feat3 = new Uint16Array(rows * FEAT_W * 4);
        feat3.set(this._feat3Cpu.subarray(0, Math.min(this._feat3Cpu.length, feat3.length)));
        this._feat3Cpu = feat3;
        const feat = new Uint8Array(rows * FEAT_W * 4);
        feat.set(this._featCpu.subarray(0, Math.min(this._featCpu.length, feat.length)));
        const size = new Float32Array(rows * FEAT_W);
        size.set(this._sizeCpu.subarray(0, Math.min(this._sizeCpu.length, size.length)));
        this._featCpu = feat;
        this._sizeCpu = size;
        const prevRows = this._featRows;
        this._featRows = rows;

        if (this._texFeat) gl.deleteTexture(this._texFeat);
        if (this._texSize) gl.deleteTexture(this._texSize);
        this._texFeat = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat);
        this._nearest();
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, FEAT_W, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, feat);
        this._texSize = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._texSize);
        this._nearest();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, FEAT_W, rows, 0, gl.RED, gl.FLOAT, size);
        if (this._texFeat2) gl.deleteTexture(this._texFeat2);
        this._texFeat2 = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat2);
        this._nearest();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8UI, FEAT_W, rows, 0, gl.RG_INTEGER, gl.UNSIGNED_BYTE, feat2);
        if (this._texFeat3) gl.deleteTexture(this._texFeat3);
        this._texFeat3 = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat3);
        this._nearest();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16UI, FEAT_W, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, feat3);
        // Re-compose the rows that did not exist before.
        if (rows > prevRows) this._markRange(prevRows * FEAT_W, Math.min(rows * FEAT_W, this.store.used) - 1);
    }

    private _nearest() {
        const gl = this.gl!;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    private _compose(slot: number) {
        const s = this.store;
        const i = slot * 4;
        const alive = slot < s.used && s.type[slot] !== 0;
        const p = alive ? s.preset[slot] : 0;
        let flags = alive ? (s.flags[slot] | this.transient[slot]) : Flag.HIDDEN;
        if (alive && KINDS.get(s.type[slot])?.base === "marker") flags |= Flag.POINT;
        this._featCpu[i] = p & 255;
        this._featCpu[i + 1] = (p >> 8) & 255;
        this._featCpu[i + 2] = flags;
        this._featCpu[i + 3] = alive ? s.layer[slot] : 0;
        if (alive) {
            const b = slot * 4;
            this._sizeCpu[slot] = Math.max(s.bbox[b + 2] - s.bbox[b], s.bbox[b + 3] - s.bbox[b + 1]);
        }
        this._feat2Cpu[slot * 2] = alive ? (this.style[slot] ?? 0) : 0;
        this._feat2Cpu[slot * 2 + 1] = alive ? (this.extra[slot] ?? 0) : 0;
        const z = slot * 4;
        this._feat3Cpu[z] = alive ? s.zMin[slot] : 0xFFFF;
        this._feat3Cpu[z + 1] = alive ? s.zMax[slot] : 0xFFFF;
        this._feat3Cpu[z + 2] = alive ? (this.region[slot] ?? NO_REGION) : NO_REGION;
    }

    private _growSideArrays(n: number) {
        if (this.style.length < n) {
            const t = new Uint8Array(n);
            t.set(this.style);
            this.style = t;
        }
        if (this.extra.length < n) {
            const t = new Uint8Array(n);
            t.set(this.extra);
            this.extra = t;
        }
        if (this.region.length < n) {
            const t = new Uint16Array(n);
            t.set(this.region);
            t.fill(NO_REGION, this.region.length);
            this.region = t;
        }
    }

    /** Attribute a slot to a region ({@link NO_REGION} clears). */
    setRegion(slot: number, index: number) {
        this._growSideArrays(Math.max(this.store.capacity, slot + 1));
        if (this.region[slot] === index) return;
        this.region[slot] = index;
        this._markRange(slot, slot);
    }

    /** Assign a style table index to a slot (0 clears). Returns the previous index. */
    setStyle(slot: number, index: number): number {
        this._growSideArrays(Math.max(this.store.capacity, slot + 1));
        const prev = this.style[slot];
        if (prev !== index) {
            this.style[slot] = index;
            this._markRange(slot, slot);
        }
        return prev;
    }

    setExtra(slot: number, bit: number, on: boolean) {
        this._growSideArrays(Math.max(this.store.capacity, slot + 1));
        const prev = this.extra[slot];
        const next = on ? prev | bit : prev & ~bit;
        if (prev !== next) {
            this.extra[slot] = next;
            this._markRange(slot, slot);
        }
    }

    private _markRange(from: number, to: number) {
        if (to < from) return;
        if (from < this._dirtyMin) this._dirtyMin = from;
        if (to > this._dirtyMax) this._dirtyMax = to;
    }

    /** Re-derive feature texels for these slots (store or transient flags changed). */
    markSlots(slots: Iterable<number>) {
        for (const s of slots) this._markRange(s, s);
    }

    markAll() {
        this._markRange(0, Math.max(0, this.store.used - 1));
    }

    setTransient(slot: number, bit: number, on: boolean) {
        if (slot >= this.transient.length) {
            const t = new Uint8Array(Math.max(this.store.capacity, slot + 1));
            t.set(this.transient);
            this.transient = t;
        }
        const prev = this.transient[slot];
        const next = on ? prev | bit : prev & ~bit;
        if (prev !== next) {
            this.transient[slot] = next;
            this._markRange(slot, slot);
            if (bit & VISIBILITY_BITS) this._staleCount(slot);
        }
    }

    /** A member appeared or vanished: its chunk's drawable count (density.ts) is stale. */
    private _staleCount(slot: number) {
        const c = this.chunks.chunkOf(slot);
        if (c) c.drawn = -1;
    }

    clearTransient(bit: number) {
        const t = this.transient;
        for (let s = 0; s < t.length; s++) {
            if (t[s] & bit) {
                t[s] &= ~bit;
                this._markRange(s, s);
                if (bit & VISIBILITY_BITS) this._staleCount(s);
            }
        }
    }

    private _flushFeatures() {
        const gl = this.gl!;
        this._ensureFeatureTextures();
        if (this._dirtyMax < 0) return;
        const from = Math.max(0, this._dirtyMin), to = Math.min(this._dirtyMax, this._featRows * FEAT_W - 1);
        for (let s = from; s <= to; s++) this._compose(s);
        const r0 = Math.floor(from / FEAT_W), r1 = Math.floor(to / FEAT_W);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, FEAT_W, r1 - r0 + 1, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE,
            this._featCpu.subarray(r0 * FEAT_W * 4, (r1 + 1) * FEAT_W * 4));
        gl.bindTexture(gl.TEXTURE_2D, this._texSize);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, FEAT_W, r1 - r0 + 1, gl.RED, gl.FLOAT,
            this._sizeCpu.subarray(r0 * FEAT_W, (r1 + 1) * FEAT_W));
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat2);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, FEAT_W, r1 - r0 + 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE,
            this._feat2Cpu.subarray(r0 * FEAT_W * 2, (r1 + 1) * FEAT_W * 2));
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
        gl.bindTexture(gl.TEXTURE_2D, this._texFeat3);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r0, FEAT_W, r1 - r0 + 1, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT,
            this._feat3Cpu.subarray(r0 * FEAT_W * 4, (r1 + 1) * FEAT_W * 4));
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        this._dirtyMin = Infinity;
        this._dirtyMax = -1;
    }

    private _flushTables() {
        const gl = this.gl!;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        if (this._presetRev !== this.presets.revision) {
            this._presetRev = this.presets.revision;
            const n = Math.max(1, this.presets.size);
            const rows = Math.ceil(n / 256);
            const data = new Uint8Array(rows * 256 * 4);
            for (let i = 0; i < this.presets.size; i++) {
                const p = this.presets.byIndex(i)!;
                const [r, g, b] = colorBytes(p.color);
                // Alpha carries the class's display state: 0 hides its annotations.
                const alpha = p.visible === false || p.removed ? (p.removed ? 255 : 0) : Math.round((p.opacity ?? 1) * 255);
                data.set([r, g, b, alpha], i * 4);
            }
            gl.bindTexture(gl.TEXTURE_2D, this._texPreset);
            this._nearest();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        }
        const styleRev = this.styles?.revision ?? 0;
        if (this._styleRev !== styleRev) {
            this._styleRev = styleRev;
            // Column 0 ("no style") must read as inherit, so the table is uploaded even without a registry.
            const data = this.styles?.table() ?? (() => {
                const t = new Float32Array(STYLE_COLUMNS * STYLE_ROWS * 4);
                for (let i = 0; i < STYLE_COLUMNS; i++) { const r = (STYLE_COLUMNS + i) * 4; t[r] = -1; t[r + 1] = -1; t[r + 2] = 1; }
                return t;
            })();
            gl.bindTexture(gl.TEXTURE_2D, this._texStyle);
            this._nearest();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, STYLE_COLUMNS, STYLE_ROWS, 0, gl.RGBA, gl.FLOAT, data);
        }
        const layers = this.layers();
        if (this._layerRev !== layers.revision) {
            this._layerRev = layers.revision;
            const data = new Uint8Array(256 * 4);
            // Unknown layer index (e.g. 0 before any layer exists) stays visible.
            for (let i = 0; i < 256; i++) data.set([255, 255, 0, 255], i * 4);
            for (let i = 0; i < layers.size; i++) {
                const l = layers.byIndex(i)!;
                const on = !l.removed && l.visible;
                data[i * 4] = on ? 255 : 0;
                data[i * 4 + 1] = Math.round(l.opacity * 255);
            }
            gl.bindTexture(gl.TEXTURE_2D, this._texLayer);
            this._nearest();
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
            // Layer order changes the draw order baked into chunk shapes.
            const prevRank = this._layerRank.slice();
            this._layerRank.fill(0);
            layers.ordered().forEach((l, k) => { this._layerRank[l.index] = k; });
            let rankChanged = false;
            for (let i = 0; i < 256; i++) if (prevRank[i] !== this._layerRank[i]) { rankChanged = true; break; }
            if (rankChanged) for (const c of this.chunks.chunks) c.dirty = true;
        }
    }

    // ------------------------------------------------------------ chunk GPU state

    freeChunk(c: Chunk) {
        const gpu = c.gpu as ChunkGpu | null;
        if (!gpu || !this.gl) { c.gpu = null; return; }
        this._freeShapes(gpu);
        this._freeDots(gpu);
        c.gpu = null;
    }

    private _freeShapes(gpu: ChunkGpu) {
        const gl = this.gl!;
        if (!gpu.shapes) return;
        if (gpu.shapes.vaoFill) gl.deleteVertexArray(gpu.shapes.vaoFill);
        if (gpu.shapes.vaoStroke) gl.deleteVertexArray(gpu.shapes.vaoStroke);
        for (const b of gpu.shapes.buffers) gl.deleteBuffer(b);
        this._gpuBytes -= gpu.shapes.bytes;
        gpu.shapes = null;
    }

    private _freeDots(gpu: ChunkGpu) {
        const gl = this.gl!;
        if (!gpu.dots) return;
        gl.deleteVertexArray(gpu.dots.vao);
        for (const b of gpu.dots.buffers) gl.deleteBuffer(b);
        this._gpuBytes -= gpu.dots.bytes;
        gpu.dots = null;
    }

    /** Bind the shared quad-corner attribute into the current VAO. */
    private _bindCorner() {
        const gl = this.gl!;
        gl.bindBuffer(gl.ARRAY_BUFFER, this._corner);
        gl.enableVertexAttribArray(ATTR.CORNER);
        gl.vertexAttribPointer(ATTR.CORNER, 1, gl.FLOAT, false, 4, 0);
        gl.vertexAttribDivisor(ATTR.CORNER, 0);
    }

    private _buffer(target: number, data: ArrayBufferView): WebGLBuffer {
        const gl = this.gl!;
        const b = gl.createBuffer()!;
        gl.bindBuffer(target, b);
        gl.bufferData(target, data, gl.STATIC_DRAW);
        return b;
    }

    private _uploadDots(c: Chunk) {
        const gl = this.gl!;
        const gpu: ChunkGpu = c.gpu || (c.gpu = {shapes: null, dots: null});
        this._freeDots(gpu);
        const d = buildDots(this.store, c);
        c.dotsDirty = false;
        if (!d.dotSlot.length) return;
        const vao = gl.createVertexArray()!;
        gl.bindVertexArray(vao);
        const bDot = this._buffer(gl.ARRAY_BUFFER, d.dot);
        gl.enableVertexAttribArray(ATTR.DOT);
        gl.vertexAttribPointer(ATTR.DOT, 3, gl.FLOAT, false, 12, 0);
        gl.vertexAttribDivisor(ATTR.DOT, 1);
        const bSlot = this._buffer(gl.ARRAY_BUFFER, d.dotSlot);
        gl.enableVertexAttribArray(ATTR.SLOT);
        gl.vertexAttribIPointer(ATTR.SLOT, 1, gl.UNSIGNED_INT, 4, 0);
        gl.vertexAttribDivisor(ATTR.SLOT, 1);
        this._bindCorner();
        gl.bindVertexArray(null);
        const bytes = d.dot.byteLength + d.dotSlot.byteLength;
        gpu.dots = {vao, buffers: [bDot, bSlot], count: d.dotSlot.length, ox: d.ox, oy: d.oy, bytes};
        this._gpuBytes += bytes;
    }

    private _uploadShapes(c: Chunk) {
        const gl = this.gl!;
        const gpu: ChunkGpu = c.gpu || (c.gpu = {shapes: null, dots: null});
        // Tight bounds now that the members are known exactly.
        this.chunks.recomputeBounds(c);
        const sh = buildShapes(this.store, c, this._layerRank);
        this._freeShapes(gpu);
        c.dirty = false;
        const buffers: WebGLBuffer[] = [];
        let vaoFill: WebGLVertexArrayObject | null = null, vaoStroke: WebGLVertexArrayObject | null = null;
        if (sh.fillIdx.length) {
            vaoFill = gl.createVertexArray()!;
            gl.bindVertexArray(vaoFill);
            buffers.push(this._buffer(gl.ARRAY_BUFFER, sh.fillPos));
            gl.enableVertexAttribArray(ATTR.POS);
            gl.vertexAttribPointer(ATTR.POS, 2, gl.FLOAT, false, 8, 0);
            buffers.push(this._buffer(gl.ARRAY_BUFFER, sh.fillSlot));
            gl.enableVertexAttribArray(ATTR.SLOT);
            gl.vertexAttribIPointer(ATTR.SLOT, 1, gl.UNSIGNED_INT, 4, 0);
            buffers.push(this._buffer(gl.ELEMENT_ARRAY_BUFFER, sh.fillIdx));
            gl.bindVertexArray(null);
        }
        if (sh.segSlot.length) {
            vaoStroke = gl.createVertexArray()!;
            gl.bindVertexArray(vaoStroke);
            buffers.push(this._buffer(gl.ARRAY_BUFFER, sh.seg));
            gl.enableVertexAttribArray(ATTR.SEG);
            gl.vertexAttribPointer(ATTR.SEG, 4, gl.FLOAT, false, 20, 0);
            gl.vertexAttribDivisor(ATTR.SEG, 1);
            gl.enableVertexAttribArray(ATTR.DIST);
            gl.vertexAttribPointer(ATTR.DIST, 1, gl.FLOAT, false, 20, 16);
            gl.vertexAttribDivisor(ATTR.DIST, 1);
            buffers.push(this._buffer(gl.ARRAY_BUFFER, sh.segSlot));
            gl.enableVertexAttribArray(ATTR.SLOT);
            gl.vertexAttribIPointer(ATTR.SLOT, 1, gl.UNSIGNED_INT, 4, 0);
            gl.vertexAttribDivisor(ATTR.SLOT, 1);
            this._bindCorner();
            gl.bindVertexArray(null);
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
        const bytes = sh.fillPos.byteLength + sh.fillSlot.byteLength + sh.fillIdx.byteLength
            + sh.seg.byteLength + sh.segSlot.byteLength;
        gpu.shapes = {vaoFill, vaoStroke, buffers, fillCount: sh.fillIdx.length, segCount: sh.segSlot.length,
            ox: sh.ox, oy: sh.oy, bytes, bySize: sh.bySize};
        this._gpuBytes += bytes;
    }

    private _evict() {
        if (this._gpuBytes <= this.settings.gpuBudgetBytes) return;
        const candidates = this.chunks.chunks
            .filter(c => (c.gpu as ChunkGpu | null)?.shapes && c.lastSeen < this._frame)
            .sort((a, b) => a.lastSeen - b.lastSeen);
        for (const c of candidates) {
            if (this._gpuBytes <= this.settings.gpuBudgetBytes * 0.8) break;
            this._freeShapes(c.gpu);
            c.dirty = true;
        }
    }

    // ------------------------------------------------------------ frame

    /** The image-space box the viewport covers. */
    static viewBounds(view: ViewState, marginPx = 0) {
        const [a, b, c, d, e, f] = view.matrix;
        const det = a * d - b * c;
        if (!det) return null;
        const inv = (x: number, y: number): [number, number] => {
            const X = x - e, Y = y - f;
            return [(d * X - c * Y) / det, (-b * X + a * Y) / det];
        };
        const pts = [inv(-marginPx, -marginPx), inv(view.cssW + marginPx, -marginPx),
            inv(-marginPx, view.cssH + marginPx), inv(view.cssW + marginPx, view.cssH + marginPx)];
        return {
            minX: Math.min(...pts.map(p => p[0])), maxX: Math.max(...pts.map(p => p[0])),
            minY: Math.min(...pts.map(p => p[1])), maxY: Math.max(...pts.map(p => p[1])),
        };
    }

    /**
     * @param plan what density handling withholds this frame (see `density.ts`)
     * @param marked chunks holding a selected, hovered or highlighted member, which
     *   draws regardless; `null` when that is not known, and nothing may be skipped
     */
    draw(view: ViewState, plan: DensityPlan | null = null, marked: ReadonlySet<Chunk> | null = null) {
        const gl = this.gl;
        this.needsAnotherFrame = false;
        if (!gl || this._lost || gl.isContextLost()) return;
        const t0 = performance.now();
        this._frame++;

        const W = Math.max(1, Math.round(view.cssW * view.dpr));
        const H = Math.max(1, Math.round(view.cssH * view.dpr));
        if (this.canvas.width !== W || this.canvas.height !== H) {
            this.canvas.width = W;
            this.canvas.height = H;
        }
        gl.viewport(0, 0, W, H);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        this._flushTables();
        this._flushFeatures();

        const dpr = view.dpr;
        // A split slide shares one pixel scale across its regions, so the first pass's is everyone's.
        const passes: {m: number[]; region: number; chunks: Chunk[]}[] = [];
        let vb: {minX: number; minY: number; maxX: number; maxY: number} | null = null;
        let visible: Chunk[];
        if (!view.passes) {
            vb = GLRenderer.viewBounds(view, 32);
            if (!vb) return;
            visible = this.chunks.query(vb.minX, vb.minY, vb.maxX, vb.maxY, this._visible);
            passes.push({m: view.matrix, region: -1, chunks: visible});
        } else {
            const all = new Set<Chunk>();
            for (const p of view.passes) {
                const pb = GLRenderer.viewBounds({...view, matrix: p.matrix}, 32);
                if (!pb) continue;
                const minX = Math.max(pb.minX, p.rect.minX), minY = Math.max(pb.minY, p.rect.minY);
                const maxX = Math.min(pb.maxX, p.rect.maxX), maxY = Math.min(pb.maxY, p.rect.maxY);
                if (minX > maxX || minY > maxY) continue;
                const list = this.chunks.query(minX, minY, maxX, maxY, []);
                for (const ch of list) all.add(ch);
                passes.push({m: p.matrix, region: p.region, chunks: list});
                vb = vb ? {minX: Math.min(vb.minX, minX), minY: Math.min(vb.minY, minY),
                    maxX: Math.max(vb.maxX, maxX), maxY: Math.max(vb.maxY, maxY)} : {minX, minY, maxX, maxY};
            }
            visible = this._visible = Array.from(all);
            if (!vb) { this._finishStats(0, t0); return; }
        }
        const m0 = passes[0]?.m ?? view.matrix;
        const scale = Math.hypot(m0[0], m0[1]) * dpr;
        if (!Number.isFinite(scale) || scale <= 0) return;
        const s = this.settings;
        const lod = s.lodPx * dpr;

        // ---- build within budget, nearest to the viewport centre first
        const cx = (vb.minX + vb.maxX) / 2, cy = (vb.minY + vb.maxY) / 2;
        const needsShapes = (ch: Chunk) => ch.maxSize * scale >= lod;
        const work = visible.filter(ch => ch.dotsDirty || !(ch.gpu as ChunkGpu | null)?.dots
            || (needsShapes(ch) && (ch.dirty || !(ch.gpu as ChunkGpu | null)?.shapes)));
        work.sort((p, q) => {
            const dp = ((p.minX + p.maxX) / 2 - cx) ** 2 + ((p.minY + p.maxY) / 2 - cy) ** 2;
            const dq = ((q.minX + q.maxX) / 2 - cx) ** 2 + ((q.minY + q.maxY) / 2 - cy) ** 2;
            return dp - dq;
        });
        const built: Chunk[] = [];
        const tb = performance.now();
        for (const ch of work) {
            if (built.length && performance.now() - tb > s.buildBudgetMs) break;
            if (ch.dotsDirty || !(ch.gpu as ChunkGpu | null)?.dots) this._uploadDots(ch);
            if (needsShapes(ch) && (ch.dirty || !(ch.gpu as ChunkGpu | null)?.shapes)) this._uploadShapes(ch);
            built.push(ch);
        }
        this.stats.lastBuildMs = performance.now() - tb;
        const pending = work.length - built.length;
        if (pending > 0) this.needsAnotherFrame = true;
        // Dirty chunks that are off-screen keep stale geometry until they are seen.
        if (built.length) this._evict();

        // ---- draw
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.DEPTH_TEST);

        // Seconds, wrapped so float32 keeps sub-frame precision for marching dashes.
        const time = (performance.now() / 1000) % 3600;
        const bindCommon = (p: Program) => {
            gl.useProgram(p.prog);
            gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this._texFeat); gl.uniform1i(p.u.u_feat, 0);
            gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this._texSize); gl.uniform1i(p.u.u_size, 1);
            gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this._texPreset); gl.uniform1i(p.u.u_preset, 2);
            gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this._texLayer); gl.uniform1i(p.u.u_layer, 3);
            gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this._texFeat2); gl.uniform1i(p.u.u_feat2, 4);
            gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this._texStyle); gl.uniform1i(p.u.u_style, 5);
            gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, this._texFeat3); gl.uniform1i(p.u.u_feat3, 6);
            gl.uniform1i(p.u.u_z, this.zPlane);
            gl.uniform1f(p.u.u_zGhost, this.zGhost);
            gl.uniform1f(p.u.u_time, time);
            gl.uniform1f(p.u.u_dpr, dpr);
            gl.uniform2f(p.u.u_res, W, H);
            gl.uniform1f(p.u.u_scale, scale);
            gl.uniform1f(p.u.u_lod, lod);
            gl.uniform1i(p.u.u_featW, FEAT_W);
        };
        let a = 0, b = 0, c = 0, d = 0, e = 0, f = 0;
        const usePass = (p: Program, pass: {m: number[]; region: number}) => {
            [a, b, c, d, e, f] = pass.m;
            gl.uniform1i(p.u.u_region, pass.region);
        };
        const setMatrix = (p: Program, ox: number, oy: number) => {
            // local → device px; the chunk origin is folded in at float64 precision
            gl.uniformMatrix3fv(p.u.u_mat, false, [
                a * dpr, b * dpr, 0,
                c * dpr, d * dpr, 0,
                (a * ox + c * oy + e) * dpr, (b * ox + d * oy + f) * dpr, 1,
            ]);
        };

        for (const ch of visible) ch.lastSeen = this._frame;

        // Shapes below `minShape` image px are discarded by the fill and stroke
        // shaders (`f.size * u_scale < u_lod`); where the chunk is ordered largest
        // first they are a suffix and are not submitted at all. The margin errs
        // towards drawing: float32 in the size texture vs float64 here.
        const minShape = lod / scale * 0.999;
        const drawn = (sh: NonNullable<ChunkGpu["shapes"]>) => drawnCounts(sh, minShape);

        if (s.fillOpacity > 0 || this.styles?.forcesFill) {
            bindCommon(this._fill);
            gl.uniform1f(this._fill.u.u_fillOpacity, s.fillOpacity);
            for (const pass of passes) {
                usePass(this._fill, pass);
                for (const ch of pass.chunks) {
                    const sh = (ch.gpu as ChunkGpu | null)?.shapes;
                    if (!sh || !sh.vaoFill || !needsShapes(ch)) continue;
                    const count = drawn(sh).fill;
                    if (!count) continue;
                    setMatrix(this._fill, sh.ox, sh.oy);
                    gl.bindVertexArray(sh.vaoFill);
                    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0);
                }
            }
        }

        if (s.strokeOpacity > 0 || this.styles?.forcesStroke) {
            bindCommon(this._stroke);
            gl.uniform1f(this._stroke.u.u_strokePx, s.strokePx * dpr);
            gl.uniform1f(this._stroke.u.u_strokeOpacity, s.strokeOpacity);
            gl.uniform1f(this._stroke.u.u_dashPx, s.dashPx * dpr);
            for (const pass of passes) {
                usePass(this._stroke, pass);
                for (const ch of pass.chunks) {
                    const sh = (ch.gpu as ChunkGpu | null)?.shapes;
                    if (!sh || !sh.vaoStroke || !needsShapes(ch)) continue;
                    const count = drawn(sh).seg;
                    if (!count) continue;
                    setMatrix(this._stroke, sh.ox, sh.oy);
                    gl.bindVertexArray(sh.vaoStroke);
                    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
                }
            }
        }

        bindCommon(this._dot);
        gl.uniform1f(this._dot.u.u_dotPx, s.dotPx * dpr);
        gl.uniform1f(this._dot.u.u_pointPx, pointPxAt(s, scale / dpr) * dpr);
        // Never above the level-of-detail size: past it a shape is real geometry.
        gl.uniform1f(this._dot.u.u_cull, plan?.mode === "cull" ? Math.min(s.cullPx ?? 0, s.lodPx) * dpr : 0);
        for (const pass of passes) {
            usePass(this._dot, pass);
            for (const ch of pass.chunks) {
                const dots = (ch.gpu as ChunkGpu | null)?.dots;
                if (!dots) continue;
                const withheld = plan?.suppressed.get(ch) ?? Suppress.NONE;
                // Nothing of this chunk would survive the vertex shader: spare the instances.
                if (withheld === Suppress.ALL && marked && !marked.has(ch) && !needsShapes(ch)) continue;
                gl.uniform1i(this._dot.u.u_suppress, withheld);
                const shapesMissing = needsShapes(ch) && !(ch.gpu as ChunkGpu).shapes;
                gl.uniform1i(this._dot.u.u_forceDots, shapesMissing ? 1 : 0);
                setMatrix(this._dot, dots.ox, dots.oy);
                gl.bindVertexArray(dots.vao);
                gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, dots.count);
            }
        }
        gl.bindVertexArray(null);

        this._finishStats(pending, t0, visible.length);
        if (built.length) this.onBuilt?.(built);
    }

    private _finishStats(pending: number, t0: number, visibleChunks = 0) {
        const st = this.stats;
        st.chunks = this.chunks.chunks.length;
        st.visibleChunks = visibleChunks;
        st.builtChunks = this.chunks.chunks.reduce((n, ch) => n + ((ch.gpu as ChunkGpu | null)?.shapes ? 1 : 0), 0);
        st.pendingBuilds = pending;
        st.gpuBytes = this._gpuBytes;
        st.lastFrameMs = performance.now() - t0;
    }

    destroy() {
        for (const c of this.chunks.chunks) this.freeChunk(c);
        const gl = this.gl;
        if (gl) {
            for (const t of [this._texFeat, this._texSize, this._texPreset, this._texLayer, this._texFeat2, this._texFeat3, this._texStyle]) if (t) gl.deleteTexture(t);
            if (this._corner) gl.deleteBuffer(this._corner);
            for (const p of [this._fill, this._stroke, this._dot]) if (p) gl.deleteProgram(p.prog);
            gl.getExtension("WEBGL_lose_context")?.loseContext();
        }
        this.canvas.removeEventListener("webglcontextlost", this._onLost);
        this.canvas.removeEventListener("webglcontextrestored", this._onRestored);
        this.gl = null;
    }
}
