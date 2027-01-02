import { describe, expect, it } from "bun:test";
import { lintRule } from "./test/test-utils.ts";

const invalid = `
test("missing prefix", () => {});
it.only('another missing prefix', () => {});
test.skip.each([[1]])("missing prefix for %s", () => {});
it(\`template without a prefix\`, () => {});
test("should", () => {});
it("should   ", check);
test("should \\t", check);
it("should \\n", check);
test.each(rows)("match in %s for %s", check);
test("Should use lowercase", () => {});
`;

const valid = `
test("should accept a quoted title", () => {});
it.only('should accept a single-quoted title', () => {});
it.each([["not a title"]])("should accept a table row %s", () => {});
test.skip.each([["not a title"]])(\`should accept a chained template\`, () => {});
it.if("feature")("should allow a feature", check);
it(\`\${title}\`, check);
describe.each(rows)("group in %s for %s", suite);
test(dynamicTitle, () => {});
it(makeTitle(), () => {});
describe("group without a prefix", () => {});
other.test("unrelated function", () => {});
`;

const invalidRows = `
it.each([["a+b a.b", "a.b"]])(
  "should return the original UTF-16 column in %s for %s",
  (text, symbol) => {},
);
test.concurrent.each(rows)('should return a match for %s with %d', check);
it.if(enabled).each(rows)(\`should return a match in %s for %s.\`, check);
test.each(rows)("should return a match in %s for %s ", check);
`;

const validRows = `
it.each([["a+b a.b", "a.b"]])(
  "should return the original UTF-16 column when the input is '%s' and the requested symbol is '%s'",
  (text, symbol) => {},
);
test.each(rows)("should return a match if lookup succeeds in %s for %s", check);
it.each(rows)("should return a match when lookup succeeds in %s for %s", check);
it.each(rows)("should normalize %s to %s", check);
it.each(rows)("should reject %s", check);
it.each(rows)("should print the value: %s", check);
test.each(rows)("should display the total (%p)", check);
test("should \\tprint the value", check);
it.each(rows)("should return an empty list", check);
it("should print placeholders in %s for %s", check);
describe.each(rows)("should group in %s for %s", suite);
other.test.each(rows)("should group in %s for %s", check);
it.each([["should match in %s for %s"]])(dynamicTitle, check);
it.each(rows)(\`should match \${condition} in %s for %s\`, check);
`;

describe("use-should-test-title", () => {
  it("should reject literal titles without the exact should prefix", () => {
    expect(lintRule("use-should-test-title", invalid)).toEqual(
      [
        '"missing prefix"',
        "'another missing prefix'",
        '"missing prefix for %s"',
        "`template without a prefix`",
        '"should"',
        '"should   "',
        '"should \\t"',
        '"should \\n"',
        '"match in %s for %s"',
        '"Should use lowercase"',
      ].map((source) => ({ category: "plugin", severity: "error", source })),
    );
  });

  it("should allow prefixed and dynamic titles without inspecting table data", () => {
    expect(lintRule("use-should-test-title", valid)).toEqual([]);
  });

  it("should highlight table titles when placeholders append unlabeled conditions", () => {
    expect(lintRule("use-should-test-title", invalidRows)).toEqual(
      [
        '"should return the original UTF-16 column in %s for %s"',
        "'should return a match for %s with %d'",
        "`should return a match in %s for %s.`",
        '"should return a match in %s for %s "',
      ].map((source) => ({ category: "plugin", severity: "error", source })),
    );
  });

  it("should allow explicit conditions, unconditional results and unrelated calls", () => {
    expect(lintRule("use-should-test-title", validRows)).toEqual([]);
  });
});
