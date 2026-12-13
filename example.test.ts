import { expect, test } from "bun:test";
import { implement, review } from "./example";

test("accepts the generated pair in order", () => {
  const files = implement();
  expect(files.map(([path]) => path)).toEqual(["counts.test.ts", "counts.ts"]);
  expect(review(files)).toBe(true);
});

test("rejects even a whitespace change to the protected test", () => {
  const files = implement();
  files[0]![1] += "\n";
  expect(review(files)).toBe(false);
});

test("rejects altered paths and reversed order", () => {
  for (const index of [0, 1]) {
    const files = implement();
    files[index]![0] = "./" + files[index]![0];
    expect(review(files)).toBe(false);
  }
  expect(review(implement().reverse())).toBe(false);
});

test("rejects a single incorrect count", () => {
  const files = implement();
  files[1]![1] = files[1]![1].replace("[0,", "[1,");
  expect(review(files)).toBe(false);
});

test("rejects additional code without running it", () => {
  const files = implement();
  files[1]![1] += 'throw new Error("unexpected execution");\n';
  expect(review(files)).toBe(false);
});

test("rejects extra files, missing files, and malformed entries", () => {
  const files = implement();
  expect(review([...files, ["extra.ts", ""]])).toBe(false);
  expect(review(files.slice(1))).toBe(false);
  expect(review([files[0], [...files[1]!, "extra"]])).toBe(false);
  expect(review([null, files[1]])).toBe(false);
  expect(review(null)).toBe(false);
});
