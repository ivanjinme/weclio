import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { buildLinkIndex, extractMarkdownLinks, resolveLinkTarget, type ParsedLink } from "../src/bridge/knowledge/markdown-links.js";
import { inspectFrontmatter } from "../src/bridge/knowledge/frontmatter-lint.js";
import { knowledgeCapture } from "../src/bridge/knowledge/capture.js";
import { knowledgeLinks } from "../src/bridge/knowledge/links.js";
import { knowledgeOverview } from "../src/bridge/knowledge/overview.js";
import { knowledgeHealth } from "../src/bridge/knowledge/health.js";
import { knowledgeFixture, writeNote } from "./fixture-helpers.js";

const day = "2026-06-07", daily = `Inbox/${day}-captures.md`;
function vault(t: TestContext) {
  const { knowledgeRoot, options: base } = knowledgeFixture(t, "vault");
  const options = { ...base, rgBinary: null, now: new Date(2026, 5, 7, 8, 9, 10) };
  const path = (rel: string) => resolve(knowledgeRoot, rel);
  const put = (rel: string, body = "note") => writeNote(knowledgeRoot, rel, body);
  return { options, path, put, read: (rel: string) => fs.readFileSync(path(rel), "utf8") };
}
function ok<T extends { kind: string }>(result: T) {
  assert.equal(result.kind, "ok"); return result as Extract<T, { kind: "ok" }>;
}
function fails(result: { kind: string; error?: string }, error: string) {
  assert.equal(result.kind, "error"); assert.equal(result.error, error);
}

test("link indexes preserve case, extensions and all basename candidates", () => {
  const paths = ["b/Note.md", "Note.md", "note.MD", "b/Note.pdf"], index = buildLinkIndex(paths);
  assert.deepEqual([...index.exact], paths);
  assert.deepEqual(index.lower.get("note.md"), paths.slice(1, 3));
  assert.deepEqual(index.byBasenameExact.get("Note"), paths.slice(0, 2));
  assert.deepEqual(index.byBasenameLower.get("note"), paths.slice(0, 3));
  assert.deepEqual(index.byBasenameLower.get("note.pdf"), ["b/Note.pdf"]);
});

for (const [name, files, target, expected] of [
  ["same folder", ["X.md", "a/X.md", "here/X.md"], "X", "here/X.md"],
  ["root", ["b/X.md", "X.md"], "X", "X.md"],
  ["shortest", ["long/X.md", "z/X.md"], "X", "z/X.md"],
  ["lexical tie", ["z/X.md", "a/X.md"], "X", "a/X.md"],
  ["exact before local folded", ["here/x.md", "X.md"], "X", "X.md"],
  ["folded local before root", ["x.md", "here/x.MD"], "X", "here/x.MD"],
  ["case sibling", ["here/x.md", "here/X.md"], "X", "here/X.md"],
  ["note not attachment", ["here/X.png", "X.md"], "X", "X.md"],
  ["attachment", ["here/X.png", "X.md"], "X.png", "here/X.png"],
  ["literal dot", ["X.md"], "./X", "X.md"],
] as const) test(`bare wiki and embed precedence: ${name}`, () => {
  const index = buildLinkIndex(files);
  for (const kind of ["wikilink", "embed"] as const) assert.deepEqual(resolveLinkTarget("here/src.md",
    { kind, target, line: 1, raw: target }, index), { exists: true, resolvedPath: expected });
});

test("qualified wiki paths are vault-relative; Markdown paths start at the source directory", () => {
  const index = buildLinkIndex(["a/X.md", "here/a/X.md", "here/Y.md", "here/y.md", "file.png", "file.png.md"]);
  const cases: [ParsedLink["kind"], string, string | undefined, boolean][] = [
    ["markdown", "a/X", "here/a/X.md", true], ["wikilink", "a/X", "a/X.md", true],
    ["embed", "a\\X", "a/X.md", true], ["markdown", "..\\a\\x", "a/X.md", true],
    ["markdown", "/a/X", "a/X.md", true], ["wikilink", "/a/X", "a/X.md", true],
    ["markdown", "Y", "here/Y.md", true], ["markdown", "y", "here/y.md", true],
    ["markdown", "../file.png", "file.png", true], ["markdown", "../FILE.PNG", "file.png", true],
    ["markdown", "../../a/X", undefined, false], ["markdown", "..", undefined, false],
    ["wikilink", "../a/X", undefined, false], ["markdown", "gone", "here/gone", false],
    ["wikilink", "a/gone", "a/gone", false], ["embed", "gone", undefined, false],
  ];
  for (const [kind, target, resolvedPath, exists] of cases) assert.deepEqual(resolveLinkTarget("here/src.md",
    { line: 1, raw: target, target, kind }, index), resolvedPath ? { exists, resolvedPath } : { exists }, `${kind}: ${target}`);
});

