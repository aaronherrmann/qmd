/**
 * okf.test.ts - Collections that declare `format: okf`. Lexical search only,
 * so no models are needed.
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okfRankingFactor } from "../src/okf.js";
import { createStore, type MetadataFilter, type QMDStore } from "../src/index.js";
import { extractDocumentMetadata, METADATA_LIMITS } from "../src/metadata.js";
import { DEFAULT_EMBED_MODEL, extractDocumentTitle, extractIndexedTitle, indexedTitleFor } from "../src/store.js";
import type { Collection } from "../src/collections.js";

const okf = (yaml: string, path = "metrics/revenue.md") =>
  extractDocumentMetadata(`---\n${yaml}\n---\n\n# Schema\n\nBody.\n`, path, "okf");

describe("OKF metadata", () => {
  test("reads top-level and nested fields", () => {
    expect(okf([
      "type: Metric", "title: Revenue", "tags: [sales, finance]", "stale_after: 2026-09-23",
      "generated: { by: agent/1, at: '2026-06-01T00:00:00Z' }",
      "verified:", "  - { by: 'human:a', at: '2026-06-02T00:00:00Z' }", "  - { by: 'process:b' }",
      "sources:", "  - { id: s, resource: https://example.com }", "  - { id: broken }",
      "x-acme-owner: finance",
    ].join("\n")).metadata).toEqual({
      type: "Metric", title: "Revenue", tags: ["sales", "finance"], status: "stable", stale_after: "2026-09-23",
      "generated.by": "agent/1", "generated.at": "2026-06-01T00:00:00Z", "verified.tier": "human-reviewed",
      "verified.by": ["human:a"], "verified.at": ["2026-06-02T00:00:00Z"],
      "sources.resource": ["https://example.com"], "x-acme-owner": "finance",
    });
  });

  test("accepts one verifier written as a bare mapping", () => {
    expect(okf("type: Metric\nverified: { by: 'human:a', at: '2026-06-02' }").metadata["verified.by"]).toEqual(["human:a"]);
  });

  test("leaves out values metadata cannot hold without failing the document", () => {
    const extraction = okf("type: Metric\ntags: []\nowner: null\nexecutor: { resource: /x.md }\nmixed: [1, a]");
    expect(extraction.error).toBeUndefined();
    expect(extraction.metadata).toEqual({ type: "Metric", status: "stable", "verified.tier": "unverified" });
  });

  test("qmd.metadata wins, and its errors still count", () => {
    expect(okf("type: Metric\nstatus: draft\nqmd: { metadata: { status: mine } }").metadata)
      .toEqual({ type: "Metric", status: "mine", "verified.tier": "unverified" });
    expect(okf("type: Metric\nqmd: { metadata: { bad: null } }").error).toBeDefined();
  });

  test("extension keys cannot exceed the key limit or displace OKF fields", () => {
    const extra = Array.from({ length: 80 }, (_, i) => `k${i}: 1`).join("\n");
    const { metadata, error } = okf(`${extra}\ntype: Metric\ntags: [a]`);
    expect(error).toBeUndefined();
    expect(Object.keys(metadata)).toHaveLength(METADATA_LIMITS.maxKeys);
    expect(metadata).toMatchObject({ type: "Metric", tags: ["a"] });
  });

  test("skips reserved files, untyped files, and collections without the format", () => {
    expect(okf("type: Metric", "index.md").metadata).toEqual({});
    expect(okf("type: Metric", "a/log.md").metadata).toEqual({});
    expect(okf("title: Readme", "README.md").metadata).toEqual({});
    expect(extractDocumentMetadata("---\ntype: Metric\n---\n", "a.md").metadata).toEqual({});
  });
});

describe("OKF titles", () => {
  const doc = (yaml: string) => `---\n${yaml}\n---\n\n# Schema\n`;

  test("prefers the frontmatter title, then the first heading, then the file name", () => {
    expect(extractDocumentTitle(doc("type: T\ntitle: Orders"), "tables/orders.md", "okf")).toBe("Orders");
    expect(extractDocumentTitle(doc("type: T"), "tables/orders.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle("---\ntype: T\n---\n\nNo heading.\n", "tables/orders.md", "okf")).toBe("orders");
    expect(extractDocumentTitle(doc("type: T\ntitle: '  '"), "tables/orders.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle(doc("okf_version: '0.3'\ntitle: Acme"), "index.md", "okf")).toBe("Acme");
  });

  test("keeps the ordinary rules everywhere else", () => {
    expect(extractDocumentTitle(doc("title: Readme"), "README.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle(doc("type: [broken"), "orders.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle(doc("type: T\ntitle: Orders"), "orders.md")).toBe("Schema");
  });
});

describe("OKF trust", () => {
  const tier = (yaml: string) => okf(`type: T\n${yaml}`).metadata["verified.tier"];
  const NOW = Date.parse("2026-12-30T12:00:00Z");
  const factor = (metadata: Record<string, unknown>, query = "margin", path = "kb/a.md") => okfRankingFactor(metadata, path, query, NOW);

  test("derives the tier from verifications of the current text", () => {
    const human = "{ by: 'human:a', at: '2026-06-02T00:00:00Z' }";
    const machine = "{ by: 'process:b', at: '2026-06-05' }";
    expect(tier(`verified: [${human}, ${machine}]`)).toBe("human-reviewed");
    expect(tier(`verified: ${machine}`)).toBe("machine-confirmed");
    expect(tier(`generated: { by: x/1, at: '2026-06-03' }\nverified: [${human}, ${machine}]`)).toBe("machine-confirmed");
    expect(tier(`generated: { by: x/1, at: '2026-07-01' }\nverified: [${human}, ${machine}]`)).toBe("unverified");
    expect(tier("verified: { by: 'team:a', at: '2026-06-02' }")).toBe("machine-confirmed");
    expect(tier("tags: [a]")).toBe("unverified");
  });

  test("demotes retired, draft, stale and listing documents and favors reviewed ones", () => {
    expect(factor({ status: "stable" })).toBe(1);
    expect(factor({ status: "deprecated" })).toBeLessThan(factor({ status: "draft" }));
    expect(factor({ status: "draft" })).toBeLessThan(1);
    expect(factor({ "verified.tier": "human-reviewed" })).toBeGreaterThan(factor({ "verified.tier": "machine-confirmed" }));
    expect(factor({}, "margin", "kb/index.md")).toBeLessThan(1);
  });

  test("treats stale_after as an instant, and an unreadable one as stale", () => {
    expect(factor({ stale_after: "2026-12-31" })).toBe(1);
    expect(factor({ stale_after: "2026-12-30T12:00:00Z" })).toBeLessThan(1);
    expect(factor({ stale_after: "next year" })).toBeLessThan(1);
    expect(factor({ stale_after: "" })).toBe(1);
  });

  test("does not demote deprecated documents when the query asks for them", () => {
    expect(factor({ status: "deprecated" }, "Legacy margin")).toBe(1);
  });
});

describe("OKF collections", () => {
  let dir: string;
  let store: QMDStore | undefined;
  const onlyMetrics: MetadataFilter = { field: "type", operator: "eq", value: "Metric" };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "qmd-okf-"));
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "revenue.md"), "---\ntype: Metric\ntitle: Net revenue\n---\n\n# Schema\n\nOrders total.\n");
    await writeFile(join(dir, "docs", "orders.md"), "---\ntype: Table\ntitle: Orders\n---\n\n# Schema\n\nOrders rows.\n");
  });
  afterEach(async () => {
    await store?.close();
    store = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function open(options: Partial<Collection>): Promise<QMDStore> {
    await store?.close();
    store = undefined;
    store = await createStore({
      dbPath: join(dir, "index.sqlite"),
      config: { collections: { docs: { path: join(dir, "docs"), pattern: "**/*.md", ...options } } },
    });
    return store;
  }
  const titles = async (s: QMDStore, filter?: MetadataFilter) =>
    (await s.searchLex("orders", { filter })).map(result => result.title).sort();

  test("filters on top-level fields and returns real titles", async () => {
    const s = await open({ format: "okf" });
    await s.update();
    expect(await titles(s, onlyMetrics)).toEqual(["Net revenue"]);
    expect(await titles(s)).toEqual(["Net revenue", "Orders"]);
  });

  test("adding and removing the format re-reads unchanged files", async () => {
    let s = await open({});
    await s.update();
    expect(await titles(s, onlyMetrics)).toEqual([]);
    expect(await titles(s)).toEqual(["Schema", "Schema"]);

    s = await open({ format: "okf" });
    expect((await s.update()).updated).toBe(2);
    expect(await titles(s, onlyMetrics)).toEqual(["Net revenue"]);
    expect((await s.update()).unchanged).toBe(2);

    s = await open({});
    expect((await s.update()).updated).toBe(2);
    expect(await titles(s, onlyMetrics)).toEqual([]);
    expect(await titles(s)).toEqual(["Schema", "Schema"]);
  });

  test("ranks a current document above a deprecated one, only with the format", async () => {
    await writeFile(join(dir, "docs", "revenue.md"), "---\ntype: Metric\ntitle: Orders orders\nstatus: deprecated\n---\n\nOrders orders orders.\n");
    let s = await open({});
    await s.update();
    expect((await s.searchLex("orders"))[0]!.displayPath).toBe("docs/revenue.md");
    s = await open({ format: "okf" });
    await s.update();
    const results = await s.searchLex("orders");
    expect(results.map(r => r.displayPath)).toEqual(["docs/orders.md", "docs/revenue.md"]);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
    // The deprecated document is the better text match, so the cut must come after trust.
    expect((await s.searchLex("orders", { limit: 1 }))[0]!.displayPath).toBe("docs/orders.md");
  });

  test("keeps the trust order when the reranker prefers a deprecated document", async () => {
    await writeFile(join(dir, "docs", "revenue.md"), "---\ntype: Metric\ntitle: Net revenue\nstatus: deprecated\n---\n\nOrders total.\n");
    const s = await open({ format: "okf" });
    await s.update();
    s.internal.rerank = (_query, documents) =>
      Promise.resolve(documents.map(d => ({ file: d.file, score: d.file.endsWith("revenue.md") ? 1 : 0.95 })));
    s.internal.expandQuery = () => Promise.resolve([]);
    const hybrid = await s.search({ query: "orders", explain: true });
    expect(hybrid.map(r => r.displayPath)).toEqual(["docs/orders.md", "docs/revenue.md"]);
    expect(hybrid[1]!.explain!.rerankScore).toBeCloseTo(0.75);
    const structured = await s.search({ queries: [{ type: "lex", query: "orders" }], explain: true });
    expect(structured[1]!.explain!.rerankScore).toBeCloseTo(0.75);
  });

  test("embeds the indexed title", async () => {
    const s = await open({ format: "okf" });
    await s.update();
    const db = s.internal.db;
    const row = db.prepare("SELECT d.hash, c.doc FROM documents d JOIN content c ON c.hash = d.hash WHERE d.path = 'revenue.md'")
      .get() as { hash: string; doc: string };
    expect(extractIndexedTitle(db, row.hash, row.doc, "revenue.md")).toBe("Net revenue");
    expect(extractIndexedTitle(db, "other", row.doc, "revenue.md")).toBe("Schema");
  });

  test("indexes and embeds the description with the title, but shows only the title", async () => {
    await writeFile(join(dir, "docs", "revenue.md"), "---\ntype: Metric\ntitle: Net revenue\ndescription: |\n  Bookings less\n  refunds.\n---\n\n# Schema\n\nOrders total.\n");
    const ftsTitle = (s: QMDStore) => (s.internal.db.prepare(
      "SELECT f.title FROM documents_fts f JOIN documents d ON d.id = f.rowid WHERE d.path = 'revenue.md'",
    ).get() as { title: string }).title;
    let s = await open({ format: "okf" });
    await s.update();
    expect(ftsTitle(s)).toBe("Net revenue: Bookings less refunds.");
    expect(await titles(s, onlyMetrics)).toEqual(["Net revenue"]);
    const db = s.internal.db;
    const row = db.prepare("SELECT d.hash, c.doc FROM documents d JOIN content c ON c.hash = d.hash WHERE d.path = 'revenue.md'")
      .get() as { hash: string; doc: string };
    expect(extractIndexedTitle(db, row.hash, row.doc, "revenue.md")).toBe("Net revenue: Bookings less refunds.");

    s = await open({});
    await s.update();
    expect(ftsTitle(s)).toBe("Schema");
    s = await open({ format: "okf" });
    await s.update();
    expect(ftsTitle(s)).toBe("Net revenue: Bookings less refunds.");

    // An index built before descriptions were indexed: unchanged file, older extraction version.
    s.internal.db.exec("UPDATE documents_fts SET title = 'Net revenue'; UPDATE document_metadata SET extraction_version = 1");
    await s.update();
    expect(ftsTitle(s)).toBe("Net revenue: Bookings less refunds.");
  });

  test("marks embeddings for a refresh when the title of unchanged content changes", async () => {
    const pending = (s: QMDStore) => s.internal.getHashesNeedingEmbedding(DEFAULT_EMBED_MODEL);
    const embed = (s: QMDStore) => {
      s.internal.ensureVecTable(3);
      for (const { hash } of s.internal.db.prepare("SELECT hash FROM documents WHERE active = 1").all() as { hash: string }[]) {
        s.internal.insertEmbedding(hash, 0, 0, new Float32Array([1, 0, 0]), DEFAULT_EMBED_MODEL, "2027-01-01T00:00:00.000Z");
      }
    };
    let s = await open({});
    await s.update();
    const total = pending(s);
    embed(s);
    await s.update();
    expect(pending(s)).toBe(0);

    s = await open({ format: "okf" });
    await s.update();
    expect(pending(s)).toBe(total);
    embed(s);
    await s.update();
    expect(pending(s)).toBe(0);

    s.internal.db.exec("UPDATE document_metadata SET extraction_version = 1");
    await s.update();
    expect(pending(s)).toBe(total);
    embed(s);

    s = await open({});
    await s.update();
    expect(pending(s)).toBe(total);
    embed(s);
    s.internal.db.exec("UPDATE document_metadata SET extraction_version = 1");
    await s.update();
    expect(pending(s)).toBe(0);
  });

  test("leaves the indexed title alone without a description or the format", () => {
    const doc = (yaml: string) => `---\n${yaml}\n---\n\n# Schema\n`;
    expect(indexedTitleFor("Orders", doc("type: T\ndescription: Rows"), "orders.md", "okf")).toBe("Orders: Rows");
    expect(indexedTitleFor("Orders", doc("type: T\ndescription: '  '"), "orders.md", "okf")).toBe("Orders");
    expect(indexedTitleFor("Orders", doc("type: T"), "orders.md", "okf")).toBe("Orders");
    expect(indexedTitleFor("Schema", doc("description: Rows"), "orders.md", "okf")).toBe("Schema");
    expect(indexedTitleFor("Schema", doc("type: T\ndescription: Rows"), "orders.md", null)).toBe("Schema");
  });

  test("keeps the format across a rename", async () => {
    const s = await open({ format: "okf" });
    await s.update();
    await s.renameCollection("docs", "kb");
    expect((await s.update()).unchanged).toBe(2);
    expect(await titles(s, onlyMetrics)).toEqual(["Net revenue"]);
  });

  test("applies to processor output and re-runs when the format changes", async () => {
    const processors = { docs: { fingerprint: "v1", process: (input: { bytes: Uint8Array }) => Promise.resolve([{ key: "out.md", markdown: new TextDecoder().decode(input.bytes) }]) } };
    let s = await open({});
    await s.update({ processors });
    expect(await titles(s, onlyMetrics)).toEqual([]);
    s = await open({ format: "okf" });
    await s.update({ processors });
    expect(await titles(s, onlyMetrics)).toEqual(["Net revenue"]);
  });

  test("rejects an unknown format", async () => {
    await expect(open({ format: "okff" as "okf" })).rejects.toThrow(/unknown format "okff"/);
  });
});
