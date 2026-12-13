import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

type Graph = Map<string, Set<string>>;

// Parse source, not dist: type-only edges still count at ownership boundaries.
function dependencies(files: Map<string, string>) {
  const all: Graph = new Map(), runtime: Graph = new Map(), eager: Graph = new Map();
  for (const [file, text] of files) {
    function scan(code: string, kind: ts.ScriptKind, staticEdges?: Set<string>): Set<string> {
      const imports = new Set<string>();
      function edge(specifier: ts.Node | undefined, isStatic = false) {
        if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return;
        const target = posix.join(posix.dirname(file), specifier.text.replace(/\.js$/, ".ts"));
        assert.ok(files.has(target), `Unresolved local import: ${file} -> ${target}`);
        imports.add(target);
        if (isStatic) staticEdges?.add(target);
      }
      function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) edge(node.moduleSpecifier, true);
        else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) edge(node.argument.literal);
        else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) edge(node.arguments[0]);
        ts.forEachChild(node, visit);
      }
      visit(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, kind));
      return imports;
    }
    all.set(file, scan(text, ts.ScriptKind.TS));
    // Let TypeScript elide type-only imports, including unmarked imports used
    // exclusively in type positions. Preserve ESM and literal lazy imports.
    const js = ts.transpileModule(text, { fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext } });
    const staticEdges = new Set<string>();
    runtime.set(file, scan(js.outputText, ts.ScriptKind.JS, staticEdges));
    eager.set(file, staticEdges);
  }
  return { all, runtime, eager };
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
    // The shared command implementations and runtime guards are also entry-only:
    // moving them out of ops must not create a back door for business modules.
    const entry = from === "cli.ts" || from === "index.ts" || from === "core-runtime.ts" || from.startsWith("ops/");
    if ((!from.startsWith("ops/") && to.startsWith("ops/")) ||
        (!entry && !from.startsWith("commands/") && to.startsWith("commands/")) ||
        (!entry && !from.startsWith("commands/") && !from.startsWith("runtime/") && to.startsWith("runtime/")) ||
        (from.startsWith("core/") && !to.startsWith("core/")) ||
        (from.startsWith("telegram/") && /^backend\/[^/]+\//.test(to)) ||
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
    ["ops/lock.ts", `import { type T } from '../a.js'; import { b } from '../b.js'; type Handler = typeof b;`],
  ]));
  assert.deepEqual(cycles(runtime), [["a.ts", "b.ts"]]);
  assert.deepEqual(runtime.get("ops/lock.ts"), new Set());
  assert.deepEqual(runtime.get("b.ts"), new Set(["a.ts"]));
  assert.deepEqual(cycles(all), [["a.ts", "b.ts", "ops/lock.ts"]]);
  assert.deepEqual(violations(all), ["a.ts -> ops/lock.ts", "b.ts -> ops/lock.ts"]);
});

test("lazy imports and re-exports cannot bypass module boundaries", () => {
  const { all, runtime } = dependencies(new Map([
    ["backend/pi/client.ts", `const load = () => import('../agy/client.js');`],
    ["backend/agy/client.ts", ""],
    ["telegram/ui.ts", `import "../backend/pi/client.js";`],
    ["bridge/skills/audit.ts", `export * from '../review/format.js';`],
    ["bridge/review/format.ts", ""],
    ["bridge/knowledge/fs.ts", `type Row = import('../memory/history.js').HistoryRow;`],
    ["bridge/memory/history.ts", ""],
  ]));
  assert.deepEqual(violations(runtime), [
    "backend/pi/client.ts -> backend/agy/client.ts",
    "bridge/skills/audit.ts -> bridge/review/format.ts",
    "telegram/ui.ts -> backend/pi/client.ts",
  ]);
  assert.deepEqual(violations(all), [...violations(runtime), "bridge/knowledge/fs.ts -> bridge/memory/history.ts"].sort());
});

test("src dependency boundaries and runtime file cycles", t => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts"));
  const { all, runtime, eager } = dependencies(new Map(files.map(file => [file.replaceAll("\\", "/"), readFileSync(`src/${file}`, "utf8")])));
  const count = (g: Graph) => [...g.values()].reduce((n, edges) => n + edges.size, 0);
  t.diagnostic(`${files.length} files; ${count(runtime)} runtime edges; ${count(all)} edges and ${cycles(all).length} SCCs including types`);
  assert.deepEqual(cycles(runtime), []);
  assert.deepEqual(cycles(all).filter(group => group.some(path => path.startsWith("bridge/cron/"))), []);
  assert.deepEqual(cycles(all).filter(group => group.some(path => path.startsWith("telegram/"))), []);
  assert.deepEqual(cycles(all).filter(group => group.some(path => path.startsWith("bridge/skills/"))), []);
  assert.deepEqual(violations(all), []);
  // --help and --version must not eagerly load command implementations, even via barrels.
  const startup = new Set(["cli.ts"]);
  for (const file of startup) for (const dependency of eager.get(file)!) startup.add(dependency);
  assert.deepEqual([...startup].filter(path => path.startsWith("commands/") && path !== "commands/cli/context.ts"), []);
  assert.ok(!startup.has("index.ts") && !startup.has("core-runtime.ts") && !startup.has("mcp/entry.ts"));
});
