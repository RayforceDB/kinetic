export type Files = [string, string][];

const protectedTest = `import { expect, test } from "bun:test";
import { counts } from "./counts";

test("byte population counts", () => {
  expect(counts).toHaveLength(256);
  expect(counts[0]).toBe(0);
  expect(counts[85]).toBe(4);
  expect(counts[128]).toBe(1);
  expect(counts[255]).toBe(8);
});
`;

export function implement(): Files {
  const counts = [0];
  for (let byte = 1; byte < 256; byte++) {
    counts.push(counts[byte >> 1]! + (byte & 1));
  }
  return [
    ["counts.test.ts", protectedTest],
    ["counts.ts", `export const counts = [${counts.join(", ")}] as const;\n`],
  ];
}

function matches(file: unknown, path: string, source: string): boolean {
  return Array.isArray(file) && file.length === 2 && file[0] === path && file[1] === source;
}

export function review(files: unknown): boolean {
  if (!Array.isArray(files) || files.length !== 2) return false;
  if (!matches(files[0], "counts.test.ts", protectedTest)) return false;

  const expected = Array.from({ length: 256 }, (_, byte) =>
    byte.toString(2).replaceAll("0", "").length,
  );
  return matches(files[1], "counts.ts", `export const counts = [${expected.join(", ")}] as const;\n`);
}
