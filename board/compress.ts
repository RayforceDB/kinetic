// Writes FILE.br and FILE.gz beside each text file of a built board, for the image's server: bun compress.ts DIR
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const dir = process.argv[2];
if (!dir) throw Error("usage: bun compress.ts DIR");
for (const f of readdirSync(dir, { recursive: true }).map(String)) {
  if (!/\.(html|js|css|json|webmanifest|svg)$/.test(f)) continue;
  const raw = readFileSync(join(dir, f));
  if (raw.length < 1024) continue;
  writeFileSync(join(dir, `${f}.br`), brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
  writeFileSync(join(dir, `${f}.gz`), gzipSync(raw, { level: 9 }));
}