test("Markdown extraction keeps literal malformed escapes, not empty references or mismatched fences", () => {
  const raw = ["[[#part]] [[|alias]] [q](?a) [f](#f) [[Note#part|alias]] [x](bad%ZZ?q#f)",
    "````js", "```", "[[hidden]]", "~~~~", "[[still hidden]]", "`````", "![[Pic.png|100]] [x](a%20b)"];
  const result = extractMarkdownLinks(raw.join("\r\n"));
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.links.map(l => [l.line, l.kind, l.target]), [[1, "wikilink", "Note"], [1, "markdown", "bad%ZZ"],
    [8, "embed", "Pic.png"], [8, "markdown", "a b"]]);
});

test("deadlines between links and lines preserve the parsed prefix", () => {
  for (const separator of [" ", "\n"]) {
    let calls = 0;
    assert.deepEqual(extractMarkdownLinks(`[[A]]${separator}[[B]]`, () => ++calls === 3),
      { timedOut: true, links: [{ kind: "wikilink", raw: "[[A]]", line: 1, target: "A" }] });
  }
});

for (const [label, value, expected] of [
  ["BOM and CRLF", "\uFEFF---\r\nTags: [one, null]\r\n...\r\n", "empty_tag"],
  ["literal", "---\ntags: |\n  - null\n...", undefined], ["folded", "---\ntext: >- # body\n  : bad\n---", undefined],
  ["quoted key", "---\n\"TAG\": [one, '']\n---", "empty_tag"], ["quoted sequence", "---\n'tags':\n  - yes # ok\n---", undefined],
  ["escaped quote", '---\ntitle: "a \\" # b" # tail\n---', undefined],
  ["unterminated quote", '---\ntitle: "a \\"\n---', "invalid_yaml"],
  ["body rule", "---\na: b\n---\n\n---\nordinary text\n---", undefined],
  ["second mapping", "---\na: b\n...\n\n---\nb: c\n...", "duplicate_frontmatter"],
] as const) test(`frontmatter: ${label}`, () => assert.equal(inspectFrontmatter(value), expected));

for (const pad of ["", "  "]) test(`empty tag comments at indent ${pad.length}`, () => {
  for (const item of ["", "null", "~", "''", '""'])
    assert.equal(inspectFrontmatter(`---\ntags:\n${pad}- ${item} # pending\n---`), "empty_tag", item);
  assert.equal(inspectFrontmatter(`---\ntags:\n${pad}- "#tag" # kept\n---`), undefined);
});

for (const pad of ["", "  "]) test(`frontmatter scans long tag whitespace without backtracking at indent ${pad.length}`, () => {
  const spaces = " ".repeat(150 * 1024);
  const lint = (item: string) => inspectFrontmatter(`---\ntags:\n${pad}- ${item}\n---`);
  const start = performance.now();
  assert.equal(lint("valid" + spaces), undefined);
  assert.equal(lint("null" + spaces), "empty_tag");
  assert.equal(lint("null" + spaces + "suffix"), undefined);
  assert.equal(lint("null" + spaces + "# comment"), "empty_tag");
  assert.equal(lint("null#attached # comment"), undefined);
  // Allow ample headroom under parallel coverage; the quadratic scan took seconds per line.
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `tag lint took ${elapsed} ms`);
});

