/**
 * okf.test.ts - Collections that declare `format: okf`. Lexical search only,
 * so no models are needed.
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type MetadataFilter, type QMDStore } from "../src/index.js";
import { extractDocumentMetadata, METADATA_LIMITS } from "../src/metadata.js";
import { extractDocumentTitle, extractIndexedTitle } from "../src/store.js";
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
      "generated.by": "agent/1", "generated.at": "2026-06-01T00:00:00Z",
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
    expect(extraction.metadata).toEqual({ type: "Metric", status: "stable" });
  });

  test("qmd.metadata wins, and its errors still count", () => {
    expect(okf("type: Metric\nstatus: draft\nqmd: { metadata: { status: mine } }").metadata)
      .toEqual({ type: "Metric", status: "mine" });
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

  test("prefers the frontmatter title, then the file name", () => {
    expect(extractDocumentTitle(doc("type: T\ntitle: Orders"), "tables/orders.md", "okf")).toBe("Orders");
    expect(extractDocumentTitle(doc("type: T"), "tables/orders.md", "okf")).toBe("orders");
    expect(extractDocumentTitle(doc("okf_version: '0.3'\ntitle: Acme"), "index.md", "okf")).toBe("Acme");
  });

  test("keeps the ordinary rules everywhere else", () => {
    expect(extractDocumentTitle(doc("title: Readme"), "README.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle(doc("type: [broken"), "orders.md", "okf")).toBe("Schema");
    expect(extractDocumentTitle(doc("type: T\ntitle: Orders"), "orders.md")).toBe("Schema");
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

  test("embeds the indexed title", async () => {
    const s = await open({ format: "okf" });
    await s.update();
    const db = s.internal.db;
    const row = db.prepare("SELECT d.hash, c.doc FROM documents d JOIN content c ON c.hash = d.hash WHERE d.path = 'revenue.md'")
      .get() as { hash: string; doc: string };
    expect(extractIndexedTitle(db, row.hash, row.doc, "revenue.md")).toBe("Net revenue");
    expect(extractIndexedTitle(db, "other", row.doc, "revenue.md")).toBe("Schema");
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
