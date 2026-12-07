import DicomTools from "./dicom-query.mjs";
import { loadVendorScript } from "./lazy-lib.mjs";
import { slideAffine } from "./slide-orientation.mjs";

/**
 * The pixel ↔ slide-millimetre mapping for one slide.
 *
 * `SCOORD3D` graphic data is millimetres in the slide frame of reference. This
 * used to be treated as a plain scale of image pixels, which is right only when
 * `ImageOrientationSlide` is the identity at a zero origin — and it never is on
 * real data: every IDC slide declares `[0,-1,0,-1,0,0]`, which swaps and negates
 * both axes. So every annotation this plugin wrote landed somewhere else for a
 * conformant reader, and every one it read back landed somewhere else for us.
 * Round-tripping inside xOpat hid it, because both directions were wrong the
 * same way.
 *
 * With no descriptor (a store that carries no orientation) this degrades to
 * exactly the previous arithmetic.
 */
const slideAffineFor = (meta) => slideAffine({
    ...(meta?.slideTransform || {}),
    micronsX: Number(meta?.micronsX) || 0.25,
    micronsY: Number(meta?.micronsY) || 0.25,
});

/**
 * dcmjs, on first use.
 *
 * 1.64 MB that used to be parsed at boot in every session. It is needed only to
 * read or write DICOM SR — i.e. when annotations are actually imported or
 * exported — never to open a slide.
 */
const ensureDcmjs = () => loadVendorScript(
    "dcmjs", new URL('./dist/dcmjs.js', import.meta.url).href);

/**
 * Resolves the DICOM slide metadata (pixel spacing, FrameOfReferenceUID, study
 * and series UIDs, patient) for the viewer a conversion is about. Installed by
 * the plugin, which owns the slide lookup; this module only knows the format.
 * @type {((viewer: any) => object|undefined)|undefined}
 */
let slideMetaResolver;
export function setSlideMetaResolver(resolver) {
    slideMetaResolver = resolver;
}

/** Slide metadata for one conversion: given explicitly, else from the viewer behind it. */
function slideMetaFor(fctx) {
    const given = fctx.options?.meta;
    if (given?.frameOfReferenceUID) return given;
    const viewer = fctx.context?.viewer
        // `viewerId` alone may match several viewports; the pipeline resolves which.
        ?? IO_PIPELINE.viewerFor(fctx.io);
    return viewer ? slideMetaResolver?.(viewer) : undefined;
}

/**
 * What an encoded SR says, without parsing it back.
 *
 * The file itself is useless for change detection — every write mints fresh
 * UIDs and a timestamp — so the content items are hashed instead (FNV-1a over
 * their JSON, which includes the co-encoded preset blob, so a preset-only change
 * is "dirty" too). Items are built deterministically from canvas + palette
 * state: equal state ⇒ equal hash.
 * @return {{hash: string, hasAnnotations: boolean, hasPresets: boolean}}
 */
export function summarizeSrItems(items) {
    const list = items || [];
    const text = JSON.stringify(list);
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    const presetsItem = list.find(o => o.ValueType === "TEXT"
        && o.ConceptNameCodeSequence?.[0]?.CodeValue === DicomSrCodec._PRESETS_CONCEPT.CodeValue);
    return {
        hash: (h >>> 0).toString(36) + ":" + text.length,
        hasAnnotations: list.some(o => o.ValueType === "SCOORD3D"),
        hasPresets: !!presetsItem && presetsItem.TextValue !== "[]",
    };
}

/** Summary of each file `encode` produced, keyed by the buffer it returned. */
const summaries = new WeakMap();

/** {@link summarizeSrItems} of a buffer this format encoded, or undefined for foreign bytes. */
export function srSummaryOf(buffer) {
    return buffer && typeof buffer === "object" ? summaries.get(buffer) : undefined;
}

