/**
 * Comment threads and annotation files: the parts that decide what the user
 * reads and what a download is called, without a browser.
 */
import { test, expect, installVan } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { buildFrom, cleanup } = makeBuilder("comments-files");
const dom = await installVan();
const m = await buildFrom("comments-entry", `
    export {buildThreads, relativeTime, authorColor} from "./comments";
    export {formatOfFileName, exportFileName} from "./io";
`);
test.afterAll(() => {
    cleanup();
    dom.restore();
});

const c = (id, at, extra = {}) => ({ id, content: id, createdAt: new Date(at).toISOString(), ...extra });

test("threads: roots oldest first, each with its live replies in order", () => {
    const threads = m.buildThreads([
        c("b", 2000), c("a", 1000),
        c("a2", 5000, { replyTo: "a" }), c("a1", 3000, { replyTo: "a" }),
        c("gone", 4000, { replyTo: "a", removed: true }),
    ]);
    expect(threads.map(t => [t.comment.id, t.placeholder, t.replies.map(r => r.id)])).toEqual([
        ["a", false, ["a1", "a2"]],
        ["b", false, []],
    ]);
});

test("a removed comment vanishes — unless replies hang on it, then a placeholder holds the thread", () => {
    const threads = m.buildThreads([
        c("lonely", 1000, { removed: true }),
        c("parent", 2000, { removed: true }),
        c("child", 3000, { replyTo: "parent" }),
    ]);
    expect(threads).toHaveLength(1);
    expect(threads[0].comment.id).toBe("parent");
    expect(threads[0].placeholder).toBe(true);
    expect(threads[0].replies.map(r => r.id)).toEqual(["child"]);
});

test("replies whose parent never arrived are kept under a placeholder, not dropped", () => {
    const threads = m.buildThreads([c("orphan", 3000, { replyTo: "missing" }), c("root", 1000)]);
    expect(threads.map(t => [t.comment.id, t.placeholder])).toEqual([["root", false], ["missing", true]]);
    expect(threads[1].replies[0].id).toBe("orphan");
    expect(m.buildThreads(undefined)).toEqual([]);
    expect(m.buildThreads("nope")).toEqual([]);
});

test("relative time steps from seconds to years", () => {
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const ago = s => m.relativeTime(now - s * 1000, now);
    expect(ago(5)).toEqual({ key: "justNow" });
    expect(ago(59)).toEqual({ key: "justNow" });
    expect(ago(60)).toEqual({ key: "minutesAgo", count: 1 });
    expect(ago(59 * 60)).toEqual({ key: "minutesAgo", count: 59 });
    expect(ago(3 * 3600)).toEqual({ key: "hoursAgo", count: 3 });
    expect(ago(2 * 86400)).toEqual({ key: "daysAgo", count: 2 });
    expect(ago(15 * 86400)).toEqual({ key: "weeksAgo", count: 2 });
    expect(ago(100 * 86400)).toEqual({ key: "monthsAgo", count: 3 });
    expect(ago(800 * 86400)).toEqual({ key: "yearsAgo", count: 2 });
    // A clock that is behind must not produce "in -3 minutes".
    expect(m.relativeTime(now + 60_000, now)).toEqual({ key: "justNow" });
});

test("an author always gets the same colour, and it is a colour", () => {
    expect(m.authorColor("Eva")).toBe(m.authorColor("Eva"));
    expect(m.authorColor("Eva")).not.toBe(m.authorColor("Petr"));
    expect(m.authorColor("")).toMatch(/^hsl\(\d+ 65% 45%\)$/);
    expect(m.authorColor("<script>")).toMatch(/^hsl\(\d+ 65% 45%\)$/);
});

test("a file's format is the longest extension that matches its name", () => {
    const formats = [
        { id: "native", extensions: [".json"] },
        { id: "geo-json", extensions: [".xo.geo.json", ".geojson", ".geo.json"] },
        { id: "qupath", extensions: [".qu.geo.json"] },
        { id: "asap-xml", extensions: [".xml"] },
    ];
    expect(m.formatOfFileName("slide.json", formats)).toBe("native");
    expect(m.formatOfFileName("slide.geo.json", formats)).toBe("geo-json");
    expect(m.formatOfFileName("Slide.QU.GEO.JSON", formats)).toBe("qupath");
    expect(m.formatOfFileName("a.xml", formats)).toBe("asap-xml");
    expect(m.formatOfFileName("notes.txt", formats)).toBeUndefined();
    expect(m.formatOfFileName(undefined, formats)).toBeUndefined();
});

test("an export is named after its slide, viewport, date and content", () => {
    const base = { slide: "TCGA-01", viewport: "osd-0", date: "2026-11-28", content: "all", selection: false, extension: ".json" };
    expect(m.exportFileName(base)).toBe("TCGA-01--viewer-osd-0-2026-11-28-all.json");
    expect(m.exportFileName({ ...base, content: "annotations", selection: true, extension: "xo.geo.json", viewport: "" }))
        .toBe("TCGA-01-2026-11-28-annotations-selection.xo.geo.json");
    // What a file system would refuse never reaches the name.
    expect(m.exportFileName({ ...base, slide: "a/b\\c:d*?", viewport: "", content: "presets" })).toBe("a_b_c_d_-2026-11-28-presets.json");
    expect(m.exportFileName({ ...base, slide: "", viewport: "", extension: "" })).toBe("slide-2026-11-28-all");
});
