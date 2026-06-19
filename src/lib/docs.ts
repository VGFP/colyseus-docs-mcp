/**
 * Documentation loader and MDX-to-Markdown preprocessor.
 *
 * The Colyseus docs are Nextra MDX files containing JSX components
 * (`<Tabs>`, `<Callout>`, `<Cards>`, icon tags, imports, frontmatter, …).
 * AI agents read plain Markdown much better than raw MDX, so we strip the
 * non-essential JSX scaffolding while preserving every code block and every
 * line of prose. The output is not byte-identical to a rendered Nextra page,
 * but it is *semantically complete* — every example, signature, and paragraph
 * of the original doc is still present.
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface DocEntry {
  /** Slug-style identifier used by tools/resources, e.g. "room/messages" or "state". */
  slug: string;
  /** Human-readable title (frontmatter > _meta > H1 > slug). */
  title: string;
  /** Optional one-line description from frontmatter. */
  description?: string;
  /** Top-level category, e.g. "room", "state", "getting-started", "index". */
  category: string;
  /** Absolute filesystem path of the underlying .mdx file. */
  filePath: string;
  /** Byte size of the raw file on disk. */
  size: number;
}

export interface LoadedDoc extends DocEntry {
  /** Pre-processed Markdown body (frontmatter and JSX stripped). */
  markdown: string;
}

const DOCS_DIR_ENV = process.env.COLYSEUS_DOCS_PATH;
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DOCS_DIR = join(PACKAGE_ROOT, "..", "..", "docs");

let cachedDocs: LoadedDoc[] | null = null;

/**
 * Resolve the docs directory. Precedence:
 *   1. COLYSEUS_DOCS_PATH env var (absolute path)
 *   2. <package_root>/docs (the docs shipped with this package)
 */
export function resolveDocsDir(): string {
  if (DOCS_DIR_ENV && existsSync(DOCS_DIR_ENV)) {
    return DOCS_DIR_ENV;
  }
  return DEFAULT_DOCS_DIR;
}

/** Walk a directory recursively and return every `.mdx` file. */
function walkMdx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkMdx(full, out);
    } else if (st.isFile() && entry.endsWith(".mdx")) {
      out.push(full);
    }
  }
  return out;
}

/** Parse a YAML-like frontmatter block. We only need `title` and `description`. */
function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  if (!raw.startsWith("---")) return { frontmatter: {}, body: raw };
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { frontmatter: {}, body: raw };
  const yaml = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).replace(/^\n/, "");
  const frontmatter: Record<string, string> = {};
  for (const line of yaml.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const value = m[2].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    frontmatter[m[1]] = value;
  }
  return { frontmatter, body };
}

/** Convert a docs root + absolute file path to a slug like "room/messages". */
function filePathToSlug(docsRoot: string, filePath: string): string {
  const rel = relative(docsRoot, filePath).replace(/\\/g, "/");
  const noExt = rel.replace(/\.mdx$/, "");
  if (noExt === "index") return "";
  if (noExt.endsWith("/index")) return noExt.slice(0, -"/index".length);
  return noExt;
}

/** Convert a slug to a category (top-level segment). */
function slugToCategory(slug: string): string {
  if (!slug) return "index";
  return slug.split("/")[0];
}

/** Turn a slug like "room/messages" into "Room / Messages". */
function humanizeSlug(slug: string): string {
  if (!slug) return "Introduction";
  return slug
    .split("/")
    .map((part) =>
      part
        .split(/[-_.]+/)
        .filter(Boolean)
        .map((w) => (/^[0-9]/.test(w) ? w : w[0].toUpperCase() + w.slice(1)))
        .join(" "),
    )
    .join(" / ");
}

