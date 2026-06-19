#!/usr/bin/env node
// Sanity-check the MDX preprocessor on every doc. We're code-fence aware so
// that "import" statements or "<Tabs>" mentions inside an example block
// don't count as leftover scaffolding.
import { loadAllDocs } from "../dist/lib/docs.js";

let problems = 0;
const docs = loadAllDocs();

function scanNonCode(md, re) {
  // Walk line by line, skipping fenced code blocks; return the first
  // match (with surrounding context) or null.
  const lines = md.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const closer = new RegExp(`^\\s*${fence[0]}{${fence.length},}`);
      if (closer.test(line)) fence = null;
      continue;
    }
    const m = line.match(/^(\s*)(```+|~~~+)/);
    if (m) {
      fence = m[2];
      continue;
    }
    const hit = re.exec(line);
    if (hit) return { line, lineNo: i + 1, hit: hit[0] };
  }
  return null;
}

for (const d of docs) {
  const md = d.markdown;
  const issues = [];
  const tagRe = /(<Tabs\b|<\/Tabs|<Callout\b|<\/Callout|<Cards\b|<\/Cards|<Cards\.Card\b|<Steps\b|<\/Steps)\b/;
  if (scanNonCode(md, tagRe)) issues.push("leftover JSX container tag");
  if (scanNonCode(md, /^import\s/m)) issues.push("leftover import");
  if (scanNonCode(md, /\{\/\*/)) issues.push("leftover JSX comment");
  if (scanNonCode(md, /^```[a-zA-Z]+\s+filename=/)) issues.push("leftover filename attribute");
  if (!/```[\s\S]+?```/.test(md) && md.length < 20) {
    issues.push(`suspiciously short (${md.length} chars) and no code block`);
  }
  if (issues.length > 0) {
    console.log(`✗ ${JSON.stringify(d.slug) || "(index)"}  →  ${issues.join(", ")}`);
    problems++;
  }
}
console.log(`\n${docs.length} docs scanned, ${problems} with potential issues.`);
process.exit(problems === 0 ? 0 : 1);
