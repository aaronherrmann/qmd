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
  entries.push(["verified.tier", trustTier(events, generated)]);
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
 * Title QMD indexes and embeds for an OKF concept: its title followed by its
 * `description`, so a summary written for retrieval gets the title's keyword
 * weight and reaches every embedded chunk. The displayed title is unchanged.
 */
export function okfIndexTitle(frontmatter: Record<string, unknown>, path: string, title: string): string {
  if (!isOkfConcept(frontmatter, path)) return title;
  const description = frontmatter["description"];
  if (typeof description !== "string" || !description.trim()) return title;
  return `${title}: ${description.replace(/\s+/g, " ").trim()}`;
}

/**
 * Title of an OKF file, or null to use QMD's ordinary title rules (first
 * heading, then file name). Only a frontmatter `title` overrides them: many
 * notes carry a `type` without a `title`, and their first heading names them
 * better than a file name such as an export ID.
 */
export function okfTitle(frontmatter: Record<string, unknown>, path: string): string | null {
  if (!isOkfConcept(frontmatter, path) && filenameOf(path) !== "index.md") return null;
  const title = frontmatter["title"];
  return typeof title === "string" && title.trim() ? title.replace(/\s+/g, " ").trim() : null;
}

// =============================================================================
// Trust
// =============================================================================

/** How far a concept's current text has been confirmed (§5.3), lowest first. */
export type OkfTrustTier = "unverified" | "machine-confirmed" | "human-reviewed";

/** RFC 3339 instant, or a date meaning the start of that day in UTC (§5). NaN otherwise. */
function parseOkfTime(value: unknown): number {
  if (typeof value !== "string") return NaN;
  return /^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2}))?$/.test(value) ? Date.parse(value) : NaN;
}

/** Only events at or after the last content change count: nobody confirmed the text written since. */
function trustTier(events: Record<string, unknown>[], generated: unknown): OkfTrustTier {
  const generatedAt = isMapping(generated) ? parseOkfTime(generated["at"]) : -Infinity;
  const current = events.filter(event => parseOkfTime(event["at"]) >= generatedAt);
  if (current.some(event => String(event["by"]).startsWith("human:"))) return "human-reviewed";
  return current.length > 0 ? "machine-confirmed" : "unverified";
}

/**
 * Relevance multipliers. Demotions are large enough to lose to a comparable
 * current document but not to an unrelated one, and boosts only settle
 * near-ties. Tuned on test/fixtures/okf-ranking.json.
 */
const TRUST_FACTORS = {
  deprecated: 0.75,
  draft: 0.9,
  stale: 0.9,
  listing: 0.5,
  "human-reviewed": 1.05,
  "machine-confirmed": 1.02,
} as const;

/** Words that ask for retired knowledge, where demoting it would hide the answer. */
const RETIRED_QUERY = /\b(deprecated|legacy|obsolete|outdated|retired|superseded)\b/i;

/** Multiplier for the relevance of a document indexed as OKF, from its indexed metadata. */
export function okfRankingFactor(metadata: Readonly<Record<string, unknown>>, path: string, query: string, now: number): number {
  // Listings and logs mention every concept near them without being the answer.
  if (RESERVED_FILENAMES.has(filenameOf(path))) return TRUST_FACTORS.listing;

  let factor = 1;
  const status = metadata["status"];
  if (status === "draft" || (status === "deprecated" && !RETIRED_QUERY.test(query))) factor *= TRUST_FACTORS[status];
  // A date that cannot be read must not count as fresh (§5.5).
  const staleAfter = metadata["stale_after"];
  if (staleAfter !== undefined && staleAfter !== "" && !(now < parseOkfTime(staleAfter))) factor *= TRUST_FACTORS.stale;
  const tier = metadata["verified.tier"];
  if (tier === "human-reviewed" || tier === "machine-confirmed") factor *= TRUST_FACTORS[tier];
  return factor;
}