/** {@link summarizeSrItems} of the model as it would be encoded for `meta`'s slide. */
export function summarizeSrModel(model, meta, fctx = {}) {
    return summarizeSrItems(new DicomSrCodec({ options: {}, ...fctx }).buildItems(model, meta));
}

/**
 * What the codec asks for object factories when the caller gave no context: the
 * fabric engine itself when it is the deployment's engine, else the WebGL
 * engine's stand-in for those factories (`annotations`; `annotations-gl` before
 * the engine rename).
 */
function defaultAnnotationsModule() {
    const fabric = globalThis.OSDAnnotations;
    if (fabric?.engine === "fabric") return fabric.instance();
    const gl = ["annotations", "annotations-gl"].map(id => globalThis.singletonModule?.(id))
        .find(m => m && typeof m.layerFor === "function");
    return gl?.constructor?.fabric?.factoryShim?.(() => gl.activePresetId?.() ?? "") ?? fabric?.instance?.();
}

class DicomSrCodec {
    /** @param {IOFormatContext} fctx */
    constructor(fctx) {
        this.options = fctx.options || {};
        this.module = fctx.context?.module || defaultAnnotationsModule();
    }

    // Private concept code carrying the xOpat preset blob inside the SR
    // ContentSequence. Standard DICOM SR has no native slot for "drawing
    // presets" (color/style/factory templates) — we co-encode them as a
    // single TEXT item tagged with this private concept so we can find &
    // strip it on decode without confusing it with a real text annotation.
    // Pre-existing SR files (without this item) decode cleanly to
    // `presets: []`, preserving backwards compatibility.
    static _PRESETS_CONCEPT = {
        CodeValue: "XOPAT.PRESETS",
        CodingSchemeDesignator: "99XOPAT",
        CodeMeaning: "xOpat Annotation Presets"
    };

    // Private concept code attached as a CONTAINS child item under each
    // SCOORD3D annotation, carrying the per-annotation `presetID`. Without
    // this child, decode falls back to the default preset's id for every
    // annotation — "classes not preserved". With it, the combination of the
    // XOPAT.PRESETS blob (preset definitions) + this per-annotation pointer
    // round-trips the full class binding. Pre-existing SR files without the
    // child decode unchanged (default-preset fallback path).
    static _PRESETID_CONCEPT = {
        CodeValue: "XOPAT.PRESETID",
        CodingSchemeDesignator: "99XOPAT",
        CodeMeaning: "xOpat Per-Annotation Preset Id"
    };

    // Same mechanism for the annotation's layer: a CONTAINS/TEXT child holding
    // the JSON descriptor `{id, name, position}` the annotations module writes on
    // every exported object. Layers have no record of their own anywhere, so
    // this child is the whole of what an SR keeps of them.
    static _LAYER_CONCEPT = {
        CodeValue: "XOPAT.LAYER",
        CodingSchemeDesignator: "99XOPAT",
        CodeMeaning: "xOpat Per-Annotation Layer"
    };

