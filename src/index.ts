#!/usr/bin/env node
/**
 * colyseus_docs_mcp — an MCP server that exposes the Colyseus documentation to
 * AI agents such as opencode, Claude Code, Cursor, etc.
 *
 * It speaks the Model Context Protocol over stdio and exposes:
 *
 *   Tools
 *   -----
 *   - list_docs()            → compact catalogue of every doc page
 *   - read_doc({slug})       → pre-processed Markdown body of one page
 *   - search_docs({query})   → ranked full-text search with snippets
 *
 *   Resources
 *   ---------
 *   - colyseus://docs/{slug} for every page (read with `resources/read`)
 *
 *   Prompts
 *   -------
 *   - colyseus_overview      → ready-made system prompt with the doc index
 *
 * Configuration:
 *   - COLYSEUS_DOCS_PATH     absolute path to a custom docs directory
 *                           (defaults to the `docs/` shipped with this package)
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  loadAllDocs,
  getDocBySlug,
  findDocByPath,
  resolveDocsDir,
  type LoadedDoc,
} from "./lib/docs.js";
import { searchDocs, type SearchHit } from "./lib/search.js";

const SERVER_NAME = "colyseus-docs-mcp";
const SERVER_VERSION = "0.17.10-mcp.1";

const docsDir = resolveDocsDir();
let docs: LoadedDoc[];
try {
  docs = loadAllDocs(docsDir);
} catch (err) {
  process.stderr.write(
    `[${SERVER_NAME}] Failed to load docs from ${docsDir}: ${(err as Error).message}\n`,
  );
  docs = [];
}

process.stderr.write(
  `[${SERVER_NAME}] Loaded ${docs.length} doc pages from ${docsDir}\n`,
);

const server = new McpServer(
  { name: SERVER_NAME, version: SERVER_VERSION },
  {
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false, subscribe: false },
      prompts: { listChanged: false },
    },
  },
);

// ──────────────────────────────────────────────────────────────────────────────
// Tools
// ──────────────────────────────────────────────────────────────────────────────

server.registerTool(
  "list_docs",
  {
    title: "List Colyseus documentation pages",
    description:
      "List every Colyseus documentation page available to this MCP server. " +
      "Returns each page's slug (use as the `slug` argument to `read_doc`), title, " +
      "category, and a one-line description when present. Use this first to discover " +
      "what topics are covered before reading individual pages.",
    inputSchema: {},
  },
  () => {
    const items = docs.map((d) => ({
      slug: d.slug,
      title: d.title,
      category: d.category,
      description: d.description ?? null,
    }));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              total: items.length,
              docs_root: docsDir,
              pages: items,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.registerTool(
  "read_doc",
  {
    title: "Read a Colyseus documentation page",
    description:
      "Read a single Colyseus documentation page by its slug (e.g. 'room', " +
      "'room/messages', 'state', 'getting-started/typescript'). Use `list_docs` " +
      "first to discover available slugs. Returns pre-processed Markdown — JSX " +
      "scaffolding from the original MDX has been stripped, but every code block " +
      "and every prose paragraph is preserved verbatim.",
    inputSchema: {
      slug: z
        .string()
        .describe(
          "Document slug (path-style identifier). Empty string or 'index' returns the " +
            "landing page. Slugs may also be tried as paths like '/state/schema'.",
        ),
    },
  },
  ({ slug }) => {
    // Try direct slug lookup, then a few path-style fallbacks.
    const doc =
      getDocBySlug(slug) ??
      findDocByPath(
        [slug, slug.replace(/^\/+|\/+$/g, ""), slug.replace(/\s+/g, "-")],
      );
    if (!doc) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              `Document not found: ${JSON.stringify(slug)}.\n` +
              `Use the 'list_docs' tool to see available slugs, or 'search_docs' to ` +
              `find pages by keyword.`,
          },
        ],
      };
    }
    const header = [
      `# ${doc.title}`,
      doc.description ? `> ${doc.description}` : null,
      `*slug: \`${doc.slug || "(index)"}\`  •  category: \`${doc.category}\`*`,
      "",
      "---",
      "",
    ]
      .filter((l) => l !== null)
      .join("\n");
    return {
      content: [
        {
          type: "text",
          text: header + doc.markdown,
        },
      ],
    };
  },
);

server.registerTool(
  "search_docs",
  {
    title: "Search Colyseus documentation",
    description:
      "Full-text search across all Colyseus documentation pages. Results are ranked " +
      "by relevance (title hits weighted highest, then headings, then body) and each " +
      "hit includes a snippet around the first match. Use this to find pages about a " +
      "specific API, concept, or recipe (e.g. 'reconnection', 'schema @type', 'rate " +
      "limit', 'matchmaker').",
    inputSchema: {
      query: z.string().min(1).describe("Free-form query. Multi-word queries match pages containing every term."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum number of hits to return (default 10)."),
    },
  },
  ({ query, limit }) => {
    const hits: SearchHit[] = searchDocs(docs, query, limit ?? 10);
    if (hits.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No documentation matched ${JSON.stringify(query)}. Try a broader or alternate term.`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              query,
              total_hits: hits.length,
              hits: hits.map((h) => ({
                slug: h.slug,
                title: h.title,
                category: h.category,
                score: h.score,
                snippet: h.snippet,
              })),
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

// ──────────────────────────────────────────────────────────────────────────────
// Resources — one per doc page, plus a dynamic template for path-style URIs
// ──────────────────────────────────────────────────────────────────────────────

server.registerResource(
  "docs",
  new ResourceTemplate("colyseus://docs/{slug}", {
    list: undefined,
    complete: {
      slug: () => docs.map((d) => d.slug || "(index)"),
    },
  }),
  {
    title: "Colyseus doc page",
    description:
      "A single Colyseus documentation page. `slug` is the same identifier used " +
      "by the `read_doc` tool. Use `colyseus://docs/` (or `colyseus://docs/index`) " +
      "for the landing page.",
    mimeType: "text/markdown",
  },
  (uri, variables) => {
    const raw = variables.slug;
    const slugStr = Array.isArray(raw) ? raw[0] ?? "" : (raw ?? "");
    const doc = getDocBySlug(slugStr) ?? findDocByPath([slugStr]);
    if (!doc) {
      throw new Error(`Document not found for URI ${uri.toString()}`);
    }
    return {
      contents: [
        {
          uri: uri.toString(),
          mimeType: "text/markdown",
          text: doc.markdown,
        },
      ],
    };
  },
);

// ──────────────────────────────────────────────────────────────────────────────
// Prompts — pre-baked prompt a host can offer the user
// ──────────────────────────────────────────────────────────────────────────────

server.registerPrompt(
  "colyseus_overview",
  {
    title: "Colyseus documentation overview",
    description:
      "Returns a system-style message describing what Colyseus is and listing every " +
      "documentation page (slug + title). Useful to prime a chat before the user " +
      "asks their first question.",
    argsSchema: {},
  },
  () => {
    const lines = [
      "You are an expert assistant for the Colyseus multiplayer framework for Node.js.",
      "Colyseus is an open-source authoritative game-server framework with real-time",
      "state synchronization, matchmaking, and SDKs for TypeScript/JavaScript, Unity,",
      "Defold, Haxe, and more. Always ground answers in the documentation pages",
      "below; use the `read_doc` and `search_docs` tools to fetch exact details.",
      "",
      "Available documentation pages:",
      "",
    ];
    for (const d of docs) {
      const slug = d.slug || "(index)";
      const desc = d.description ? ` — ${d.description}` : "";
      lines.push(`- \`${slug}\`  →  ${d.title}${desc}`);
    }
    return {
      messages: [
        {
          role: "user",
          content: { type: "text", text: lines.join("\n") },
        },
      ],
    };
  },
);

// ──────────────────────────────────────────────────────────────────────────────
// Boot
// ──────────────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);

process.stderr.write(`[${SERVER_NAME}] MCP server ready (stdio transport)\n`);
