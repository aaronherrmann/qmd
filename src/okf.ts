/**
 * QMD OKF - Reads the Open Knowledge Format (OKF v0.3) for collections that
 * declare `format: okf`.
 *
 * OKF keeps its fields at the top level of the frontmatter, while QMD metadata
 * is opt-in under `qmd.metadata`. This module maps the first onto the second,
 * so filtering, discovery and storage need no OKF-specific code.
 *
 * Spec: https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md
 */

/** Document formats a collection can declare. */
export type CollectionFormat = "okf";

/** Validate a configured `format`. A typo must not silently disable the format. */
export function parseCollectionFormat(value: unknown, collection: string): CollectionFormat | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "okf") return value;
  throw new Error(`Collection '${collection}': unknown format ${JSON.stringify(value)} (supported: "okf")`);
}

/** Filenames OKF reserves at every level; they are never concepts (§3.1). */
const RESERVED_FILENAMES = new Set(["index.md", "log.md"]);

/** Concept keys reported first, so extension keys cannot crowd them out of the key limit. */
const SPEC_KEYS = [
  "type", "title", "description", "resource", "tags", "status", "superseded_by", "stale_after",
] as const;

/** Mappings flattened to dotted keys below rather than read as plain values. */
const STRUCTURED_KEYS = new Set(["qmd", "generated", "verified", "sources"]);

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function filenameOf(path: string): string {
  return path.split("/").pop() ?? path;
}

/** A non-reserved Markdown file with a non-empty `type` (§3.2). */
export function isOkfConcept(frontmatter: Record<string, unknown>, path: string): boolean {
  const filename = filenameOf(path);
  return filename.endsWith(".md")
    && !RESERVED_FILENAMES.has(filename)
    && typeof frontmatter["type"] === "string"
    && frontmatter["type"].trim() !== "";
}

/**
 * Flatten a concept's frontmatter into candidate metadata entries, most
 * important first. Values are not validated here: OKF permits shapes QMD
 * cannot store, and the caller drops those one at a time.
 */
export function okfMetadataEntries(frontmatter: Record<string, unknown>, path: string): [string, unknown][] {
  if (!isOkfConcept(frontmatter, path)) return [];

  const entries: [string, unknown][] = [];
  for (const key of SPEC_KEYS) {
    // An absent status means stable (§5.4); storing it makes that filterable.
    const value = key === "status" ? frontmatter[key] ?? "stable" : frontmatter[key];
    if (value !== undefined) entries.push([key, value]);
  }

  const generated = frontmatter["generated"];
  if (isMapping(generated)) {
    entries.push(["generated.by", generated["by"]], ["generated.at", generated["at"]]);
  }

  // One verifier may be written as a bare mapping, and an event missing either
  // key is ignored (§5.2).
  const verified = frontmatter["verified"];
  const events = (Array.isArray(verified) ? verified : [verified])
    .filter(isMapping)
    .filter(event => typeof event["by"] === "string" && typeof event["at"] === "string");
  entries.push(["verified.by", events.map(event => event["by"])], ["verified.at", events.map(event => event["at"])]);

  const sources = frontmatter["sources"];
  if (Array.isArray(sources)) {
    entries.push(["sources.resource", sources.filter(isMapping).map(source => source["resource"]).filter(resource => typeof resource === "string")]);
  }

  const known = new Set<string>(SPEC_KEYS);
  for (const [key, value] of Object.entries(frontmatter)) {
    if (!known.has(key) && !STRUCTURED_KEYS.has(key)) entries.push([key, value]);
  }
  return entries;
}

/**
 * Title of an OKF file, or null to use QMD's ordinary title rules. A concept
 * without a `title` is named after its file, because its first heading is
 * usually a conventional section such as "Schema" (§4.2).
 */
export function okfTitle(frontmatter: Record<string, unknown>, path: string): string | null {
  const concept = isOkfConcept(frontmatter, path);
  if (!concept && filenameOf(path) !== "index.md") return null;
  const title = frontmatter["title"];
  if (typeof title === "string" && title.trim()) return title.replace(/\s+/g, " ").trim();
  return concept ? filenameOf(path).replace(/\.md$/, "") : null;
}