    // --- EXPORT: OSD -> DICOM ---
    /**
     * The SR ContentSequence items for a native model `{objects, presets}`.
     * Pure with respect to the file: no UIDs, no timestamps, no dcmjs.
     */
    buildItems(model, meta) {
        const annotations = this.options.exportsObjects === false ? [] : (model?.objects || []);
        if (!meta?.micronsX || !meta?.micronsY) throw new Error("Missing pixel spacing metadata for export");

        const objects = [];

        for (let i = 0; i < annotations.length; i++) {
            const obj = annotations[i];

            // Generate DICOM items (handles specific geometry types)
            const dicomItems = this._toDicomItems(obj, meta);

            const presetIdValue = obj.presetID != null && obj.presetID !== "" ? String(obj.presetID) : null;

            for (const dicomItem of dicomItems) {
                dicomItem.RelationshipType = "CONTAINS";
                dicomItem.ValueType = "SCOORD3D";
                dicomItem.ReferencedFrameOfReferenceUID = meta.frameOfReferenceUID;
                dicomItem.ConceptNameCodeSequence = [this._getConceptCodeForFactory(obj.factoryID)];

                // Add text label if present
                let textValue = obj.text || obj.name || obj.description || "";
                if (textValue) {
                    dicomItem.TextValue = textValue.substring(0, 64);
                }

                // Per-annotation preset binding. See `_PRESETID_CONCEPT`.
                // The XOPAT.PRESETS blob (below) carries the preset
                // *definitions*; this child gives each annotation a stable
                // pointer back into that set, restoring class and colour
                // after re-import. Without this, every annotation imports
                // under the default preset and "classes are lost".
                //
                // It does NOT restore the shape: `factoryID` is decided by
                // `_getFactoryForConceptCode` from the graphic type before
                // `factory.create` runs, and this pointer is stamped onto
                // `presetID` only afterwards. A rect/ellipse/angle written as
                // POLYGON therefore still imports as a polygon — see
                // README.md "What survives a round trip".
                if (presetIdValue) {
                    dicomItem.ContentSequence = (dicomItem.ContentSequence || []).concat({
                        RelationshipType: "CONTAINS",
                        ValueType: "TEXT",
                        ConceptNameCodeSequence: [this.constructor._PRESETID_CONCEPT],
                        TextValue: presetIdValue,
                    });
                }
                if (obj.layer && typeof obj.layer === "object") {
                    dicomItem.ContentSequence = (dicomItem.ContentSequence || []).concat({
                        RelationshipType: "CONTAINS",
                        ValueType: "TEXT",
                        ConceptNameCodeSequence: [this.constructor._LAYER_CONCEPT],
                        TextValue: JSON.stringify(obj.layer),
                    });
                }

                objects.push(dicomItem);
            }
        }

        // Co-encode presets as one TEXT ContentSequence item carrying the
        // serialised preset list. See `_PRESETS_CONCEPT` for rationale.
        //
        // The full session palette is exported (not just presets used on this
        // slide): slide hydration merges presets by id (upsert, never delete),
        // so the snapshot can only add — and a preset the user created but has
        // not yet drawn with must survive a slide switch. Accepted quirk:
        // deleting a preset from the palette only propagates to a slide's SR
        // when that slide is next saved.
        //
        // An EMPTY array is still emitted: a "supersede" SR written after the
        // user deletes all annotations must be a well-formed snapshot that
        // decodes to `{objects: [], presets: []}` (merge of [] is a no-op).
        const presets = this.options.exportsPresets === false ? undefined : model?.presets;
        if (Array.isArray(presets)) {
            objects.push({
                RelationshipType: "CONTAINS",
                ValueType: "TEXT",
                ConceptNameCodeSequence: [this.constructor._PRESETS_CONCEPT],
                TextValue: JSON.stringify(presets),
            });
        }

        return objects;
    }

    // --- IMPORT: DICOM -> OSD ---
    async decode(data, meta) {
        const dcmjs = await ensureDcmjs();

        // Patch BEFORE reading
        this.constructor._patchDcmjsDictionary(dcmjs);

        let dataset = data;
        if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
            const dicomData = dcmjs.data.DicomMessage.readFile(data);
            dataset = dcmjs.data.DicomMetaDictionary.naturalizeDataset(dicomData.dict);
        }

        const objects = [];
        let presets = [];
        const contentSeq = dataset.ContentSequence || [];
        const PRESETS_CODE = this.constructor._PRESETS_CONCEPT.CodeValue;

