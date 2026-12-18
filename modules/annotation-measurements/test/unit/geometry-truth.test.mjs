/**
 * Ground truth for the geometry the panel prints.
 *
 * Everything else in this module's suite checks *agreement* — that the label
 * matches the number, that the panel matches the canvas. Agreement is not
 * correctness: both sides can share one wrong scale, which is exactly how the
 * `formatArea` mix-up survived. These cases assert against values computed
 * independently of the implementation — a 100×200 rectangle is 20000, an ellipse
 * is πab, a square with a quarter-sized hole is 0.75 — so a wrong answer has
 * nowhere to hide.
 *
 * Runs against the REAL annotation factories (`objects.js` +
 * `objectGenericFactories.js`) loaded headlessly, following
 * `modules/annotations/test/unit/label-value.test.mjs`: no canvas, no fabric, no
 * browser. `getArea` only ever reads plain properties off the object, so a
 * literal stands in for a fabric instance.
 */
import { test, expect, fromRoot, installBrowserGlobals, loadBrowserScript } from "@xopat/test-harness";

let A;

globalThis.window = globalThis.window ?? globalThis;

let shims;
test.afterAll(() => shims?.restore());

test.beforeAll(async () => {
    shims = installBrowserGlobals({
        extra: {
            XOpatModuleSingleton: class {},
            XOpatHistory: { XOpatHistoryProvider: class {} },
            addModule: () => {},
            // The point factories pass `fabric.Polygon` & co. to `super()` as a
            // class reference and never instantiate one here — a marker is enough.
            fabric: {
                Rect: class {}, Ellipse: class {},
                Polygon: class {}, Polyline: class {}, Line: class {},
            },
        },
    });
    A = await loadBrowserScript(fromRoot("modules", "annotations", "annotations.js"), "OSDAnnotations");
    await loadBrowserScript(fromRoot("modules", "annotations", "objects.js"), "OSDAnnotations");
    await loadBrowserScript(fromRoot("modules", "annotations", "objectGenericFactories.js"), "OSDAnnotations");

    // The measurements module reads its own namespace off the same global.
    globalThis.window.OSDAnnotations = A;
    await import("../../raster-sampler.js");
    await import("../../geometry-metrics.js");
});

const NS = () => globalThis.AnnotationMeasurements;

/** Instantiate a real factory without a context/preset manager. */
function realFactory(Cls, factoryId) {
    return new Cls({}, { get: () => undefined }, factoryId, factoryId);
}

/** Point factories take only (context, presetManager) — the rest is fixed in super(). */
function pointFactory(Cls) {
    return new Cls({}, { get: () => undefined });
}

/** An `annotations`-like object exposing just the factory lookup `areaOf` needs. */
function annotationsWith(map) {
    return { getAnnotationObjectFactory: (id) => map[id] };
}

// ─── the factory formulas, against values computed by hand ────────────────────

test("a 100x200 rectangle measures exactly 20000 px² @unit", () => {
    const rect = realFactory(A.Rect, "rect");
    expect(rect.getArea({ width: 100, height: 200 })).toBe(20000);
});

test("an ellipse measures pi*rx*ry @unit", () => {
    const ellipse = realFactory(A.Ellipse, "ellipse");
    expect(ellipse.getArea({ rx: 50, ry: 20 })).toBeCloseTo(Math.PI * 50 * 20, 9);
});

test("a polygon measures its shoelace area, either winding @unit", () => {
    const polygon = pointFactory(A.Polygon);
    // A 3-4-5 right triangle: legs 30 and 40 → area 600.
    const triangle = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 0, y: 40 }];
    expect(polygon.getArea({ points: triangle })).toBeCloseTo(600, 9);
    // Winding must not change the magnitude — the implementation takes |sum|/2.
    expect(polygon.getArea({ points: [...triangle].reverse() })).toBeCloseTo(600, 9);
});