test("capture bounds normalized content by UTF-8 bytes, not JS length", t => {
  const h = vault(t), content = "中🙂" + "a".repeat(16384 - 7);
  const note = ok(knowledgeCapture(h.options, { title: "limit", content }));
  assert.ok(h.read(note.path).endsWith(content + "\n"));
  fails(knowledgeCapture(h.options, { title: "limit", content: content + "x" }), "invalid_input");
  assert.deepEqual(fs.readdirSync(h.path("Inbox")), [`${day}-limit.md`]);
});
for (const extra of [0, 1]) test(`daily append budget: 256 KiB + ${extra}`, t => {
  const h = vault(t), suffix = "## 08:09\n\n中🙂\n", old = "a".repeat(262144 + extra - Buffer.byteLength(suffix) - 2) + "\n\n";
  h.put(daily, old);
  const result = knowledgeCapture(h.options, { mode: "append", content: "中🙂" });
  if (extra) fails(result, "budget"); else assert.equal(ok(result).bytes, 262144);
  assert.equal(h.read(daily), extra ? old : old + suffix);
});
for (const n of [0, 1, 2]) test(`daily normalizes ${n} trailing newlines`, t => {
  const h = vault(t); h.put(daily, "previous" + "\n".repeat(n));
  assert.equal(ok(knowledgeCapture(h.options, { mode: "append", content: "next" })).created, false);
  assert.equal(h.read(daily), "previous\n\n## 08:09\n\nnext\n");
});
test("daily captures and a note titled captures stay distinct across appends", t => {
  const h = vault(t), append = (content: string) => ok(knowledgeCapture(h.options, { mode: "append", content }));
  assert.equal(append("first").path, daily);
  const note = ok(knowledgeCapture(h.options, { title: "captures", content: "standalone" }));
  assert.equal(note.path, `Inbox/${day}-captures-2.md`);
  const before = h.read(note.path); assert.equal(append("last").path, daily);
  assert.equal(h.read(note.path), before); assert.match(h.read(daily), /first[\s\S]*last/); assert.doesNotMatch(h.read(daily), /standalone/);
});
test("daily append never overwrites a pre-existing captures note", t => {
  const h = vault(t);
  const note = ok(knowledgeCapture(h.options, { title: "captures", content: "standalone" }));
  const before = h.read(note.path);
  const appended = ok(knowledgeCapture(h.options, { mode: "append", content: "next" }));
  assert.ok(h.read(note.path).startsWith(before)); assert.ok(h.read(appended.path).endsWith("next\n"));
});
test("capture stops at 99 occupied filenames without replacing any", t => {
  const h = vault(t);
  for (let i = 1; i <= 99; i++) h.put(`Inbox/${day}-busy${i === 1 ? "" : `-${i}`}.md`, String(i));
  fails(knowledgeCapture(h.options, { title: "busy", content: "new" }), "conflict");
  assert.equal(fs.readdirSync(h.path("Inbox")).length, 99); assert.equal(h.read(`Inbox/${day}-busy-99.md`), "99");
});
for (const [title, content, slug] of [
  [undefined, "https://example.org/a", "080910-note"], ["/\\:*?\"<>|#[]`~^", "x", "080910-note"],
  ["a\u0001\u200bb", "x", "a-b"], ["", "# first line\nsecond", "first-line"], [undefined, "###", "080910-note"],
  [undefined, "🙂".repeat(61), "🙂".repeat(60)],
] as const) test(`capture slug: ${JSON.stringify(title ?? content.slice(0, 8))}`, t => {
  const h = vault(t); assert.equal(ok(knowledgeCapture(h.options, { title, content })).path, `Inbox/${day}-${slug}.md`);
});
test("capture retains an explicit H1 and validates tags and source before writing", t => {
  const h = vault(t), input = { title: "meta", content: "# body", tags: ["#one", "one", "二"], source: "https://example.org/" };
  const raw = h.read(ok(knowledgeCapture(h.options, input)).path);
  assert.deepEqual(raw.match(/^# .*/gm), ["# body"]); assert.match(raw, /tags: \["one", "二"\]/);
  for (const tags of [["#"], ["a b"], ["a,b"], ["a\u200bb"], ["x".repeat(49)], Array(9).fill("x")])
    fails(knowledgeCapture(h.options, { ...input, tags }), "invalid_input");
  for (const source of ["file:///etc", "https://", "http://a/ b", "http://a/\nnext", "https://a/" + "a".repeat(503)])
    fails(knowledgeCapture(h.options, { ...input, source }), "invalid_input");
  assert.equal(fs.readdirSync(h.path("Inbox")).length, 1);
});
for (const fault of ["write", "fsync", "close", "fsync+close", "write+close"]) test(`exclusive note ${fault} failure preserves retry semantics`, t => {
  const h = vault(t), file = `Inbox/${day}-fault.md`, write = fs.writeFileSync, sync = fs.fsyncSync, close = fs.closeSync;
  const injected: string[] = [];
  let partialFd: number | undefined;
  const noteFd = (fd: number) => fs.existsSync(h.path(file)) && fs.fstatSync(fd).ino === fs.statSync(h.path(file)).ino;
  if (fault.includes("write")) t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    if (typeof args[0] === "number" && noteFd(args[0])) {
      partialFd = args[0]; write(partialFd, "partial"); injected.push("write"); throw new Error("write failed");
    }
    write(...args);
  });
  if (fault.includes("fsync")) t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (noteFd(fd)) { injected.push("fsync"); throw new Error("sync failed"); }
    sync(fd);
  });
  if (fault.includes("close")) t.mock.method(fs, "closeSync", (fd: number) => {
    const target = fd === partialFd || noteFd(fd);
    close(fd); // Release the real descriptor even when simulating a late close error.
    if (target) { partialFd = undefined; injected.push("close"); throw new Error("close failed"); }
  });
  syncBuiltinESMExports();
  const input = { title: "fault", content: "complete" };
  let result;
  try { result = knowledgeCapture(h.options, input); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual(injected, fault.split("+"));
  assert.equal(result.kind, "error");
  if (fault.includes("write")) {
    assert.equal(result.error, "unavailable"); assert.equal(result.stopRetry, undefined); assert.ok(!fs.existsSync(h.path(file)));
    assert.equal(ok(knowledgeCapture(h.options, input)).path, file);
  } else {
    assert.equal(result.error, "uncertain"); assert.equal(result.stopRetry, true); assert.ok(h.read(file).endsWith("complete\n"));
  }
});