        for (const item of contentSeq) {
            // xOpat preset blob, co-encoded as a TEXT item with a private
            // concept code. Strip it from the annotation stream and feed it
            // back through the framework's preset import path (handled by
            // annotations-canvas.js::_applyImportState when `presets` is
            // non-empty on the returned payload).
            if (item.ValueType === "TEXT"
                && item.ConceptNameCodeSequence?.[0]?.CodeValue === PRESETS_CODE) {
                try {
                    const parsed = JSON.parse(item.TextValue);
                    if (Array.isArray(parsed)) presets = parsed;
                } catch (e) {
                    console.warn("[dicom] failed to parse preset blob:", e);
                }
                continue;
            }

            if (item.ValueType !== "SCOORD3D" || !item.GraphicData) continue;

            const conceptCode = item.ConceptNameCodeSequence?.[0]?.CodeValue;

            // Per-annotation preset binding (see `_PRESETID_CONCEPT` on the
            // encode side). dcmjs may surface single-item ContentSequences
            // as a plain object instead of an array — normalize.
            const PRESETID_CODE = this.constructor._PRESETID_CONCEPT.CodeValue;
            const childContentRaw = item.ContentSequence;
            const childContent = Array.isArray(childContentRaw)
                ? childContentRaw
                : (childContentRaw ? [childContentRaw] : []);
            const childPresetId = childContent.find(c =>
                c?.ValueType === "TEXT"
                && c?.ConceptNameCodeSequence?.[0]?.CodeValue === PRESETID_CODE
            )?.TextValue;

            // Generate Fabric Object
            const fabricObj = this._createFabricObjectFromDicom(
                item.GraphicType, item.GraphicData, meta, conceptCode, item.TextValue, childPresetId
            );

            if (fabricObj) {
                const layerText = childContent.find(c =>
                    c?.ValueType === "TEXT"
                    && c?.ConceptNameCodeSequence?.[0]?.CodeValue === this.constructor._LAYER_CONCEPT.CodeValue
                )?.TextValue;
                if (typeof layerText === "string") {
                    // Parsed only; the annotations module validates the
                    // descriptor where every import ends up.
                    try { fabricObj.layer = JSON.parse(layerText); } catch (e) { /* no layer */ }
                }
                objects.push(fabricObj);
            }
        }
        return { objects: objects, presets: presets };
    }

    // --- HELPER: Create Fabric Object from DICOM Data ---
    _createFabricObjectFromDicom(type, data, meta, conceptCode, textValue, presetIdOverride) {
        // SCOORD3D millimetres -> image pixels. Orientation and origin included:
        // see `slideAffineFor`, and `slide-orientation.mjs` for why a scale alone
        // is wrong on every file that declares ImageOrientationSlide.
        const affine = slideAffineFor(meta);

        // 1. Convert DICOM floats to Pixel Points
        const points = [];
        if (Array.isArray(data)) {
            for (let i = 0; i < data.length; i += 3) {
                const x = data[i];
                const y = data[i+1];
                if (Number.isFinite(x) && Number.isFinite(y)) {
                    points.push(affine.toPixel(x, y));
                }
            }
        }
        if (points.length === 0) return null;

        // 2. Identify Factory
        const factoryID = this._getFactoryForConceptCode(conceptCode, type);
        const factory = this.module.getAnnotationObjectFactory(factoryID);
        if (!factory) {
            console.warn(`No factory found for ${factoryID}`);
            return null;
        }

        // 3. Reconstruct Creation Parameters
        let parameters;
        const deconvertor = (p) => ({x: p.x, y: p.y});

        try {
            // Text: Manually construct params to correctly set left/top
            if (factoryID === "text") {
                parameters = {
                    x: points[0].x,
                    y: points[0].y,
                    left: points[0].x,
                    top: points[0].y,
                    text: textValue || "Text"
                };
            }
            // Line: Use factory method to get [x1, y1, x2, y2]
            else if (factory.fromPointArray) {
                parameters = factory.fromPointArray(points, deconvertor);
            }
            else {
                parameters = points;
            }
        } catch (e) {
            console.warn(`Failed to reconstruct ${factoryID}:`, e);
            return null;
        }

        // 4. Inject Text / Name
        if (textValue && factoryID !== "text") {
            if (typeof parameters === 'object' && !Array.isArray(parameters)) {
                parameters.name = textValue;
            }
        }

        // 5. Create Fabric Object
        // CLONE options to prevent pollution of shared references (fixes "jump to same origin" issue).
        // Pass the default preset so `getCommonProperties` includes a `presetID` —
        // otherwise factory.create produces objects without one, and
        // updateSingleAnnotationVisuals warns when the synchronous render path
        // triggered by text/grouped factories sees them mid-import.
        const defaultPreset = this.module.presets.get();
        const commonProps = this.module.presets.getCommonProperties(defaultPreset);
        const options = OpenSeadragon.extend(true, {}, commonProps);

        let fabricObj = factory.create(parameters, options);

        // Restore the per-annotation preset binding when the DICOM SR
        // carried it (see `_PRESETID_CONCEPT`). Falls back to the default
        // preset only when no per-annotation pointer was encoded — covers
        // pre-fix SR files and legacy imports.
        if (fabricObj) {
            if (presetIdOverride) {
                fabricObj.presetID = presetIdOverride;
            } else if (!fabricObj.presetID && defaultPreset?.presetID) {
                fabricObj.presetID = defaultPreset.presetID;
            }
        }

        // 6. Post-Creation Fixups
        if (fabricObj) {
            if (textValue && factoryID !== "text") {
                fabricObj.name = textValue;
            }
            if (fabricObj._objects) {
                // todo: avoid calling factory.create(...) above, and ensure the objects were created correctly
                //  this looks like API correction usecase - we would like to have generic create factory method
                //  that always takes same parameters and creates object for import (create should work for 'enlivened' objects already)
                fabricObj.objects = fabricObj._objects;
            }
        }

        return fabricObj;
    }

    // --- HELPER: MAPPINGS ---
    _getConceptCodeForFactory(factoryID) {
        switch (factoryID) {
            case "line":
                return { CodeValue: "121206", CodingSchemeDesignator: "DCM", CodeMeaning: "Distance" };
            case "text":
                return { CodeValue: "121106", CodingSchemeDesignator: "DCM", CodeMeaning: "Comment" };
            default:
                return { CodeValue: "111030", CodingSchemeDesignator: "DCM", CodeMeaning: "Image Region" };
        }
    }

    _getFactoryForConceptCode(codeValue, graphicType) {
        // 121206 "Distance" was exported as a ruler by older xOpat versions;
        // the retired ruler factory is replaced by `line`, same geometry.
        if (codeValue === "121206") return "line";
        if (codeValue === "121106") return "text";
        if (graphicType === "POINT" || graphicType === "MULTIPOINT") return "point";
        if (graphicType === "POLYLINE") return "polyline";
        return "polygon";
    }

    // --- CONVERSION HELPERS ---
    _toDicomItems(obj, meta) {
        const factory = this.module.getAnnotationObjectFactory(obj.factoryID);
        if (!factory) return [];

        let points;
        try {
            // Try standard conversion first
            // `{x, y}` points. Spelled out rather than taken from
            // `OSDAnnotations.AnnotationObjectFactory.withObjectPoint`: this codec also
            // serves the annotations-gl module, where that global does not exist.
            points = factory.toPointArray(obj, (x, y) => ({x, y}));
        } catch (e) {
            // Ignore errors here, we'll try fallbacks
        }

        const fid = obj.factoryID;

        // [FIX] Arrow Export: Handle missing points by digging into Group children
        if ((!points || points.length === 0 || !Number.isFinite(points[0]?.x)) && fid === 'arrow') {
            const innerObjects = obj._objects || obj.objects;

            if (innerObjects && innerObjects.length > 0) {
                // Arrow is a Group [Line, marker]. We need the Line (index 0).
                const line = innerObjects[0];

                if (Number.isFinite(line.x1) && Number.isFinite(line.y1)) {
                    // Coordinates in a Fabric Group are relative to the group center.
                    // We must convert them to absolute image coordinates.

                    const gLeft = Number(obj.left) || 0;
                    const gTop = Number(obj.top) || 0;
                    const gWidth = Number(obj.width) || 0;
                    const gHeight = Number(obj.height) || 0;

                    // Calculate Group Center (assuming origin is Top/Left, which is standard for these JSON exports)
                    const centerX = gLeft + (gWidth / 2);
                    const centerY = gTop + (gHeight / 2);

                    // Add relative line coords to group center
                    const p1 = { x: centerX + line.x1, y: centerY + line.y1 };
                    const p2 = { x: centerX + line.x2, y: centerY + line.y2 };

                    points = [p1, p2];
                }
            }
        }
        // [FIX] Standard Line fallback
        else if ((!points || points.length === 0) && fid === 'line') {
            if (Number.isFinite(obj.x1) && Number.isFinite(obj.y1)) {
                points = [{ x: obj.x1, y: obj.y1 }, { x: obj.x2, y: obj.y2 }];
            }
        }

        if (!points || points.length === 0) return [];

        // Image pixels -> SCOORD3D millimetres in the frame of reference, through
        // the slide's own orientation and origin. One conversion, stated once,
        // both ways (see `_createFabricObjectFromDicom` for the inverse).
        if (!Number.isFinite(Number(meta.micronsX)) || !Number.isFinite(Number(meta.micronsY))) return [];
        const affine = slideAffineFor(meta);

        let graphicType = "POLYGON";
        if (fid === "polyline" || fid === "line" || fid === "arrow") graphicType = "POLYLINE";
        else if (fid === "point" || fid === "text") graphicType = "POINT";

        const toGraphicData = (pts) => {
            const data = [];
            for(let p of pts) {
                if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
                    const mm = affine.toSlide(p.x, p.y);
                    data.push(mm.x, mm.y, 0.0);
                }
            }
            return data;
        };

        if (Array.isArray(points[0])) {
            const items = [];
            for (const ring of points) {
                const gData = toGraphicData(ring);
                if (gData.length > 0) items.push({ GraphicType: graphicType, GraphicData: gData });
            }
            return items;
        } else {
            const gData = toGraphicData(points);
            return gData.length > 0 ? [{ GraphicType: graphicType, GraphicData: gData }] : [];
        }
    }

    static _patchDcmjsDictionary(dcmjs) {
        const dict = dcmjs.data.DicomMetaDictionary.dictionary;
        const nameMap = dcmjs.data.DicomMetaDictionary.nameMap;
        const tags = [
            { tag: "00700022", vr: "FL", name: "GraphicData", vm: "1-n" },
            { tag: "00700023", vr: "CS", name: "GraphicType", vm: "1" },
            { tag: "0040A010", vr: "CS", name: "RelationshipType", vm: "1" },
            { tag: "0040A040", vr: "CS", name: "ValueType", vm: "1" },
            { tag: "0040A043", vr: "SQ", name: "ConceptNameCodeSequence", vm: "1" },
            { tag: "0040A160", vr: "UT", name: "TextValue", vm: "1" },
            { tag: "0040A730", vr: "SQ", name: "ContentSequence", vm: "1" },
            { tag: "00200052", vr: "UI", name: "FrameOfReferenceUID", vm: "1" },
            { tag: "00081199", vr: "SQ", name: "ReferencedSOPSequence", vm: "1" },
            { tag: "0008114A", vr: "SQ", name: "ReferencedInstanceSequence", vm: "1" },
            { tag: "00081115", vr: "SQ", name: "ReferencedSeriesSequence", vm: "1" },
            { tag: "00080100", vr: "SH", name: "CodeValue", vm: "1" },
            { tag: "00080102", vr: "SH", name: "CodingSchemeDesignator", vm: "1" },
            { tag: "00080104", vr: "LO", name: "CodeMeaning", vm: "1" }
        ];
        tags.forEach(t => { if (!dict[t.tag]) { dict[t.tag] = t; nameMap[t.name] = t; } });
    }

    /** Wrap SR content items into a complete DICOM file for `meta`'s study/series. */
    static write(objects, meta, dcmjs) {
        this._patchDcmjsDictionary(dcmjs);

        const now = new Date();
        const yyyy = now.getFullYear();
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        const hh = String(now.getHours()).padStart(2, '0');
        const min = String(now.getMinutes()).padStart(2, '0');
        const ss = String(now.getSeconds()).padStart(2, '0');
        const dicomDate = `${yyyy}${mm}${dd}`;
        const dicomTime = `${hh}${min}${ss}.000`;

        const { DicomMetaDictionary, DicomDict } = dcmjs.data;

        const dataset = {
            PatientID: meta.patient?.patientID || "ANONYMOUS",
            PatientName: meta.patient?.name || "ANONYMOUS",
            StudyInstanceUID: meta.studyUID,
            SeriesInstanceUID: DicomMetaDictionary.uid(),
            SOPInstanceUID: DicomMetaDictionary.uid(),
            SOPClassUID: "1.2.840.10008.5.1.4.1.1.88.34",
            Modality: "SR",
            Manufacturer: "xOpat",
            SeriesDescription: "Microscopy Annotations",
            InstanceNumber: 1,
            ContentDate: dicomDate,
            ContentTime: dicomTime,
            SeriesDate: dicomDate,
            SeriesTime: dicomTime,
            ReferencedSeriesSequence: [{
                SeriesInstanceUID: meta.seriesUID,
                ReferencedInstanceSequence: []
            }],
            VerificationFlag: "UNVERIFIED",
            CompletionFlag: "COMPLETE",
            ConceptNameCodeSequence: [{
                CodeValue: "126000", CodingSchemeDesignator: "DCM", CodeMeaning: "Imaging Measurement Report"
            }],
            ContentSequence: objects
        };

        const metaInfo = {
            FileMetaInformationVersion: new Uint8Array([0, 1]).buffer,
            MediaStorageSOPClassUID: dataset.SOPClassUID,
            MediaStorageSOPInstanceUID: dataset.SOPInstanceUID,
            TransferSyntaxUID: "1.2.840.10008.1.2.1",
            ImplementationClassUID: "1.2.826.0.1.3680043.9.7356.1.1",
            ImplementationVersionName: "dcmjs-0.0",
        };

        const denormalized = DicomMetaDictionary.denaturalizeDataset(dataset);
        const dicomDict = new DicomDict(metaInfo);
        dicomDict.dict = denormalized;
        return dicomDict.write();
    }
}

