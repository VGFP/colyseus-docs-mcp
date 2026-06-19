#!/usr/bin/env node
/**
 * Smoke-test colyseus_docs_mcp over stdio.
 *
 * Spawns `dist/index.js`, performs the MCP handshake, then exercises
 * `tools/list`, `tools/call` for each tool, and `resources/templates/list`.
 * Exits non-zero on any unexpected response.
 *
 * Run from the package root:
 *     node scripts/smoke-test.mjs
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, "..", "dist", "index.js");

const child = spawn("node", [SERVER_PATH], {
  stdio: ["pipe", "pipe", "inherit"],
});

let buf = "";
const pending = new Map();

function send(method, params = {}) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const msg = { jsonrpc: "2.0", id, method, params };
    child.stdin.write(JSON.stringify(msg) + "\n");
  });
}

function notify(method, params = {}) {
  const msg = { jsonrpc: "2.0", method, params };
  child.stdin.write(JSON.stringify(msg) + "\n");
}

child.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      console.error("Bad JSON from server:", line);
      continue;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`RPC error: ${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    }
  }
});

child.on("exit", (code, signal) => {
  if (pending.size > 0) {
    console.error(`Server exited with ${pending.size} pending requests (code=${code}, signal=${signal})`);
    process.exit(1);
  }
});

let failures = 0;
function check(name, cond, details) {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    console.log(`  ✗ ${name}`);
    if (details !== undefined) console.log("     ", details);
    failures++;
  }
}

try {
  // 1. Handshake
  console.log("→ initialize");
  const init = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke-test", version: "0.0.0" },
  });
  check("serverInfo.name == colyseus-docs-mcp", init.serverInfo.name === "colyseus-docs-mcp", init.serverInfo);
  check("tools capability declared", !!init.capabilities.tools);
  check("resources capability declared", !!init.capabilities.resources);
  notify("notifications/initialized", {});

  // 2. tools/list
  console.log("→ tools/list");
  const toolsList = await send("tools/list", {});
  const toolNames = toolsList.tools.map((t) => t.name).sort();
  check("exposes list_docs", toolNames.includes("list_docs"), toolNames);
  check("exposes read_doc", toolNames.includes("read_doc"));
  check("exposes search_docs", toolNames.includes("search_docs"));

  // 3. list_docs
  console.log("→ tools/call list_docs");
  const listRes = await send("tools/call", { name: "list_docs", arguments: {} });
  const listPayload = JSON.parse(listRes.content[0].text);
  check("list_docs returns >= 100 pages", listPayload.total >= 100, `total=${listPayload.total}`);
  check("list_docs pages have slug/title/category",
    listPayload.pages.every((p) => typeof p.slug === "string" && typeof p.title === "string" && typeof p.category === "string"));
  console.log(`   (${listPayload.total} pages, sample: ${listPayload.pages.slice(0, 4).map((p) => p.slug).join(", ")})`);

  // 4. read_doc — landing page
  console.log("→ tools/call read_doc {slug:''}");
  const indexRes = await send("tools/call", { name: "read_doc", arguments: { slug: "" } });
  check("read_doc('') returns non-empty text", indexRes.content[0].text.length > 500, `len=${indexRes.content[0].text.length}`);
  check("landing page mentions Colyseus", /Colyseus/i.test(indexRes.content[0].text));

  // 5. read_doc — nested page
  console.log("→ tools/call read_doc {slug:'state'}");
  const stateRes = await send("tools/call", { name: "read_doc", arguments: { slug: "state" } });
  check("state page mentions Schema", /Schema/i.test(stateRes.content[0].text));
  check("state page preserves a fenced code block", /```[\s\S]+?```/.test(stateRes.content[0].text));
  check("state page has no leftover <Tabs> tag", !/<Tabs\b/.test(stateRes.content[0].text));
  check("state page has no leftover <Callout> tag", !/<Callout\b/.test(stateRes.content[0].text));
  check("state page has no leftover import statement", !/^import\s/m.test(stateRes.content[0].text));

  // 6. read_doc — deeply nested
  console.log("→ tools/call read_doc {slug:'sdk/state-sync-callbacks'}");
  const cbRes = await send("tools/call", { name: "read_doc", arguments: { slug: "sdk/state-sync-callbacks" } });
  check("sdk/state-sync-callbacks returns non-empty text", cbRes.content[0].text.length > 200);

  // 7. read_doc — unknown slug is reported gracefully
  console.log("→ tools/call read_doc {slug:'does-not-exist'}");
  const miss = await send("tools/call", { name: "read_doc", arguments: { slug: "does-not-exist" } });
  check("missing slug returns isError=true", miss.isError === true);

  // 8. search_docs
  console.log("→ tools/call search_docs {query:'reconnection'}");
  const searchRes = await send("tools/call", { name: "search_docs", arguments: { query: "reconnection" } });
  const searchPayload = JSON.parse(searchRes.content[0].text);
  check("search returns hits", searchPayload.total_hits >= 1, searchPayload);
  const topHit = searchPayload.hits[0];
  check("top hit slug is room/reconnection", topHit.slug === "room/reconnection", topHit);
  check("top hit has a snippet", typeof topHit.snippet === "string" && topHit.snippet.length > 0);

  // 9. resources/templates/list
  console.log("→ resources/templates/list");
  const tplList = await send("resources/templates/list", {});
  check("has docs template", tplList.resourceTemplates.some((t) => /colyseus:\/\/docs\//.test(t.uriTemplate)));

  // 10. resources/read via the template
  console.log("→ resources/read colyseus://docs/room");
  const resRead = await send("resources/read", { uri: "colyseus://docs/room" });
  check("resource read returns text", resRead.contents[0].text.length > 500, `len=${resRead.contents[0].text.length}`);

  // 11. prompts/list
  console.log("→ prompts/list");
  const promptList = await send("prompts/list", {});
  check("has colyseus_overview prompt", promptList.prompts.some((p) => p.name === "colyseus_overview"));

  console.log("");
  if (failures === 0) {
    console.log(`All checks passed.`);
  } else {
    console.log(`${failures} check(s) failed.`);
  }
  child.kill();
  // Give stdio a moment to flush, then exit
  setTimeout(() => process.exit(failures === 0 ? 0 : 1), 50);
} catch (err) {
  console.error("Smoke test failed:", err);
  child.kill();
  process.exit(1);
}
