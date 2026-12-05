/**
 * Regions of interest in the UI: the rows behind the CSV export, and the CSV
 * itself (quoted, formula-safe). The numbers come from the engine; only the
 * flattening is checked here.
 */
import { test, expect, installVan } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

await installVan();
const { buildFrom, cleanup } = makeBuilder("roi-table");
const m = await buildFrom("roi-entry", `export {roiRows, roiRowsToCsv} from "./roi";`);
test.afterAll(cleanup);

const STATS = [
    { roiId: 7, areaPx: 10000, areaUm2: 625, total: 3, densityPerMm2: 4800,
        byPreset: [
            { presetId: "cell", count: 2, areaPx: 200, areaUm2: 12.5, fraction: 0.02 },
            { presetId: "=evil", count: 1, areaPx: 0, areaUm2: 0, fraction: 0 },
        ] },
    { roiId: 9, areaPx: 400, total: 0, byPreset: [] },
];

test("one total row per ROI, then one row per class; µm² when calibrated, px² otherwise", () => {
    const rows = m.roiRows(STATS, id => `ROI ${id}`, p => p.toUpperCase(), "All");
    expect(rows.map(r => [r.roi, r.className, r.count])).toEqual([
        ["ROI 7", "All", 3], ["ROI 7", "CELL", 2], ["ROI 7", "=EVIL", 1],
        ["ROI 9", "All", 0],
    ]);
    expect(rows[0]).toMatchObject({ roiArea: "625.0", area: "12.5", fraction: "0.0200", density: "4800.0" });
    // 2 cells in 625 µm² = 0.000625 mm²
    expect(rows[1].density).toBe("3200.0");
    // Uncalibrated: pixels, and no density.
    expect(rows[3]).toMatchObject({ roiArea: "400", area: "0", density: "" });
});

test("CSV quotes every cell and defuses spreadsheet formulas", () => {
    const rows = m.roiRows(STATS, id => `ROI "${id}"`, p => p.toUpperCase(), "All");
    const csv = m.roiRowsToCsv(rows, c => c);
    const lines = csv.split("\n");
    expect(lines[0]).toBe('"roi","roiId","roiArea","className","count","area","fraction","density"');
    expect(lines[1].startsWith('"ROI ""7""","7"')).toBe(true);
    expect(lines[3]).toContain(`"'=EVIL"`);
    expect(lines).toHaveLength(5);
});
