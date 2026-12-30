/**
 * Score OKF ranking on the sample bundles with keyword search, and with
 * `--models` also vector and hybrid search (downloads the default models).
 *
 *   bun scripts/okf-ranking-bench.ts <bundles-dir> [--as-of 2026-12-30] [--stock] [--models]
 *
 * Uses a temporary index. `--stock` drops `format: okf` from the collection.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createStore } from "../src/index.js";

type Question = { id: string; kind: string; question: string; query: string; first: string[]; above: [string, string][] };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "as-of": { type: "string" }, stock: { type: "boolean" }, models: { type: "boolean" } },
});
const root = positionals[0];
if (!root) throw new Error("Usage: bun scripts/okf-ranking-bench.ts <bundles-dir> [--as-of DATE] [--stock] [--models]");
if (values["as-of"]) {
  const asOf = Date.parse(values["as-of"]);
  if (Number.isNaN(asOf)) throw new Error(`Invalid --as-of date: ${values["as-of"]}`);
  Date.now = () => asOf;
}

const { queries } = JSON.parse(readFileSync(new URL("../test/fixtures/okf-ranking.json", import.meta.url), "utf8")) as { queries: Question[] };
const dir = mkdtempSync(join(tmpdir(), "qmd-okf-bench-"));
const store = await createStore({
  dbPath: join(dir, "index.sqlite"),
  config: { collections: { okf: { path: resolve(root), pattern: "**/*.md", ...(values.stock ? {} : { format: "okf" as const }) } } },
});
try {
  await store.update();
  if (values.models) await store.embed();

  const strip = (path: string) => path.replace(/^qmd:\/\//, "").replace(/^okf\//, "");
  const backends: Record<string, (q: Question) => Promise<string[]>> = {
    keyword: async q => (await store.searchLex(q.query, { limit: 20 })).map(r => strip(r.filepath)),
    ...(values.models ? {
      vector: async (q: Question) => (await store.searchVector(q.question, { limit: 20 })).map(r => strip(r.filepath)),
      hybrid: async (q: Question) => (await store.search({ query: q.question, limit: 20 })).map(r => strip(r.file)),
    } : {}),
  };

  for (const [name, search] of Object.entries(backends)) {
    let firsts = 0, pairs = 0, pairTotal = 0;
    console.log(`\n${name}`);
    for (const q of queries) {
      const files = await search(q);
      const first = q.first.includes(files[0] ?? "");
      const rank = (file: string) => { const index = files.indexOf(file); return index < 0 ? Infinity : index; };
      const ordered = q.above.filter(([better, worse]) => rank(better) < rank(worse)).length;
      firsts += first ? 1 : 0;
      pairs += ordered;
      pairTotal += q.above.length;
      console.log(`  ${first ? "✓" : "✗"} ${q.id.padEnd(20)} ${q.kind.padEnd(17)} pairs ${ordered}/${q.above.length}  ${files.slice(0, 3).join(", ")}`);
    }
    console.log(`  right first result ${firsts}/${queries.length}, right order ${pairs}/${pairTotal}`);
  }
} finally {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}