for (const direction of ["outlinks", "backlinks", "both"]) test(`link direction and limits: ${direction}`, t => {
  const h = vault(t); h.put("X.md", "[[A]] [[missing]]"); h.put("A.md", "[[X]] [[X]]");
  const query = (limit: number) => knowledgeLinks(h.options, { path: "X.md", direction, limit });
  for (const limit of [0, 51, 1.5]) fails(query(limit), "invalid_input");
  const out = direction !== "backlinks", back = direction !== "outlinks";
  for (const limit of [1, 50]) {
    const r = ok(query(limit)); assert.equal(r.truncated, limit === 1);
    assert.deepEqual(r.counts, { outlinks: out ? 2 : 0, brokenOutlinks: out ? 1 : 0, backlinks: back ? 2 : 0 });
    assert.equal(r.outlinks.length, out ? Math.min(limit, 2) : 0); assert.equal(r.backlinks.length, back ? Math.min(limit, 2) : 0);
  }
});
test("same-folder siblings distinguish exact-case backlinks even on a case-folding volume", t => {
  const h = vault(t); h.put("X.md"); h.put("x.md"); h.put("ref.md", "[[X]] [[x]]");
  // Supply both inventory spellings on hosts whose native directory listing collapses them.
  const rgBinary = h.put("list", "#!/bin/sh\nprintf 'X.md\\0x.md\\0ref.md\\0'\n"); fs.chmodSync(rgBinary, 0o700);
  for (const name of ["X", "x"]) {
    const r = ok(knowledgeLinks({ ...h.options, rgBinary }, { path: name + ".md", direction: "backlinks" }));
    assert.equal(r.engine, "rg"); assert.deepEqual(r.backlinks.map(b => b.raw), [`[[${name}]]`]);
  }
});
test("dangling backlinks include basename embeds and exact relative paths, never unrelated notes", t => {
  const h = vault(t); h.put("a/ref.md", "![[Gone]] [[gone.md]] [old](Gone.md) [[other/Gone]]");
  const r = ok(knowledgeLinks(h.options, { path: "a/Gone.md" }));
  assert.equal(r.target.exists, false); assert.deepEqual(r.backlinks.map(b => b.raw), ["![[Gone]]", "[[gone.md]]", "[old](Gone.md)"]);
});
test("8 KiB link clipping preserves both counts and complete UTF-8 snippets", t => {
  const h = vault(t), repeated = (name: string) => (`[[${name}|${"界".repeat(130)}]]\n`).repeat(50);
  h.put("X.md", repeated("missing")); h.put("A.md", repeated("X"));
  const r = ok(knowledgeLinks(h.options, { path: "X.md", limit: 50 }));
  assert.deepEqual(r.counts, { outlinks: 50, brokenOutlinks: 50, backlinks: 50 });
  assert.ok(r.truncated && !r.budgetReached && r.outlinks.length && r.backlinks.length);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 8192); assert.ok(r.backlinks.every(b => b.snippet.isWellFormed()));
});
test("scoped overview distinguishes tree depth, no recent notes and a separate inbox", t => {
  const h = vault(t); h.put("docs/a/b/c/one.md"); h.put("docs/top.md"); h.put("Inbox/in.md"); h.put("outside.md");
  for (const depth of [1, 3]) {
    const r = ok(knowledgeOverview(h.options, { scope: "docs", depth, recentLimit: 0 }));
    assert.equal(r.scope, "docs"); assert.deepEqual(r.recent, []); assert.equal(r.summary.markdownFiles, 2);
    assert.deepEqual(r.inbox, { path: "Inbox", exists: true, source: "detected", markdownFiles: 1 });
    assert.deepEqual(r.tree, [{ path: "docs/a", markdownFiles: 1, ...(depth === 3 ? { children: [
      { path: "docs/a/b", markdownFiles: 1, children: [{ path: "docs/a/b/c", markdownFiles: 1 }] }] } : {}) }]);
  }
  assert.equal(ok(knowledgeOverview(h.options, { scope: "Inbox" })).inbox?.markdownFiles, 1);
});
for (const wide of [false, true]) test(`overview clips at ${wide ? "7 KiB" : "80 nodes"} without losing totals`, t => {
  const h = vault(t);
  for (let i = 0; i < 81; i++) h.put(`${wide ? "界".repeat(42) : "d"}${i}/note.md`);
  const r = ok(knowledgeOverview(h.options, { recentLimit: wide ? 20 : 0 }));
  assert.deepEqual(r.summary, { markdownFiles: 81, directories: 81, truncated: true, budgetReached: false });
  assert.equal(r.recent.length, 0); assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 7168);
  if (wide) assert.ok(r.tree.length && r.tree.length < 80); else assert.equal(r.tree.length, 80);
});
test("stale is strictly older than the cutoff; metadata-only checks do not read note bodies or walk outside scope", t => {
  const h = vault(t), now = Date.UTC(2026, 5, 7); t.mock.method(Date, "now", () => now);
  for (const offset of [-1, 0, 1]) {
    const time = now / 1000 - 86400 + offset; fs.utimesSync(h.put(`docs/${offset}.md`), time, time);
  }
  h.put("outside.md");
  for (const check of ["stale", "conflicts"]) {
    const r = ok(knowledgeHealth({ ...h.options, limits: { readBytes: 0, files: 3 } }, { scope: "docs", checks: [check], staleDays: 1 }));
    assert.deepEqual(r.summary, { [check]: check === "stale" ? 1 : 0 }); assert.equal(r.scanned.budgetReached, false);
    if (check === "stale") assert.deepEqual(r.issues.stale?.map(s => s.path), ["docs/-1.md"]);
  }
});
test("only orphan detection reads outside bodies; self-links do not connect a note", t => {
  const h = vault(t); h.put("docs/self.md", "[[self]]"); h.put("outside.md", "x".repeat(100));
  for (const check of ["broken_links", "frontmatter"]) {
    const r = ok(knowledgeHealth({ ...h.options, limits: { readBytes: 9 } }, { scope: "docs", checks: [check] }));
    assert.deepEqual(r.summary, { [check]: 0 }); assert.equal(r.scanned.budgetReached, false);
  }
  assert.deepEqual(ok(knowledgeHealth(h.options, { scope: "docs", checks: ["orphans"] })).issues.orphans, ["docs/self.md"]);
  h.put("outside.md", "[[self]]");
  assert.deepEqual(ok(knowledgeHealth(h.options, { scope: "docs", checks: ["orphans"] })).issues.orphans, []);
});
