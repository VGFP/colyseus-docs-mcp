/**
 * Tiny full-text search over the loaded Colyseus docs.
 *
 * Strategy: case-insensitive scoring with bonuses for title / H1 / H2 hits
 * and snippet extraction around the first match. We don't need a fancy
 * tokenizer for ~100 docs of a few KB each — a tight loop is both faster
 * than loading an external dependency and trivially auditable.
 */

import type { LoadedDoc } from "./docs.js";

export interface SearchHit {
  /** Slug of the matching document. */
  slug: string;
  /** Title of the matching document. */
  title: string;
  /** Category (top-level path segment). */
  category: string;
  /** 0–100 score — higher means more relevant. */
  score: number;
  /** ~250-character snippet around the first match, with the query term wrapped in **bold**. */
  snippet: string;
}

/** Strip Markdown syntax we don't want to surface in snippets. */
function flatten(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ") // drop code blocks wholesale
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_>#-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSnippet(markdown: string, needle: string, radius = 120): string {
  const lower = markdown.toLowerCase();
  const idx = lower.indexOf(needle.toLowerCase());
  if (idx === -1) return markdown.slice(0, 250).replace(/\s+/g, " ").trim();
  const start = Math.max(0, idx - radius);
  const end = Math.min(markdown.length, idx + needle.length + radius);
  let snippet = markdown.slice(start, end).replace(/\s+/g, " ").trim();
  if (start > 0) snippet = "…" + snippet;
  if (end < markdown.length) snippet = snippet + "…";
  // Highlight matches (case-insensitive)
  const re = new RegExp(`(${escapeRegex(needle)})`, "ig");
  snippet = snippet.replace(re, "**$1**");
  return snippet;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function searchDocs(docs: LoadedDoc[], query: string, limit = 15): SearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const needle = q.toLowerCase();
  const tokens = needle.split(/\s+/).filter(Boolean);

  const hits: SearchHit[] = [];

  for (const doc of docs) {
    const lowerTitle = doc.title.toLowerCase();
    const flat = flatten(doc.markdown);
    const lowerBody = flat.toLowerCase();

    let score = 0;

    // Title matches are weighted heavily
    if (lowerTitle === needle) score += 100;
    else if (lowerTitle.includes(needle)) score += 50;
    else if (tokens.every((t) => lowerTitle.includes(t))) score += 25;

    // Heading matches get a medium bonus
    const headingMatches = doc.markdown.match(/^#{1,6}\s+.*$/gm) || [];
    for (const h of headingMatches) {
      const lh = h.toLowerCase();
      if (lh.includes(needle)) score += 10;
      else if (tokens.every((t) => lh.includes(t))) score += 5;
    }

    // Body matches
    if (lowerBody.includes(needle)) score += 8;
    else if (tokens.every((t) => lowerBody.includes(t))) score += 4;
    else if (tokens.some((t) => lowerBody.includes(t))) score += 1;
    else continue; // no match at all — skip

    const snippet = extractSnippet(doc.markdown, q);

    hits.push({
      slug: doc.slug,
      title: doc.title,
      category: doc.category,
      score,
      snippet,
    });
  }

  hits.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
  return hits.slice(0, limit);
}
