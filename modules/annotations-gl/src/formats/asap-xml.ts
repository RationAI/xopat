/**
 * ASAP XML: polygon outlines grouped by class.
 *
 * The format knows one shape — a list of coordinates — so every annotation is
 * written as the outline of its first ring: holes of a multipolygon, the
 * difference between a line and a polygon, and text are lost (the format's
 * `lossy` note says so). Classes travel as `Group`s, their extra fields in the
 * group's `Attributes`.
 *
 * Written and read as text, without a DOM, so it works the same in a worker or
 * a test as in the page.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord, GLAnnotationModel, PresetRecord} from "../types";
import {Shape} from "../types";
import {normalizeColor} from "../presets";
import {KINDS, shapeFromOutline} from "../kinds";
import type {DecodeResult} from "./native";

const MAX_ANNOTATIONS = 5_000_000;

const escapeXml = (v: unknown) => String(v ?? "").replace(/[<>&"']/g, c =>
    ({"<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;", "'": "&apos;"}[c] as string));

const unescapeXml = (v: string) => v.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "amp") return "&";
    if (k === "quot") return "\"";
    if (k === "apos") return "'";
    const code = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});

/** Attributes of one start tag as a plain map (names as written). */
function attributes(tag: string): Record<string, string> {
    const out: Record<string, string> = {};
    const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    for (let m = re.exec(tag); m; m = re.exec(tag)) out[m[1]] = unescapeXml(m[2] ?? m[3] ?? "");
    return out;
}

/** A meta key usable as an XML attribute name prefix. */
const attributeKey = (key: string) => /^[A-Za-z_][\w.-]*$/.test(key);

export function encodeAsapXml(model: GLAnnotationModel, options: {exportsObjects?: boolean; exportsPresets?: boolean} = {}): string {
    const out: string[] = ["<?xml version=\"1.0\"?>", "<ASAP_Annotations>", "<Annotations>"];
    if (options.exportsObjects !== false) {
        model.objects.forEach((rec, i) => {
            // Text has no outline; everything else is written as its first ring.
            const ring = rec.type === Shape.TEXT ? undefined : rec.rings[0];
            if (!ring || ring.length < 2) return;
            // ASAP has a rectangle but no ellipse: that one stays a polygon outside xOpat.
            const type = rec.type === Shape.RECT ? "Rectangle" : "Polygon";
            out.push(`<Annotation Name="Annotation ${i}" Type="${type}" PartOfGroup="${escapeXml(rec.presetId || "None")}">`, "<Coordinates>");
            for (let k = 0, n = 0; k + 1 < ring.length; k += 2, n++) {
                out.push(`<Coordinate Order="${n}" X="${ring[k]}" Y="${ring[k + 1]}"/>`);
            }
            out.push("</Coordinates>", "</Annotation>");
        });
    }
    out.push("</Annotations>");
    if (options.exportsPresets !== false) {
        out.push("<AnnotationGroups>");
        for (const p of model.presets) {
            const attrs = [`FactoryID="${escapeXml(p.factoryID)}"`];
            for (const [key, entry] of Object.entries(p.meta || {})) {
                if (!attributeKey(key)) continue;
                attrs.push(`${key}Name="${escapeXml(entry.name ?? key)}"`, `${key}Value="${escapeXml(entry.value)}"`);
            }
            out.push(`<Group Name="${escapeXml(p.presetID)}" PartOfGroup="None" Color="${escapeXml(p.color)}">`,
                `<Attributes ${attrs.join(" ")}/>`, "</Group>");
        }
        out.push("</AnnotationGroups>");
    }
    out.push("</ASAP_Annotations>");
    return out.join("\n");
}

export function decodeAsapXml(data: unknown): DecodeResult {
    const xml = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    const result: DecodeResult = {objects: [], presets: [], layers: [], skipped: 0, colorHints: {}};
    const presets = new Map<string, PresetRecord>();

    const groups = /<Group\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Group>)/g;
    for (let m = groups.exec(xml); m; m = groups.exec(xml)) {
        const a = attributes(m[1]);
        const presetID = (a.Name ?? "").slice(0, 256);
        if (!presetID) continue;
        const meta: PresetRecord["meta"] = {};
        let factoryID = "polygon";
        const inner = /<Attributes\b([^>]*?)\/?>/.exec(m[2] ?? "");
        if (inner) {
            for (const [name, value] of Object.entries(attributes(inner[1]))) {
                if (name === "FactoryID") { factoryID = value || "polygon"; continue; }
                // `<key>Name` / `<key>Value` pairs: the label and the value of one class field.
                const isName = name.endsWith("Name"), isValue = name.endsWith("Value");
                if (!isName && !isValue) continue;
                const key = name.slice(0, isName ? -4 : -5);
                if (!key || key === "__proto__") continue;
                const entry = meta[key] ?? (meta[key] = {value: ""});
                if (isName) entry.name = value; else entry.value = value;
            }
        }
        if (!meta.category) meta.category = {name: "Name", value: presetID};
        presets.set(presetID, {presetID, color: normalizeColor(a.Color) ?? "#ff0000", factoryID, meta});
    }

    const annotations = /<Annotation\b([^>]*)>([\s\S]*?)<\/Annotation>/g;
    for (let m = annotations.exec(xml); m; m = annotations.exec(xml)) {
        if (result.objects.length >= MAX_ANNOTATIONS) throw new Error("Too many annotations in one file.");
        const a = attributes(m[1]);
        const points: {order: number; x: number; y: number}[] = [];
        const coords = /<Coordinate\b([^>]*?)\/?>/g;
        for (let c = coords.exec(m[2]); c; c = coords.exec(m[2])) {
            const ca = attributes(c[1]);
            const x = Number.parseFloat(ca.X), y = Number.parseFloat(ca.Y), order = Number.parseInt(ca.Order, 10);
            if (Number.isFinite(x) && Number.isFinite(y)) points.push({order: Number.isFinite(order) ? order : points.length, x, y});
        }
        points.sort((p, q) => p.order - q.order);
        if (!points.length) { result.skipped++; continue; }
        const ring: number[] = [];
        for (const p of points) ring.push(p.x, p.y);
        const group = a.PartOfGroup && a.PartOfGroup !== "None" ? a.PartOfGroup.slice(0, 256) : "";
        // ASAP's own types: a dot is a point, anything with fewer than three corners is a line.
        const type = points.length === 1 ? Shape.POINT : points.length === 2 || /line|spline/i.test(a.Type ?? "") ? Shape.POLYLINE : Shape.POLYGON;
        const rect = /^rectangle$/i.test(a.Type ?? "") ? shapeFromOutline(KINDS.get(Shape.RECT)!, [ring]) : null;
        const rec: AnnotationRecord = rect ? {...rect, presetId: group} : {type, presetId: group, rings: [ring]};
        if (type === Shape.POINT) rec.params = {x: ring[0], y: ring[1]};
        result.objects.push(rec);
        const color = normalizeColor(a.Color);
        if (group && color && !result.colorHints[group]) result.colorHints[group] = color;
    }
    result.presets = Array.from(presets.values());
    return result;
}

/** Confidence that the text is ASAP XML (0..1). */
export function sniffAsapXml(data: unknown): number {
    if (typeof data !== "string") return 0;
    if (data.includes("<ASAP_Annotations")) return 0.95;
    return data.trimStart().startsWith("<") ? 0.3 : 0;
}