/**
 * The format descriptor. Its codec speaks the annotations module's native model
 * (`{objects, presets}`), which is also what `annotations-gl` bridges to
 * (`registerNativeFormat`) — one codec serves both modules.
 */
export const dicomSrFormat = {
    domain: "annotations",
    id: "dicom",
    title: 'DICOM SR',
    description: 'DICOM Structured Report (TID 1500)',
    extensions: [".dcm"],
    contentType: "application/dicom",
    binary: true,
    traits: { allProps: false },

    /**
     * A complete SR file for the slide behind this conversion, or `undefined`
     * when there is no DICOM slide to describe: an SR is a statement about a
     * specific series, so without one there is nothing this format can say.
     */
    async encode(model, fctx) {
        const meta = slideMetaFor(fctx);
        if (!meta) return undefined;
        const items = new DicomSrCodec(fctx).buildItems(model, meta);
        const buffer = DicomSrCodec.write(items, meta, await ensureDcmjs());
        summaries.set(buffer, summarizeSrItems(items));
        return buffer;
    },

    decode: (data, fctx) => new DicomSrCodec(fctx).decode(data, slideMetaFor(fctx)),

    // DICOM Part 10: a 128-byte preamble, then the magic "DICM".
    sniff(data) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
            : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : undefined;
        if (!bytes || bytes.length < 132) return 0;
        return bytes[128] === 0x44 && bytes[129] === 0x49 && bytes[130] === 0x43 && bytes[131] === 0x4d ? 1 : 0;
    },
};

IO_PIPELINE.formats.register(dicomSrFormat);