test("areaOf refuses a shape it cannot measure instead of guessing @unit", () => {
    const annotations = annotationsWith({ polyline: pointFactory(A.Polyline) });
    // An open path has no area; the engine must surface NaN, not 0 — 0 would be
    // a legitimate-looking measurement of an unmeasurable thing.
    const area = NS().geometry.areaOf(annotations, { factoryID: "polyline", points: [{ x: 0, y: 0 }, { x: 5, y: 0 }] });
    expect(Number.isNaN(area)).toBe(true);
});

test("a polyline measures its summed segment lengths @unit", () => {
    const polyline = pointFactory(A.Polyline);
    // 3-4-5 then a unit step: 5 + 1.
    const length = polyline.getLength({ points: [{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 5 }] });
    expect(length).toBeCloseTo(6, 9);
});

// ─── ring maths ───────────────────────────────────────────────────────────────

const SQUARE = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
const HOLE = [{ x: 2.5, y: 2.5 }, { x: 7.5, y: 2.5 }, { x: 7.5, y: 7.5 }, { x: 2.5, y: 7.5 }];

test("polygonAreaImagePx subtracts holes @unit", () => {
    const g = NS().geometry;
    expect(g.polygonAreaImagePx([SQUARE])).toBeCloseTo(100, 9);
    // 10x10 minus 5x5.
    expect(g.polygonAreaImagePx([SQUARE, HOLE])).toBeCloseTo(75, 9);
});

test("a degenerate ring has no area rather than a negative one @unit", () => {
    const g = NS().geometry;
    // A hole larger than its outer ring must clamp at 0, never go negative.
    expect(g.polygonAreaImagePx([HOLE, SQUARE])).toBe(0);
    expect(Number.isNaN(g.polygonAreaImagePx([]))).toBe(true);
});

test("ringSignedArea carries the winding, centroid sits at the middle @unit", () => {
    const g = NS().geometry;
    expect(g.ringSignedArea(SQUARE)).toBeCloseTo(100, 9);
    expect(g.ringSignedArea([...SQUARE].reverse())).toBeCloseTo(-100, 9);

    const c = g.centroid(SQUARE);
    expect(c.x).toBeCloseTo(5, 9);
    expect(c.y).toBeCloseTo(5, 9);
});

test("pointInRing decides inside and outside @unit", () => {
    const g = NS().geometry;
    expect(g.pointInRing({ x: 5, y: 5 }, SQUARE)).toBe(true);
    expect(g.pointInRing({ x: 15, y: 5 }, SQUARE)).toBe(false);
    expect(g.pointInRing({ x: -0.001, y: 5 }, SQUARE)).toBe(false);
});

// ─── ratios ───────────────────────────────────────────────────────────────────

/** Two rects whose areas are known exactly: 20000 and 5000. */
function ratioFixture() {
    const annotations = annotationsWith({ rect: realFactory(A.Rect, "rect") });
    return {
        annotations,
        big: { factoryID: "rect", width: 100, height: 200 },
        small: { factoryID: "rect", width: 50, height: 100 },
    };
}

test("areaRatio is the exact quotient of two known areas @unit", () => {
    const { annotations, big, small } = ratioFixture();
    const res = NS().geometry.areaRatio(annotations, small, big);
    expect(res.numeratorAreaPx).toBe(5000);
    expect(res.denominatorAreaPx).toBe(20000);
    expect(res.ratio).toBeCloseTo(0.25, 12);
});

test("areaRatioAgainstSet sums the denominators @unit", () => {
    const { annotations, big, small } = ratioFixture();
    const res = NS().geometry.areaRatioAgainstSet(annotations, small, [big, big]);
    expect(res.denominatorAreaPx).toBe(40000);
    expect(res.ratio).toBeCloseTo(0.125, 12);
});

