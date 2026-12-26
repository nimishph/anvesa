/**
 * The static half of the reachability graph: every way the CLI can be invoked, followed through
 * the code it reaches until it returns.
 *
 * The tree is `cli → command → subcommand → options → ready`, read from the command modules'
 * syntax (a subcommand is a string the first positional is compared with, an option is a read of
 * `parsed.values.<name>`). From each ready leaf the call graph in the project's index is followed
 * into the SDK packages and down to core and the native addon. A leaf's path closes, returning to
 * the CLI, only if nothing it reaches is broken: no type error, syntax error or quarantined file,
 * no call to a symbol that does not exist, and a native addon that loads.
 */
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { checkerCalls, NAPI_LIB } from './checker.ts';
import { asyncTaskLinks, type CargoResult, cargoCheck, linkRust } from './rust.ts';

export type Category = 'type' | 'syntax' | 'quarantined' | 'dangling' | 'native' | 'rust';
/** `checker`: calls resolved by the TypeScript checker; `index`: the index's own call graph. */
export type Resolver = 'checker' | 'index';
export type GuessPolicy = 'unique' | 'all' | 'none';

export interface Problem {
  readonly category: Category;
  readonly message: string;
  readonly path: string;
  readonly line: number | undefined;
}

export interface TreeNode {
  readonly id: string;
  readonly kind: 'root' | 'command' | 'sub' | 'option' | 'ready';
  readonly label: string;
  readonly parent: string | undefined;
  readonly path?: string;
  readonly line?: number;
  readonly summary?: string;
}

export interface Broken {
  readonly node: number;
  readonly problems: readonly Problem[];
  /** Symbol indexes from the leaf's first SDK call to the broken node. */
  readonly chain: readonly number[];
}

export interface Leaf {
  readonly id: string;
  readonly command: string;
  readonly argv: readonly string[];
  /** Positional arguments the command still wants, from its help (`<symbol>`, `[dir]`). */
  readonly wants: readonly string[];
  readonly options: readonly string[];
  readonly path: string;
  readonly lines: readonly (readonly [number, number])[];
  /** Symbol indexes the leaf calls into first outside the CLI package. */
  readonly entries: readonly number[];
  /** Every symbol index the leaf reaches. */
  readonly closure: readonly number[];
  /** Reached SDK symbols that call nothing further inside the SDK: where the SDK hands to core. */
  readonly frontier: readonly number[];
  readonly packages: Readonly<Record<string, number>>;
  readonly broken: readonly Broken[];
  /** Problems in the command module itself, inside this branch's lines. */
  readonly local: readonly Problem[];
  readonly unresolved: number;
  readonly ambiguous: number;
  readonly needsNative: boolean;
  readonly closed: boolean;
}

export interface SymbolInfo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly line: number;
  readonly end: number;
  readonly pkg: string;
  readonly kind: string;
}

export interface Analysis {
  readonly generatedAt: string;
  readonly root: string;
  readonly policy: GuessPolicy;
  readonly resolver: Resolver;
  readonly cargo: CargoResult;
  readonly rust: {
    readonly linked: number;
    readonly external: number;
    /** The `#[napi]` functions some leaf reaches, and the crates each goes on into. */
    readonly napi: readonly NapiInfo[];
  };
  readonly timings: Readonly<Record<string, number>>;
  readonly native: { readonly ok: boolean; readonly message: string };
  readonly tsc: { readonly ran: boolean; readonly errors: number; readonly message: string };
  readonly tree: readonly TreeNode[];
  readonly leaves: readonly Leaf[];
  readonly symbols: readonly SymbolInfo[];
  readonly problems: readonly Problem[];
  /** Not breaking: the index parser's syntax flag on files tsc has checked. */
  readonly warnings: readonly Problem[];
}

export interface NapiInfo {
  readonly node: number;
  readonly crates: readonly string[];
  /** Rust functions below it that are broken (a compile error, or not defined). */
  readonly broken: readonly number[];
  readonly leaves: number;
}

export interface AnalyzeOptions {
  readonly root: string;
  readonly policy?: GuessPolicy;
  readonly typecheck?: boolean;
  readonly resolver?: Resolver;
  /** Run `cargo check` on the native crate (slow the first time). */
  readonly cargo?: boolean;
  readonly log?: (stage: string) => void;
}

const COMMANDS_DIR = join('cli', 'src', 'cmd', 'commands');
const NATIVE_ID = 'native:anvesa_napi';
const CORE_PACKAGES = new Set(['core', 'native']);

const posix = (path: string): string => path.split(sep).join('/');

function packageOf(id: string): string {
  if (id === NATIVE_ID) return 'native';
  const first = id.split('/')[0] ?? '';
  return first === 'crates' ? 'native' : first;
}

function listTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTs(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const lineOf = (file: ts.SourceFile, pos: number): number =>
  file.getLineAndCharacterOfPosition(pos).line + 1;

const literalText = (node: ts.Node | undefined): string | undefined =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

function propertyOf(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === name) {
      return property.initializer;
    }
  }
  return undefined;
}

interface Branch {
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

interface CommandDecl {
  readonly id: string;
  readonly words: readonly string[];
  readonly name: string;
  readonly summary: string;
  readonly path: string;
  readonly branches: readonly Branch[];
  /** The function holding the dispatch, whose lines outside the branches every branch runs. */
  readonly dispatch: readonly [number, number] | undefined;
  readonly defaultSub: string | undefined;
  readonly lines: readonly [number, number];
  /** `need(ctx, index, 'label')`: the positionals a branch requires, by line. */
  readonly needs: readonly {
    readonly index: number;
    readonly label: string;
    readonly line: number;
  }[];
}

/** The command declared in a module under `cli/src/cmd/commands`, read from its syntax. */
function readCommand(path: string, text: string): CommandDecl | undefined {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  let decl: Omit<CommandDecl, 'branches' | 'dispatch' | 'defaultSub' | 'needs'> | undefined;
  const needs: { index: number; label: string; line: number }[] = [];
  /** A same-file `const NAME = { … }`, for a help entry declared beside the command. */
  const objectNamed = (name: string): ts.ObjectLiteralExpression | undefined => {
    let found: ts.ObjectLiteralExpression | undefined;
    const look = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText() === name &&
        node.initializer &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        found = node.initializer;
      }
      if (!found) ts.forEachChild(node, look);
    };
    look(file);
    return found;
  };
  const positionalNames = new Set<string>();
  let defaultSub: string | undefined;
  const branches: Branch[] = [];
  let dispatch: [number, number] | undefined;

  const enclosingFunction = (node: ts.Node): ts.Node | undefined => {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
      if (ts.isFunctionLike(at)) return at;
    }
    return undefined;
  };
  const markDispatch = (node: ts.Node) => {
    const holder = enclosingFunction(node);
    if (!holder || dispatch) return;
    dispatch = [lineOf(file, holder.getStart()), lineOf(file, holder.getEnd())];
  };

  /** What runs when `test` holds: the if's then-branch, or the ternary's true arm. */
  const ownedBy = (test: ts.Node): ts.Node | undefined => {
    let at: ts.Node = test;
    while (
      at.parent &&
      (ts.isParenthesizedExpression(at.parent) ||
        (ts.isBinaryExpression(at.parent) &&
          at.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken))
    ) {
      at = at.parent;
    }
    const parent = at.parent;
    if (parent && ts.isIfStatement(parent) && parent.expression === at) return parent.thenStatement;
    if (parent && ts.isConditionalExpression(parent) && parent.condition === at)
      return parent.whenTrue;
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText() === 'defineCommand' &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const object = node.arguments[0];
      const id = literalText(propertyOf(object, 'id'));
      const wordsNode = propertyOf(object, 'words');
      const help = propertyOf(object, 'help');
      const words =
        wordsNode && ts.isArrayLiteralExpression(wordsNode)
          ? wordsNode.elements.map(literalText).filter((word) => word !== undefined)
          : [];
      const helpObject =
        help && ts.isObjectLiteralExpression(help)
          ? help
          : help && ts.isIdentifier(help)
            ? objectNamed(help.text)
            : undefined;
      if (id) {
        decl = {
          id,
          words,
          name: literalText(helpObject && propertyOf(helpObject, 'name')) ?? words.join('|'),
          summary: literalText(helpObject && propertyOf(helpObject, 'summary')) ?? '',
          path,
          lines: [lineOf(file, node.getStart()), lineOf(file, node.getEnd())],
        };
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'need') {
      const [, at, label] = node.arguments;
      if (at && ts.isNumericLiteral(at) && literalText(label) !== undefined) {
        needs.push({
          index: Number(at.text),
          label: literalText(label) ?? '',
          line: lineOf(file, node.getStart()),
        });
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer.getText();
      if (ts.isArrayBindingPattern(node.name) && /\.positionals$/.test(init)) {
        const first = node.name.elements[0];
        if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name)) {
          positionalNames.add(first.name.text);
        }
      } else if (ts.isIdentifier(node.name) && /\.positionals\[0\]/.test(init)) {
        positionalNames.add(node.name.text);
        const fallback = /\?\?\s*'([^']+)'/.exec(init);
        if (fallback) defaultSub = fallback[1];
      }
    }
    if (
      ts.isSwitchStatement(node) &&
      ts.isIdentifier(node.expression) &&
      positionalNames.has(node.expression.text)
    ) {
      markDispatch(node);
      const pending: string[] = [];
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const label = literalText(clause.expression);
        if (label === undefined) continue;
        pending.push(label);
        if (clause.statements.length === 0) continue;
        const start = lineOf(file, clause.getStart());
        const end = lineOf(file, clause.getEnd());
        for (const name of pending) branches.push({ label: name, start, end });
        pending.length = 0;
      }
    }
    // `sub === 'x'` owns what runs when it holds; `sub !== 'x'` only names a subcommand that
    // runs the dispatcher's shared lines (a guard before the code every subcommand runs).
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      const equal = operator === ts.SyntaxKind.EqualsEqualsEqualsToken;
      if (equal || operator === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const [named, literal] = ts.isIdentifier(node.left)
          ? [node.left, node.right]
          : [node.right, node.left];
        const label = literalText(literal);
        if (ts.isIdentifier(named) && positionalNames.has(named.text) && label !== undefined) {
          markDispatch(node);
          const owner = equal ? ownedBy(node) : undefined;
          branches.push(
            owner
              ? { label, start: lineOf(file, owner.getStart()), end: lineOf(file, owner.getEnd()) }
              : { label, start: -1, end: -1 },
          );
        }
      }
    }
    // `{ root: …, config: … }[only]`: each key is a subcommand, its value what it runs.
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.argumentExpression) &&
      positionalNames.has(node.argumentExpression.text)
    ) {
      let target: ts.Expression = node.expression;
      while (ts.isParenthesizedExpression(target)) target = target.expression;
      if (ts.isObjectLiteralExpression(target)) {
        markDispatch(node);
        for (const property of target.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          const label = ts.isStringLiteral(property.name)
            ? property.name.text
            : property.name.getText();
          branches.push({
            label,
            start: lineOf(file, property.getStart()),
            end: lineOf(file, property.getEnd()),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!decl) return undefined;
  // A subcommand named by both a guard and its own test keeps the lines it owns.
  const byLabel = new Map<string, Branch>();
  for (const branch of branches) {
    const kept = byLabel.get(branch.label);
    if (!kept || (kept.start < 0 && branch.start >= 0)) byLabel.set(branch.label, branch);
  }
  if (defaultSub !== undefined && !byLabel.has(defaultSub)) {
    byLabel.set(defaultSub, { label: defaultSub, start: -1, end: -1 });
  }
  const unique = [...byLabel.values()];
  return { ...decl, branches: unique, dispatch, defaultSub, needs };
}

/** Every option name `options.ts` declares, so reads of anything else are not taken for one. */
function declaredOptions(root: string): Set<string> {
  const text = readFileSync(join(root, 'cli', 'src', 'options.ts'), 'utf8');
  const file = ts.createSourceFile('options.ts', text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'OPTIONS' && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
      if (!ts.isObjectLiteralExpression(init)) return;
      for (const property of init.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name = ts.isStringLiteral(property.name)
          ? property.name.text
          : property.name.getText();
        names.add(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

interface OptionRead {
  readonly path: string;
  readonly line: number;
  readonly option: string;
}

/** Each read of `parsed.values.<option>` in the CLI package, by file and line. */
function optionReads(root: string, known: ReadonlySet<string>): OptionRead[] {
  const reads: OptionRead[] = [];
  for (const full of listTs(join(root, 'cli', 'src'))) {
    const path = posix(relative(root, full));
    const text = readFileSync(full, 'utf8');
    if (!text.includes('values')) continue;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const add = (option: string, node: ts.Node) => {
      if (known.has(option)) reads.push({ path, line: lineOf(file, node.getStart()), option });
    };
    const isValues = (node: ts.Expression) =>
      (ts.isPropertyAccessExpression(node) && node.name.text === 'values') ||
      (ts.isIdentifier(node) && node.text === 'values');
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && isValues(node.expression))
        add(node.name.text, node);
      if (ts.isElementAccessExpression(node) && isValues(node.expression)) {
        const option = literalText(node.argumentExpression);
        if (option) add(option, node);
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        isValues(node.initializer)
      ) {
        for (const element of node.name.elements) {
          const name = element.propertyName ?? element.name;
          add(ts.isStringLiteral(name) ? name.text : name.getText(), element);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return reads;
}

/** `tsc --noEmit` over the project, as problems placed by file and line. */
function typecheck(root: string): { problems: Problem[]; ran: boolean; message: string } {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const run = Bun.spawnSync(
    [process.execPath, tsc, '--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'],
    {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const output = `${run.stdout.toString()}${run.stderr.toString()}`;
  const problems: Problem[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (!match) continue;
    problems.push({
      category: 'type',
      path: posix(match[1] ?? ''),
      line: Number(match[2]),
      message: `${match[4]}: ${match[5]}`,
    });
  }
  const ran = run.exitCode === 0 || problems.length > 0;
  return {
    problems,
    ran,
    message: ran ? `${problems.length} type errors` : `tsc did not run: ${output.trim()}`,
  };
}

/** Whether the addon loads, in a fresh process so a rebuilt one is seen. */
function checkNative(root: string): { ok: boolean; message: string } {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, 'probe-native.ts')], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const message = `${run.stderr.toString()}${run.stdout.toString()}`.trim();
  return run.exitCode === 0
    ? { ok: true, message: 'anvesa_napi loads' }
    : { ok: false, message: message || `exited ${run.exitCode}` };
}

interface EdgeRow {
  readonly from_ref: string;
  readonly to_ref: string;
  readonly kind: string;
  readonly lines: string | null;
  readonly source_path: string;
}

interface SymbolRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: string;
  readonly start_line: number;
  readonly end_line: number;
}

export function analyze(options: AnalyzeOptions): Analysis {
  const { root } = options;
  const policy = options.policy ?? 'unique';
  const log = options.log ?? (() => undefined);
  const timings: Record<string, number> = {};
  const time = <T>(stage: string, work: () => T): T => {
    log(stage);
    const started = performance.now();
    const result = work();
    timings[stage] = Math.round(performance.now() - started);
    return result;
  };

  const resolver = options.resolver ?? 'checker';
  const native = time('native addon', () => checkNative(root));
  const cargo: CargoResult = options.cargo
    ? time('cargo check', () => cargoCheck(root))
    : { status: 'not-run', message: 'cargo check not asked for', errors: [] };
  // With the checker resolving calls, its own program gives the type errors: tsc runs only for
  // the index's resolver.
  let checked: { problems: Problem[]; ran: boolean; message: string } =
    options.typecheck === false
      ? { problems: [], ran: false, message: 'typecheck skipped' }
      : resolver === 'index'
        ? time('typecheck', () => typecheck(root))
        : { problems: [], ran: false, message: 'pending' };

  const db = new Database(join(root, '.anvesa', 'index.db'), { readonly: true });
  let { symbolRows, edgeRows, files, syntaxFiles, quarantined } = time('read index', () => ({
    symbolRows: db
      .query('SELECT id, name, path, kind, start_line, end_line FROM symbols')
      .all() as SymbolRow[],
    edgeRows: db
      .query(
        "SELECT from_ref, to_ref, kind, lines, source_path FROM edges WHERE kind LIKE 'calls%'",
      )
      .all() as EdgeRow[],
    files: new Set(
      (db.query('SELECT path FROM files').all() as { path: string }[]).map((row) => row.path),
    ),
    syntaxFiles: (
      db.query('SELECT path FROM files WHERE has_syntax_errors = 1').all() as { path: string }[]
    ).map((row) => row.path),
    quarantined: db.query('SELECT path, message FROM file_quarantine').all() as {
      path: string;
      message: string;
    }[],
  }));
  db.close();

  // Symbols, indexed; the native addon is one more node at the bottom of every path.
  const symbols: SymbolInfo[] = [];
  const indexOf = new Map<string, number>();
  const intern = (info: SymbolInfo): number => {
    const known = indexOf.get(info.id);
    if (known !== undefined) return known;
    indexOf.set(info.id, symbols.length);
    symbols.push(info);
    return symbols.length - 1;
  };
  const byFile = new Map<string, SymbolRow[]>();
  for (const row of symbolRows) {
    intern({
      id: row.id,
      name: row.name,
      path: row.path,
      line: row.start_line,
      end: row.end_line,
      pkg: packageOf(row.path),
      kind: row.kind,
    });
    const list = byFile.get(row.path) ?? [];
    list.push(row);
    byFile.set(row.path, list);
  }
  const nativeIndex = intern({
    id: NATIVE_ID,
    name: 'anvesa_napi (native addon)',
    path: 'crates/anvesa-napi',
    line: 1,
    end: 1,
    pkg: 'native',
    kind: 'addon',
  });
  const nodeFor = (ref: string): number =>
    indexOf.get(ref) ??
    intern({
      id: ref,
      name: ref.includes('#') ? (ref.split('#')[1] ?? ref) : ref,
      path: ref.split('#')[0] ?? ref,
      line: 1,
      end: 1,
      pkg: packageOf(ref),
      kind: ref.includes('#') ? 'missing' : 'module',
    });

  /** The innermost symbol of `path` whose lines hold `line`, else the file itself. */
  const holder = (path: string, line: number | undefined): string => {
    if (line === undefined) return path;
    let best: SymbolRow | undefined;
    for (const row of byFile.get(path) ?? []) {
      if (row.start_line > line || row.end_line < line) continue;
      if (!best || row.end_line - row.start_line < best.end_line - best.start_line) best = row;
    }
    return best ? best.id : path;
  };

  // Calls in TypeScript: the checker's, in place of the index's.
  if (resolver === 'checker') {
    const result = time('checker', () => checkerCalls(root, holder));
    const isTs = (path: string) => /\.(ts|tsx|mts|cts)$/.test(path);
    edgeRows = [
      ...edgeRows.filter((edge) => !isTs(edge.source_path)),
      ...result.edges.map((edge) => ({ ...edge })),
    ];
    if (options.typecheck !== false) {
      checked = {
        problems: result.typeErrors.map((error) => ({ category: 'type' as const, ...error })),
        ran: true,
        message: `${result.typeErrors.length} type errors`,
      };
    }
  }

  // Problems, by the node they belong to.
  const problems: Problem[] = [...checked.problems];
  for (const error of cargo.errors) problems.push({ category: 'rust', ...error });
  if (cargo.status === 'unavailable') {
    problems.push({
      category: 'rust',
      path: 'crates/anvesa-napi',
      line: undefined,
      message: cargo.message,
    });
  }
  // tsc is the authority on TypeScript syntax; the index's parser flag there is only a warning
  // (it marks some valid files), and decides only for files tsc does not read.
  const warnings: Problem[] = [];
  for (const path of syntaxFiles) {
    const problem: Problem = {
      category: 'syntax',
      path,
      line: undefined,
      message: 'the index parser reports syntax errors in this file',
    };
    if (checked.ran && /\.(ts|tsx|mts|cts)$/.test(path)) warnings.push(problem);
    else problems.push(problem);
  }
  for (const row of quarantined) {
    problems.push({
      category: 'quarantined',
      path: row.path,
      line: undefined,
      message: row.message,
    });
  }
  if (!native.ok) {
    problems.push({
      category: 'native',
      path: 'crates/anvesa-napi',
      line: undefined,
      message: native.message,
    });
  }
  const health = new Map<number, Problem[]>();
  const fileHealth = new Map<string, Problem[]>();
  const addHealth = (node: number, problem: Problem) => {
    const list = health.get(node) ?? [];
    list.push(problem);
    health.set(node, list);
  };
  for (const problem of problems) {
    if (problem.category === 'native') {
      addHealth(nativeIndex, problem);
      continue;
    }
    const owner = holder(problem.path, problem.line);
    if (owner === problem.path) {
      const list = fileHealth.get(problem.path) ?? [];
      list.push(problem);
      fileHealth.set(problem.path, list);
    } else addHealth(nodeFor(owner), problem);
  }

  // The call graph: what each symbol (or file, for top-level code) calls.
  const { adjacency, unresolvedFrom, ambiguousFrom } = time('call graph', () => {
    const adjacency = new Map<string, Set<string>>();
    const unresolvedFrom = new Map<string, number>();
    const ambiguousFrom = new Map<string, number>();
    const guesses = new Map<string, EdgeRow[]>();
    const link = (from: string, to: string) => {
      const set = adjacency.get(from) ?? new Set<string>();
      set.add(to);
      adjacency.set(from, set);
    };
    for (const edge of edgeRows) {
      if (edge.kind === 'calls' || edge.kind === 'calls:native') link(edge.from_ref, edge.to_ref);
      else if (edge.kind === 'calls:unresolved') {
        unresolvedFrom.set(edge.from_ref, (unresolvedFrom.get(edge.from_ref) ?? 0) + 1);
      } else if (edge.kind === 'calls:name') {
        const key = `${edge.from_ref}\u0001${edge.lines ?? ''}`;
        const list = guesses.get(key) ?? [];
        list.push(edge);
        guesses.set(key, list);
      }
    }
    for (const group of guesses.values()) {
      const first = group[0];
      if (!first || policy === 'none') continue;
      if (policy === 'all' || group.length === 1) {
        for (const edge of group) link(edge.from_ref, edge.to_ref);
      } else ambiguousFrom.set(first.from_ref, (ambiguousFrom.get(first.from_ref) ?? 0) + 1);
    }
    return { adjacency, unresolvedFrom, ambiguousFrom };
  });

  // Rust: the native crate's calls into the other crates, matched by name.
  const rustLinks = time('rust links', () =>
    linkRust(
      symbolRows.filter((row) => row.path.startsWith('crates/') && row.kind === 'function'),
      edgeRows,
      policy,
    ),
  );
  // A function runs its local constants' initializers: `const found = await store.search(…)` is
  // indexed as `retrieve.found`, and the calls in it are that symbol's, so the function reaches it.
  for (const row of symbolRows) {
    if (row.kind !== 'variable') continue;
    const cut = row.id.lastIndexOf('.');
    const parent = cut > row.id.indexOf('#') ? row.id.slice(0, cut) : undefined;
    if (!parent || !indexOf.has(parent)) continue;
    const set = adjacency.get(parent) ?? new Set<string>();
    set.add(row.id);
    adjacency.set(parent, set);
  }

  // Every Rust call is now linked, ambiguous or a library's: none is left unresolved.
  for (const edge of edgeRows) {
    if (edge.source_path.startsWith('crates/')) unresolvedFrom.delete(edge.from_ref);
  }
  const taskLinks = asyncTaskLinks(
    root,
    symbolRows
      .filter((row) => row.path.startsWith('crates/') && row.kind === 'function')
      .map((row) => ({ ...row, start: row.start_line, end: row.end_line })),
  );
  for (const { from, to } of [...rustLinks.edges, ...taskLinks]) {
    const set = adjacency.get(from) ?? new Set<string>();
    set.add(to);
    adjacency.set(from, set);
  }
  for (const [from, count] of rustLinks.ambiguous) {
    ambiguousFrom.set(from, (ambiguousFrom.get(from) ?? 0) + count);
  }

  const isProjectRef = (ref: string): boolean => files.has(ref.split('#')[0] ?? '');
  const followable = (ref: string): boolean =>
    isProjectRef(ref) && !ref.startsWith('cli/src/cmd/shared/command.ts#defineCommand');

  /** Breadth first from `starts`, with how each node was first reached. */
  const reach = (starts: readonly string[]) => {
    const parent = new Map<string, string | undefined>();
    const queue: string[] = [];
    for (const start of starts) {
      if (!followable(start) || parent.has(start)) continue;
      parent.set(start, undefined);
      queue.push(start);
    }
    for (let at = 0; at < queue.length; at += 1) {
      const ref = queue[at] as string;
      const next = new Set(adjacency.get(ref) ?? []);
      // A class is reached through its constructor.
      const init = `${ref}.constructor`;
      if (indexOf.has(init)) next.add(init);
      for (const to of next) {
        if (!followable(to) || parent.has(to)) continue;
        parent.set(to, ref);
        queue.push(to);
      }
    }
    return { order: queue, parent };
  };

  // The command tree.
  const known = declaredOptions(root);
  const reads = time('options', () => optionReads(root, known));
  const readsByFile = new Map<string, OptionRead[]>();
  for (const read of reads) {
    const list = readsByFile.get(read.path) ?? [];
    list.push(read);
    readsByFile.set(read.path, list);
  }
  const commands = time('commands', () =>
    listTs(join(root, COMMANDS_DIR))
      .map((full) => readCommand(posix(relative(root, full)), readFileSync(full, 'utf8')))
      .filter((command) => command !== undefined)
      .sort((a, b) => a.id.localeCompare(b.id)),
  );

  const edgesBySource = new Map<string, EdgeRow[]>();
  for (const edge of edgeRows) {
    const list = edgesBySource.get(edge.source_path) ?? [];
    list.push(edge);
    edgesBySource.set(edge.source_path, list);
  }

  const tree: TreeNode[] = [{ id: 'cli', kind: 'root', label: 'anvesa', parent: undefined }];
  const leaves: Leaf[] = [];

  time('leaves', () => {
    for (const command of commands) {
      const branchList: (Branch | undefined)[] =
        command.branches.length > 0 ? [...command.branches] : [undefined];
      for (const word of command.words) {
        const commandId = `cmd:${word}`;
        tree.push({
          id: commandId,
          kind: 'command',
          label: word,
          parent: 'cli',
          path: command.path,
          line: command.lines[0],
          summary: command.summary,
        });
        for (const branch of branchList) {
          const leafBase = branch ? `${commandId}/${branch.label}` : commandId;
          let parentId = commandId;
          if (branch) {
            tree.push({
              id: `${leafBase}#sub`,
              kind: 'sub',
              label: branch.label,
              parent: commandId,
              path: command.path,
              line: branch.start > 0 ? branch.start : (command.dispatch?.[0] ?? command.lines[0]),
            });
            parentId = `${leafBase}#sub`;
          }
          leaves.push(buildLeaf(command, word, branch, leafBase, parentId));
        }
      }
    }
  });

  function inRanges(line: number, ranges: readonly (readonly [number, number])[]): boolean {
    return ranges.some(([from, to]) => line >= from && line <= to);
  }

  function buildLeaf(
    command: CommandDecl,
    word: string,
    branch: Branch | undefined,
    leafBase: string,
    parentId: string,
  ): Leaf {
    const others = command.branches.filter((other) => other !== branch);
    // A branch runs its own lines and the dispatcher's lines outside every branch.
    const own: [number, number][] = !branch
      ? [[1, Number.MAX_SAFE_INTEGER]]
      : branch.start < 0
        ? []
        : [[branch.start, branch.end]];
    const prelude = (line: number): boolean =>
      branch !== undefined &&
      command.dispatch !== undefined &&
      line >= command.dispatch[0] &&
      line <= command.dispatch[1] &&
      !others.some((other) => line >= other.start && line <= other.end);
    const runs = (line: number) => inRanges(line, own) || prelude(line);

    const starts = new Set<string>();
    let unresolved = 0;
    for (const edge of edgesBySource.get(command.path) ?? []) {
      // Calls from the module's own functions are reached through the call graph instead.
      if (edge.from_ref !== command.path && !(branch && edgeInDispatch(edge))) continue;
      const lines = edge.lines ? (JSON.parse(edge.lines) as number[]) : [];
      if (!lines.some(runs)) continue;
      if (edge.kind === 'calls:unresolved') unresolved += 1;
      else if (
        edge.kind === 'calls' ||
        edge.kind === 'calls:native' ||
        (edge.kind === 'calls:name' && policy !== 'none')
      ) {
        starts.add(edge.to_ref);
      }
    }
    function edgeInDispatch(edge: EdgeRow): boolean {
      const owner = indexOf.get(edge.from_ref);
      const info = owner === undefined ? undefined : symbols[owner];
      return (
        info !== undefined &&
        command.dispatch !== undefined &&
        info.line >= command.dispatch[0] &&
        info.line <= command.dispatch[1]
      );
    }

    const { order, parent } = reach([...starts]);
    const closure = new Set<number>();
    const entries = new Set<number>();
    const packages: Record<string, number> = {};
    const broken: Broken[] = [];
    let ambiguous = 0;
    for (const ref of order) {
      const node = nodeFor(ref);
      closure.add(node);
      const info = symbols[node] as SymbolInfo;
      packages[info.pkg] = (packages[info.pkg] ?? 0) + 1;
      unresolved += unresolvedFrom.get(ref) ?? 0;
      ambiguous += ambiguousFrom.get(ref) ?? 0;
      const from = parent.get(ref);
      if (info.pkg !== 'cli' && (from === undefined || packageOf(from) === 'cli'))
        entries.add(node);
      const found = [
        ...(health.get(node) ?? []),
        ...(fileHealth.get(info.path) ?? []),
        ...(info.kind === 'missing'
          ? [
              {
                category: 'dangling' as const,
                path: info.path,
                line: undefined,
                message: `calls ${info.name}, which ${info.path} does not define`,
              },
            ]
          : []),
      ];
      if (found.length === 0) continue;
      const chain: number[] = [];
      for (let at: string | undefined = ref; at !== undefined; at = parent.get(at)) {
        chain.unshift(nodeFor(at));
      }
      broken.push({ node, problems: found, chain });
    }

    // Every command but the version passes the native preflight before it runs.
    const needsNative = command.id !== 'agent:version';
    if (needsNative) {
      closure.add(nativeIndex);
      packages.native = (packages.native ?? 0) + 1;
      const nativeProblems = health.get(nativeIndex) ?? [];
      if (nativeProblems.length > 0) {
        broken.push({ node: nativeIndex, problems: nativeProblems, chain: [nativeIndex] });
      }
    }

    const frontier: number[] = [];
    for (const ref of order) {
      const pkg = packageOf(ref);
      if (pkg === 'cli' || CORE_PACKAGES.has(pkg)) continue;
      const onward = [...(adjacency.get(ref) ?? [])].filter(followable);
      if (onward.every((to) => CORE_PACKAGES.has(packageOf(to)) || packageOf(to) === 'cli')) {
        frontier.push(nodeFor(ref));
      }
    }

    // Problems in the command module itself, on the lines this branch runs.
    const local = [...(fileHealth.get(command.path) ?? []), ...problemsInFile(command.path)].filter(
      (problem) => problem.line === undefined || runs(problem.line),
    );

    const optionNames = new Set<string>();
    for (const read of readsByFile.get(command.path) ?? [])
      if (runs(read.line)) optionNames.add(read.option);
    for (const ref of order) {
      const info = symbols[nodeFor(ref)] as SymbolInfo;
      if (info.pkg !== 'cli') continue;
      const row = (byFile.get(info.path) ?? []).find((candidate) => candidate.id === ref);
      if (!row) continue;
      for (const read of readsByFile.get(info.path) ?? []) {
        if (read.line >= row.start_line && read.line <= row.end_line) optionNames.add(read.option);
      }
    }
    const optionsList = [...optionNames].sort();
    let previous = parentId;
    for (const option of optionsList) {
      const id = `${leafBase}#opt:${option}`;
      tree.push({ id, kind: 'option', label: `--${option}`, parent: previous });
      previous = id;
    }
    const leafId = `${leafBase}#ready`;
    tree.push({
      id: leafId,
      kind: 'ready',
      label: 'ready',
      parent: previous,
      path: command.path,
      line: branch && branch.start > 0 ? branch.start : (command.dispatch?.[0] ?? command.lines[0]),
    });

    // As the help writes them: `<symbol>` is required, `[dir]` optional.
    const fromHelp = [...command.name.matchAll(/<[^>]+>|\[[^\]]+\]/g)]
      .map((match) => match[0])
      .filter((want) => want !== '<subcommand>' && !(branch && want.includes('|')));
    // What the branch itself insists on is the contract; the help line is the fallback.
    const required = [
      ...new Map(
        command.needs.filter((need) => runs(need.line)).map((need) => [need.index, need]),
      ).values(),
    ]
      .sort((a, b) => a.index - b.index)
      .map((need) => `<${need.label}>`);
    const wants =
      required.length > 0
        ? [...required, ...fromHelp.filter((want) => want.startsWith('['))]
        : fromHelp;
    const argv = branch ? [word, branch.label] : [word];
    return {
      id: leafId,
      command: command.id,
      argv,
      wants,
      options: optionsList,
      path: command.path,
      lines: own.length > 0 && branch ? own : [command.dispatch ?? command.lines],
      entries: [...entries],
      closure: [...closure],
      frontier,
      packages,
      broken,
      local,
      unresolved,
      ambiguous,
      needsNative,
      closed: broken.length === 0 && local.length === 0,
    };
  }

  // The crossing into Rust: each `#[napi]` function a leaf reaches, and what it reaches.
  const napiExports = new Set(
    edgeRows.filter((edge) => edge.kind === 'calls:native').map((edge) => edge.to_ref),
  );
  const napi: NapiInfo[] = time('napi', () => {
    const reachedBy = new Map<number, number>();
    for (const leaf of leaves) {
      for (const node of leaf.closure) {
        if ((symbols[node] as SymbolInfo).path === NAPI_LIB) {
          reachedBy.set(node, (reachedBy.get(node) ?? 0) + 1);
        }
      }
    }
    const out: NapiInfo[] = [];
    for (const [node, count] of reachedBy) {
      const info = symbols[node] as SymbolInfo;
      if (!napiExports.has(info.id)) continue; // a helper of the crate, reached through an export
      const { order } = reach([info.id]);
      const crates = new Set<string>();
      const bad: number[] = [];
      for (const ref of order) {
        const at = nodeFor(ref);
        const reached = symbols[at] as SymbolInfo;
        const crate = reached.path.split('/')[1];
        if (crate && reached.path !== NAPI_LIB) crates.add(crate);
        const own = [...(health.get(at) ?? []), ...(fileHealth.get(reached.path) ?? [])];
        if (own.length > 0 || reached.kind === 'missing') bad.push(at);
      }
      out.push({ node, crates: [...crates].sort(), broken: bad, leaves: count });
    }
    return out.sort((a, b) =>
      (symbols[a.node] as SymbolInfo).name.localeCompare((symbols[b.node] as SymbolInfo).name),
    );
  });

  function problemsInFile(path: string): Problem[] {
    const out: Problem[] = [];
    for (const [node, list] of health) {
      if ((symbols[node] as SymbolInfo).path !== path) continue;
      out.push(...list);
    }
    return out;
  }

  return {
    generatedAt: new Date().toISOString(),
    root,
    policy,
    resolver,
    cargo,
    rust: { linked: rustLinks.edges.length, external: rustLinks.external, napi },
    timings,
    native,
    tsc: { ran: checked.ran, errors: checked.problems.length, message: checked.message },
    tree,
    leaves,
    symbols,
    problems,
    warnings,
  };
}

/** The innermost analysed symbol whose lines hold a stack frame's line, if one does. */
export function locate(analysis: Analysis, path: string, line: number): number | undefined {
  let best: number | undefined;
  let bestSpan = Number.MAX_SAFE_INTEGER;
  for (const [index, symbol] of analysis.symbols.entries()) {
    if (symbol.path !== path || symbol.line > line || symbol.end < line) continue;
    const span = symbol.end - symbol.line;
    if (span < bestSpan) {
      best = index;
      bestSpan = span;
    }
  }
  return best;
}

if (import.meta.main) {
  const root = process.argv[2] ?? join(import.meta.dir, '..', '..');
  const result = analyze({ root, log: (stage) => process.stderr.write(`${stage}…\n`) });
  const summary = {
    leaves: result.leaves.length,
    closed: result.leaves.filter((leaf) => leaf.closed).length,
    symbols: result.symbols.length,
    tsc: result.tsc,
    native: result.native,
    resolver: result.resolver,
    rust: result.rust,
    cargo: result.cargo.status,
    timings: result.timings,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
