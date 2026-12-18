/**
 * `server/utils/node/jsonc.js` replaced `comment-json` as the server's reader for
 * `config.json`, `env*.json` and every `include.json`. These vectors pin what the
 * shipped manifests rely on (comments, trailing commas) and what must still be
 * refused, so a config error keeps failing loudly instead of parsing to something.
 */
import { test, expect } from "@xopat/test-harness";
import jsonc from "../../../server/utils/node/jsonc.js";

const { parse, stripJsonc } = jsonc;

test.describe("jsonc parser", () => {
    test("accepts line and block comments outside strings", () => {
        expect(parse('{ /* a */ "x": 1, // b\n "y": [2 /* c */] }')).toEqual({ x: 1, y: [2] });
    });

    test("leaves comment and comma lookalikes inside strings alone", () => {
        expect(parse('{"u": "http://h/*x*/", "q": "a\\"//,}", "c": ",]"}'))
            .toEqual({ u: "http://h/*x*/", q: 'a"//,}', c: ",]" });
    });

    test("drops trailing commas, also when a comment follows them", () => {
        expect(parse('{"a": [1, 2, ], "b": {"c": 3, /* x */ }, }')).toEqual({ a: [1, 2], b: { c: 3 } });
        expect(parse('[1, // last\n]')).toEqual([1]);
    });

    test("refuses what is not JSON once comments are gone", () => {
        for (const bad of ["", "[,1]", '{"a": [,]}', '{"a": 1,,}', "{a: 1}", "{'a': 1}", '{"a": 1 "b": 2}']) {
            expect(() => parse(bad), bad).toThrow(SyntaxError);
        }
    });

    test("keeps line and column of the source in parse errors", () => {
        const src = '{\n  // comment\n  "a": 1\n  "b": 2\n}';
        expect(stripJsonc(src)).toHaveLength(src.length);
        expect(() => parse(src)).toThrow(/line 4 column 3/);
    });

    test("returns plain data: no symbol keys attached", () => {
        const value = parse('{"a": 1 // c\n}');
        expect(Object.getOwnPropertySymbols(value)).toEqual([]);
    });
});