/** Best-effort: read `<slug>/_meta.{ts,tsx,jsx}` and return title for a child slug. */
function readMetaTitle(docsRoot: string, slug: string): string | undefined {
  const lastSlash = slug.lastIndexOf("/");
  const dir = lastSlash >= 0 ? join(docsRoot, slug.slice(0, lastSlash)) : docsRoot;
  const childKey = lastSlash >= 0 ? slug.slice(lastSlash + 1) : slug;
  for (const ext of ["ts", "tsx", "jsx", "js"]) {
    const metaPath = join(dir, `_meta.${ext}`);
    if (!existsSync(metaPath)) continue;
    try {
      const raw = readFileSync(metaPath, "utf8");
      // Match either `"childKey": "Title"` or `"childKey": { title: <span>...Title...</span> }`
      const re = new RegExp(`["']${escapeRegex(childKey)}["']\\s*:\\s*(?:["']([^"']+)["']|\\{[^}]*title\\s*:\\s*<[^>]*>([^<]+)<)`); 
      const m = raw.match(re);
      if (m) return (m[1] || m[2] || "").trim();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Convert MDX source to plain Markdown. We strip:
 *   - YAML frontmatter
 *   - `import ...;` lines
 *   - JSX block components (`<Tabs>`, `<Callout>`, `<Cards>`, …) but keep their inner content
 *   - JSX fragment markers (`<>` / `</>`)
 *   - Inline JSX icon components like `<SyncIcon />`
 *   - JSX comments `{/* … *\/}` (single *or* multi-line)
 *   - Nextra filename attributes after a code fence (` ```ts filename="..." `)
 *
 * Code fence contents are always preserved verbatim.
 */
export function mdxToMarkdown(raw: string): string {
  // Drop frontmatter
  const { body } = parseFrontmatter(raw);
  const lines = body.split(/\r?\n/);

  // Components whose opening / closing / self-closing tag should disappear.
  // Inner content is preserved.
  const DROPPED_TAGS = [
    "Tabs",
    "Tabs.Tab",
    "Cards",
    "Cards.Card",
    "Callout",
    "Steps",
    "Step",
    "Image",
    "BrowserOnly",
    "_js_ts_header",
    "Link",
    "Card",
  ];
  const droppedTagAlt = DROPPED_TAGS.map(escapeRegex).join("|");

  // Patterns for "this line *is* a dropped JSX tag (open/close/self-close)"
  const openLineRe = new RegExp(`^\\s*<(${droppedTagAlt})\\b`);
  const closeTagRe = new RegExp(`^\\s*<\\/(${droppedTagAlt})>\\s*$`);
  const selfCloseLineRe = new RegExp(`^\\s*<(${droppedTagAlt})\\b[^>]*\\/?>\\s*$`);

  // Inline icon self-closing tags (any PascalCase component)
  const iconInlineRe = /<[A-Z][A-Za-z0-9_.]*\b[^>]*\/>/g;
  // Inline self-closing of any dropped tag (e.g. `<Cards.Card icon={...} title="X" href="Y" />`)
  const inlineDroppedRe = new RegExp(`<(${droppedTagAlt})\\b[^>]*\\/?>`, "g");

  type State =
    | { kind: "text" }
    | { kind: "code"; fence: string }
    | { kind: "jsxTag" } // multi-line JSX opening we're skipping
    | { kind: "jsxComment" }; // multi-line {/* … */} we're skipping

  let state: State = { kind: "text" };
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // ── Code fence state machine ────────────────────────────────────────────
    if (state.kind === "code") {
      out.push(line);
      const fenceChar = state.fence[0];
      const minLen = state.fence.length;
      const closer = new RegExp(`^\\s*${fenceChar}{${minLen},}`);
      if (closer.test(line)) state = { kind: "text" };
      continue;
    }
    const fenceMatch = line.match(/^(\s*)(```+|~~~+)/);
    if (fenceMatch) {
      state = { kind: "code", fence: fenceMatch[2] };
      // Strip JSX attribute suffix like ` filename="MyRoom.ts"` or ` {2,5}`
      const cleaned = line.replace(/^(\s*(```+|~~~+)[^\s`{]+)\s+.*$/, "$1");
      out.push(cleaned);
      continue;
    }

    // ── JSX comment continuation ────────────────────────────────────────────
    if (state.kind === "jsxComment") {
      const end = line.indexOf("*/}");
      if (end === -1) continue; // whole line is part of the comment
      state = { kind: "text" };
      // After the comment ends, the rest of the line may have content
      const after = line.slice(end + 3);
      lines[i] = after;
      // fall through and reprocess this line
      i--;
      continue;
    }

    // ── JSX tag continuation (skipping attributes) ─────────────────────────
    if (state.kind === "jsxTag") {
      // Look for the closing `>` or `/>` of the opening tag.
      const m = line.match(/(^|.*?)\/?>\s*$/);
      if (m) {
        state = { kind: "text" };
        // Anything after the closing `>` on this line becomes a new line.
        const after = line.slice(line.indexOf(">") + 1);
        if (after.trim() !== "") {
          lines[i] = after;
          i--;
        }
      }
      continue;
    }

    // ── Normal text line ────────────────────────────────────────────────────
    let l = line;

    // Drop import statements
    if (/^\s*import\s+/.test(l)) continue;

    // Drop JSX comments that complete on this line
    l = l.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

    // Detect JSX comment that starts but doesn't end on this line
    const commentStart = l.search(/\{\/\*/);
    if (commentStart >= 0 && !/\*\/\}/.test(l.slice(commentStart))) {
      const before = l.slice(0, commentStart).trimEnd();
      if (before !== "") out.push(before);
      state = { kind: "jsxComment" };
      continue;
    }

    // Drop JSX fragment markers
    l = l.replace(/<\/?>/g, "");

    // Drop closing tag of any dropped component
    if (closeTagRe.test(l)) continue;

    // Drop self-closing tag that occupies the whole line
    if (selfCloseLineRe.test(l)) continue;

    // Detect a multi-line opening tag of a dropped component.
    // The tag starts with `<Tag` and continues onto following lines until we hit `>` or `/>`.
    if (openLineRe.test(l) && !/>[ \t]*$/.test(l) && !/\/>[ \t]*$/.test(l)) {
      state = { kind: "jsxTag" };
      continue;
    }

    // Detect a same-line opening tag of a dropped component that occupies the
    // whole line (e.g. `<Tabs items={["A", "B"]}>` on one line)
    if (openLineRe.test(l) && />[ \t]*$/.test(l)) {
      // The whole line is the opening tag — drop it.
      continue;
    }

    // Drop standalone JSX expression blocks like `{ 'foo' }` or `{/* small */}`
    // (single-line only — multi-line is handled above)
    l = l.replace(/^\s*\{[^{}]*\}\s*$/g, "");

    // Inline cleanup: drop icon self-closing and dropped-tag self-closing
    l = l.replace(inlineDroppedRe, "");
    l = l.replace(iconInlineRe, "");

    // Collapse runs of spaces introduced by removing inline icons
    l = l.replace(/  +/g, " ").replace(/\s+$/, "");

    // Collapse consecutive blank lines
    if (l.trim() === "" && out.length > 0 && out[out.length - 1].trim() === "") {
      continue;
    }

    out.push(l);
  }

  // Trim trailing whitespace and excessive blank lines at the end
  let result = out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  return result;
}

/** First non-empty `# Heading` in the document, ignoring frontmatter. */
function extractH1(markdown: string): string | undefined {
  const m = markdown.match(/^\s*#\s+(.+?)\s*$/m);
  return m ? m[1].trim() : undefined;
}

/** Discover every MDX file under `docsRoot` and return their entries (un-loaded). */
export function listDocEntries(docsRoot: string = resolveDocsDir()): DocEntry[] {
  if (!existsSync(docsRoot)) return [];
  const files = walkMdx(docsRoot);
  const entries: DocEntry[] = [];
  for (const filePath of files) {
    const slug = filePathToSlug(docsRoot, filePath);
    let raw = "";
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    const { frontmatter } = parseFrontmatter(raw);
    let title: string | undefined =
      frontmatter.title || readMetaTitle(docsRoot, slug) || extractH1(raw) || undefined;
    if (!title) title = humanizeSlug(slug);
    const description = frontmatter.description;
    const size = raw.length;
    entries.push({
      slug,
      title,
      description,
      category: slugToCategory(slug),
      filePath,
      size,
    });
  }
  entries.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return entries;
}

/** Eagerly load every doc into memory (preprocessed Markdown). Cached. */
export function loadAllDocs(docsRoot: string = resolveDocsDir()): LoadedDoc[] {
  if (cachedDocs) return cachedDocs;
  const entries = listDocEntries(docsRoot);
  const out: LoadedDoc[] = [];
  for (const entry of entries) {
    const raw = readFileSync(entry.filePath, "utf8");
    out.push({ ...entry, markdown: mdxToMarkdown(raw) });
  }
  cachedDocs = out;
  return out;
}

/** Allow callers (e.g. a file watcher) to invalidate the cache. */
export function invalidateDocCache(): void {
  cachedDocs = null;
}

/** Lookup by slug. The empty slug ("") corresponds to the index page. */
export function getDocBySlug(slug: string, docsRoot: string = resolveDocsDir()): LoadedDoc | undefined {
  const all = loadAllDocs(docsRoot);
  // Normalize: leading/trailing slashes stripped, "index" → ""
  const normalized = slug.replace(/^\/+|\/+$/g, "");
  const target = normalized === "index" ? "" : normalized;
  return all.find((d) => d.slug === target);
}

/** Find docs whose slug contains any of the given path-style aliases. */
export function findDocByPath(candidates: string[], docsRoot: string = resolveDocsDir()): LoadedDoc | undefined {
  const all = loadAllDocs(docsRoot);
  for (const candidate of candidates) {
    const normalized = candidate.replace(/^\/+|\/+$/g, "");
    if (!normalized) continue;
    // Direct slug match
    const direct = all.find((d) => d.slug === normalized);
    if (direct) return direct;
    // Last segment match (e.g. "/state/schema" → "state/schema")
    const last = normalized.split("/").slice(-2).join("/");
    const byLast = all.find((d) => d.slug === last || d.slug.endsWith("/" + last));
    if (byLast) return byLast;
    // Title case-insensitive match
    const lower = normalized.toLowerCase();
    const byTitle = all.find((d) => d.title.toLowerCase() === lower);
    if (byTitle) return byTitle;
  }
  return undefined;
}

export const __testing = {
  parseFrontmatter,
  filePathToSlug,
  humanizeSlug,
  mdxToMarkdown,
};