test("areaRatioBetweenSets sums both sides @unit", () => {
    const { annotations, big, small } = ratioFixture();
    // 2 x 5000 over 20000.
    const res = NS().geometry.areaRatioBetweenSets(annotations, [small, small], [big]);
    expect(res.numeratorAreaPx).toBe(10000);
    expect(res.denominatorAreaPx).toBe(20000);
    expect(res.ratio).toBeCloseTo(0.5, 12);
});

test("swapping the two sides gives the reciprocal @unit", () => {
    // The property the swap button rests on. Before sets were allowed on both
    // sides, one of these two was simply not expressible.
    const { annotations, big, small } = ratioFixture();
    const forward = NS().geometry.areaRatioBetweenSets(annotations, [small], [big]);
    const reverse = NS().geometry.areaRatioBetweenSets(annotations, [big], [small]);

    expect(forward.ratio).toBeCloseTo(0.25, 12);
    expect(reverse.ratio).toBeCloseTo(4, 12);
    expect(forward.ratio * reverse.ratio).toBeCloseTo(1, 12);
});

test("a set with an unmeasurable member counts the rest @unit", () => {
    const { annotations, big, small } = ratioFixture();
    // A member whose factory reports no area must not poison the sum with NaN.
    const unmeasurable = { factoryID: "rect" };
    const res = NS().geometry.areaRatioBetweenSets(annotations, [small, unmeasurable], [big]);
    expect(res.numeratorAreaPx).toBe(5000);
    expect(res.ratio).toBeCloseTo(0.25, 12);
});

test("a zero denominator yields NaN, not Infinity @unit", () => {
    const { annotations, small } = ratioFixture();
    const empty = { factoryID: "rect", width: 0, height: 0 };
    expect(Number.isNaN(NS().geometry.areaRatio(annotations, small, empty).ratio)).toBe(true);
    expect(Number.isNaN(NS().geometry.areaRatioAgainstSet(annotations, small, []).ratio)).toBe(true);
});

test("getGeometric never formats a missing area — an open shape has a length only @unit", async () => {
    await import("../../measurement-engine.js");
    const engine = new globalThis.AnnotationMeasurements.MeasurementEngine({
        annotations: {
            getAnnotationObjectFactory: () => ({
                getArea: () => undefined,
                getLength: () => 300,
            }),
        },
    });
    const geo = engine.getGeometric(null, { factoryID: "line" });
    expect(geo.areaLabel).toBe(null);
    expect(geo.isClosed).toBe(false);
    expect(geo.lengthLabel).toBe("300 px");
    expect(Number.isNaN(geo.areaImagePx)).toBe(true);
});

// ─── distances ────────────────────────────────────────────────────────────────

/** Polygons by their points; `open` ones are paths with a length and no area. */
function distanceFixture() {
    const annotations = annotationsWith({
        polygon: { toPointArray: (o) => o.points, getArea: () => 1 },
        polyline: { toPointArray: (o) => o.points, getArea: () => undefined },
    });
    const square = (x, y, size) => ({
        factoryID: "polygon",
        points: [{ x, y }, { x: x + size, y }, { x: x + size, y: y + size }, { x, y: y + size }],
    });
    return { annotations, square };
}

test("two regions apart are as far apart as the gap between them @unit", () => {
    const { annotations, square } = distanceFixture();
    const res = NS().geometry.nearestDistance(annotations, square(0, 0, 10), [square(50, 0, 10)]);
    expect(res.distancePx).toBeCloseTo(40, 12);
    expect(res.relation).toBe("apart");
});

test("regions whose boundaries cross are at distance 0 @unit", () => {
    // (0,0)-(10,10) against (5,5)-(15,15): the outlines intersect at (10,5) and
    // (5,10), yet no vertex of either is closer than 5 px to an edge of the other
    // — which is what a vertex-to-edge minimum reported: 5 px of clearance for a
    // lesion that crosses its margin.
    const { annotations, square } = distanceFixture();
    const res = NS().geometry.nearestDistance(annotations, square(0, 0, 10), [square(5, 5, 10)]);
    expect(res.distancePx).toBe(0);
    expect(res.relation).toBe("crossing");
});

