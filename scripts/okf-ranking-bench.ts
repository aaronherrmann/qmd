/**
 * Score OKF ranking on the sample bundles with keyword search, and with
 * `--models` also vector and hybrid search (downloads the default models).
 *
 *   bun scripts/okf-ranking-bench.ts <bundles-dir> [--as-of 2026-12-30] [--stock]
 *       [--models] [--replay FILE] [--rerank] [--questions FILE]
 *
 * Query expansion is sampled, so compare versions with the same --replay file.
 * It records expansions and raw reranker scores on first use and replays them
 * after that. --rerank adds the reranker, which takes minutes on a CPU.
 *
 * Uses a temporary index. `--stock` drops `format: okf` from the collection.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createStore, type ExpandedQuery } from "../src/index.js";

type Question = { id: string; kind: string; question: string; query: string; first: string[]; above: [string, string][] };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "as-of": { type: "string" }, stock: { type: "boolean" }, models: { type: "boolean" }, replay: { type: "string" }, questions: { type: "string" }, rerank: { type: "boolean" } },
});
const root = positionals[0];
if (!root) throw new Error("Usage: bun scripts/okf-ranking-bench.ts <bundles-dir> [--as-of DATE] [--stock] [--models]");
if (values["as-of"]) {
  const asOf = Date.parse(values["as-of"]);
  if (Number.isNaN(asOf)) throw new Error(`Invalid --as-of date: ${values["as-of"]}`);
  Date.now = () => asOf;
}

const { queries } = JSON.parse(readFileSync(values.questions ?? new URL("../test/fixtures/okf-ranking.json", import.meta.url), "utf8")) as { queries: Question[] };
const dir = mkdtempSync(join(tmpdir(), "qmd-okf-bench-"));
const store = await createStore({
  dbPath: join(dir, "index.sqlite"),
  config: { collections: { okf: { path: resolve(root), pattern: "**/*.md", ...(values.stock ? {} : { format: "okf" as const }) } } },
});
try {
  await store.update();
  if (values.models) {
    await store.embed();
    const file = values.replay;
    const saved: { expansions: Record<string, ExpandedQuery[]>; rerank: Record<string, number> } =
      file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { expansions: {}, rerank: {} };
    const save = () => { if (file) writeFileSync(file, JSON.stringify(saved, null, 2)); };
    for (const { question } of queries) saved.expansions[question] ??= await store.expandQuery(question);
    save();
    store.internal.expandQuery = query => Promise.resolve(saved.expansions[query] ?? []);

    const rerank = store.internal.rerank;
    store.internal.rerank = async (query, documents, ...rest) => {
      const key = (text: string) => createHash("sha256").update(JSON.stringify([query, text])).digest("hex");
      const missing = documents.filter(document => saved.rerank[key(document.text)] === undefined);
      if (missing.length > 0) {
        const scores = new Map((await rerank(query, missing, ...rest)).map(result => [result.file, result.score]));
        for (const document of missing) saved.rerank[key(document.text)] = scores.get(document.file) ?? 0;
        save();
      }
      return documents
        .map(document => ({ file: document.file, score: saved.rerank[key(document.text)] ?? 0 }))
        .sort((a, b) => b.score - a.score);
    };
  }

  const strip = (path: string) => path.replace(/^qmd:\/\//, "").replace(/^okf\//, "");
  const backends: Record<string, (q: Question) => Promise<string[]>> = {
    keyword: async q => (await store.searchLex(q.query, { limit: 20 })).map(r => strip(r.filepath)),
    ...(values.models ? {
      vector: async (q: Question) => (await store.searchVector(q.question, { limit: 20 })).map(r => strip(r.filepath)),
      hybrid: async (q: Question) => (await store.search({ query: q.question, limit: 20, rerank: false })).map(r => strip(r.file)),
    } : {}),
    ...(values.models && values.rerank ? {
      "hybrid + rerank": async (q: Question) => (await store.search({ query: q.question, limit: 20 })).map(r => strip(r.file)),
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
