import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

type Graph = Map<string, Set<string>>;

// Parse source, not dist: type-only edges still count at ownership boundaries.
function dependencies(files: Map<string, string>) {
  const all: Graph = new Map(), runtime: Graph = new Map();
  for (const [file, text] of files) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const imports = new Set<string>(), values = new Set<string>();
    all.set(file, imports); runtime.set(file, values);
    function edge(specifier: ts.Node | undefined, typeOnly = false) {
      if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return;
      const target = posix.join(posix.dirname(file), specifier.text.replace(/\.js$/, ".ts"));
      assert.ok(files.has(target), `Unresolved local import: ${file} -> ${target}`);
      imports.add(target);
      if (!typeOnly) values.add(target);
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause, named = clause?.namedBindings;
        edge(node.moduleSpecifier, clause?.isTypeOnly || (!clause?.name && named && ts.isNamedImports(named) &&
          named.elements.length > 0 && named.elements.every(item => item.isTypeOnly)));
      } else if (ts.isExportDeclaration(node)) {
        const named = node.exportClause;
        edge(node.moduleSpecifier, node.isTypeOnly || (named && ts.isNamedExports(named) &&
          named.elements.length > 0 && named.elements.every(item => item.isTypeOnly)));
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) edge(node.argument.literal, true);
      else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) edge(node.arguments[0]);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { all, runtime };
}

// Tarjan SCCs, including single-module self imports. Sort paths for actionable diffs.
function cycles(graph: Graph) {
  const index = new Map<string, number>(), low = new Map<string, number>(), active = new Set<string>();
  const stack: string[] = [], result: string[][] = [];
  function visit(file: string) {
    const id = index.size;
    index.set(file, id); low.set(file, id); stack.push(file); active.add(file);
    for (const target of graph.get(file)!) {
      if (!index.has(target)) {
        visit(target);
        low.set(file, Math.min(low.get(file)!, low.get(target)!));
      } else if (active.has(target)) low.set(file, Math.min(low.get(file)!, index.get(target)!));
    }
    if (low.get(file) !== id) return;
    const group: string[] = [];
    do {
      const member = stack.pop()!;
      group.push(member); active.delete(member);
    } while (group.at(-1) !== file);
    if (group.length > 1 || graph.get(file)!.has(file)) result.push(group.sort());
  }
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return result.sort();
}

function violations(graph: Graph) {
  const result: string[] = [];
  for (const [from, imports] of graph) for (const to of imports) {
    if ((!from.startsWith("ops/") && to.startsWith("ops/")) ||
        (/^(backend\/(?!agy\/)[^/]+\/|mcp\/)/.test(from) && to.startsWith("backend/agy/")) ||
        (from.startsWith("bridge/skills/") && to.startsWith("bridge/review/")) ||
        (from.startsWith("bridge/knowledge/") && to.startsWith("bridge/memory/"))) {
      result.push(`${from} -> ${to}`);
    }
  }
  return result.sort();
}

test("architecture check catches runtime cycles and type-only boundary leaks", () => {
  const { all, runtime } = dependencies(new Map([
    ["a.ts", `import { type T, b } from './b.js'; import type { Lock } from './ops/lock.js'; b();`],
    ["b.ts", `export * from './a.js'; export { type Lock } from './ops/lock.js';`],
    ["ops/lock.ts", `import { type T } from '../a.js';`],
  ]));
  assert.deepEqual(cycles(runtime), [["a.ts", "b.ts"]]);
  assert.deepEqual(cycles(all), [["a.ts", "b.ts", "ops/lock.ts"]]);
  assert.deepEqual(violations(all), ["a.ts -> ops/lock.ts", "b.ts -> ops/lock.ts"]);
});

test("src dependency boundaries and runtime file cycles", t => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts"));
  const { all, runtime } = dependencies(new Map(files.map(file => [file.replaceAll("\\", "/"), readFileSync(`src/${file}`, "utf8")])));
  const count = (g: Graph) => [...g.values()].reduce((n, edges) => n + edges.size, 0);
  t.diagnostic(`${files.length} files; ${count(runtime)} runtime edges; ${count(all)} edges and ${cycles(all).length} SCCs including types`);
  assert.deepEqual(cycles(runtime), [["bridge/memory/history-index-query.ts", "bridge/memory/history-index-source.ts",
    "bridge/memory/history-index.ts", "bridge/memory/history.ts"]]);
  // Exact pre-migration baseline; no new pairs, even within an existing directory.
  assert.deepEqual(violations(all), [
    "backend/agy/proxy.ts -> ops/process-fingerprint.ts",
    "backend/agy/transport.ts -> ops/process-fingerprint.ts",
    "backend/agy/usage.ts -> ops/process-fingerprint.ts",
    "backend/claude/transport.ts -> backend/agy/transport.ts",
    "backend/claude/transport.ts -> ops/process-fingerprint.ts",
    "backend/codex/transport.ts -> backend/agy/transport.ts",
    "backend/codex/transport.ts -> ops/process-fingerprint.ts",
    "backend/pi/jsonl.ts -> backend/agy/transport.ts",
    "backend/pi/rpc-client.ts -> ops/process-fingerprint.ts",
    "backend/process-group.ts -> ops/process-fingerprint.ts",
    "bridge/cron/preflight.ts -> ops/process-fingerprint.ts",
    "bridge/knowledge/capture.ts -> bridge/memory/memory.ts",
    "bridge/knowledge/capture.ts -> ops/process-fingerprint.ts",
    "bridge/knowledge/fs.ts -> bridge/memory/history.ts",
    "bridge/knowledge/fs.ts -> bridge/memory/memory.ts",
    "bridge/knowledge/health.ts -> bridge/memory/history.ts",
    "bridge/knowledge/links.ts -> bridge/memory/history.ts",
    "bridge/knowledge/overview.ts -> bridge/memory/history.ts",
    "bridge/knowledge/search.ts -> bridge/memory/history.ts",
    "bridge/memory/store.ts -> ops/process-fingerprint.ts",
    "bridge/review/claude.ts -> ops/process-fingerprint.ts",
    "bridge/review/files.ts -> ops/process-fingerprint.ts",
    "bridge/review/runner.ts -> ops/process-fingerprint.ts",
    "bridge/skills/audit.ts -> bridge/review/format.ts",
    "bridge/skills/ledger.ts -> bridge/review/files.ts",
    "bridge/skills/ledger.ts -> bridge/review/review.ts",
    "bridge/skills/proposal-format.ts -> bridge/review/format.ts",
    "bridge/skills/proposal-format.ts -> bridge/review/review.ts",
    "bridge/skills/proposals.ts -> bridge/review/files.ts",
    "bridge/skills/proposals.ts -> bridge/review/review.ts",
    "bridge/skills/proposals.ts -> ops/process-fingerprint.ts",
    "bridge/skills/supporting-files.ts -> bridge/review/files.ts",
    "bridge/skills/supporting-files.ts -> bridge/review/review.ts",
    "bridge/skills/usage.ts -> bridge/review/review.ts",
    "bridge/skills/usage.ts -> ops/process-fingerprint.ts",
    "cli.ts -> ops/instance-lock.ts",
    "cli.ts -> ops/paseo.ts",
    "cli.ts -> ops/restart-guard.ts",
    "cli.ts -> ops/service.ts",
    "index.ts -> ops/instance-lock.ts",
    "index.ts -> ops/restart-guard.ts",
    "mcp/server.ts -> backend/agy/proxy.ts",
  ]);
});