test("regions that only touch are at distance 0 too @unit", () => {
    const { annotations, square } = distanceFixture();
    expect(NS().geometry.nearestDistance(annotations, square(0, 0, 10), [square(10, 0, 10)]).distancePx).toBe(0);
    expect(NS().geometry.nearestDistance(annotations, square(0, 0, 10), [square(10, 10, 10)]).distancePx).toBe(0);
});

test("a region inside another keeps its distance to the boundary — that is the margin @unit", () => {
    const { annotations, square } = distanceFixture();
    const tumour = square(40, 30, 10), specimen = square(0, 0, 100);

    const inside = NS().geometry.nearestDistance(annotations, tumour, [specimen]);
    expect(inside.distancePx).toBeCloseTo(30, 12);   // top edge is the nearest
    expect(inside.relation).toBe("inside");

    const contains = NS().geometry.nearestDistance(annotations, specimen, [tumour]);
    expect(contains.distancePx).toBeCloseTo(30, 12);
    expect(contains.relation).toBe("contains");
});

test("an open path has no closing edge to measure against @unit", () => {
    // An L-shaped polyline (0,0) → (100,0) → (100,100). Closed, it would gain a
    // diagonal from (100,100) back to (0,0), and a point at (40,60) would sit
    // ~14 px from that chord nobody drew. Open, the nearest real segment is 40
    // away… measured to the small square at (40,60).
    const { annotations, square } = distanceFixture();
    const path = { factoryID: "polyline", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] };
    const dot = square(40, 60, 2);

    const res = NS().geometry.nearestDistance(annotations, dot, [path]);
    expect(res.distancePx).toBeCloseTo(58, 12);      // from x = 42 to the segment x = 100
    expect(res.relation).toBe("apart");              // a path encloses nothing

    const closed = { ...path, factoryID: "polygon" };
    expect(NS().geometry.nearestDistance(annotations, dot, [closed]).distancePx).toBeLessThan(15);
});

test("segmentsIntersect covers crossing, touching, collinear and disjoint @unit", () => {
    const hit = (a, b, c, d) => NS().geometry.segmentsIntersect(
        { x: a[0], y: a[1] }, { x: b[0], y: b[1] }, { x: c[0], y: c[1] }, { x: d[0], y: d[1] });
    expect(hit([0, 0], [10, 10], [0, 10], [10, 0])).toBe(true);    // X
    expect(hit([0, 0], [10, 0], [5, 0], [5, 5])).toBe(true);       // T
    expect(hit([0, 0], [10, 0], [5, 0], [15, 0])).toBe(true);      // collinear overlap
    expect(hit([0, 0], [10, 0], [11, 0], [15, 0])).toBe(false);    // collinear apart
    expect(hit([0, 0], [10, 0], [0, 1], [10, 1])).toBe(false);     // parallel
    expect(hit([0, 0], [4, 4], [5, 0], [9, 1])).toBe(false);
});

// ─── ratios of things with no area ────────────────────────────────────────────

test("a ratio whose top is an open shape is unavailable, not 0 % @unit", () => {
    const { annotations, big } = ratioFixture();
    // A ruler: its factory reports no area. Summing that as 0 printed "= 0.0000
    // (0.0 %)" — an answer to a question that has none.
    const ruler = { factoryID: "rect" };
    const res = NS().geometry.areaRatioBetweenSets(annotations, [ruler], [big]);
    expect(Number.isNaN(res.ratio)).toBe(true);
    expect(res.reason).toBe("numerator-no-area");

    const zero = NS().geometry.areaRatioBetweenSets(annotations, [big], []);
    expect(zero.reason).toBe("denominator-no-area");
    expect(NS().geometry.areaRatioBetweenSets(annotations, [big], [big]).reason).toBe(null);
});
