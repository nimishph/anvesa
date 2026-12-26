/**
 * Calls resolved by the TypeScript checker itself, in place of the index's name matching.
 *
 * Every call and `new` in the project's TypeScript (and every function passed as an argument) is
 * resolved to the declaration it really names, through imports, re-exports, destructured dynamic
 * imports and interfaces. Both ends are then named by the index symbol that holds them, so the
 * edges drop into the same graph the index builds. Two kinds of call need more than the checker:
 *
 * - a call through an interface method goes to every class that implements the interface;
 * - a call on a native binding interface (`Rust…Binding`) goes to the `#[napi]` function of the
 *   same name, in snake case, in the native crate: the crossing into Rust.
 *
 * The same program's diagnostics are the type errors, so tsc does not have to run again.
 */
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

export interface CheckedEdge {
  readonly from_ref: string;
  readonly to_ref: string;
  readonly kind: 'calls' | 'calls:unresolved' | 'calls:native';
  readonly lines: string;
  readonly source_path: string;
}

export interface CheckedProblem {
  readonly path: string;
  readonly line: number | undefined;
  readonly message: string;
}

export interface CheckerResult {
  readonly edges: readonly CheckedEdge[];
  readonly typeErrors: readonly CheckedProblem[];
  readonly files: number;
  /** Calls through an interface no project class implements. */
  readonly interfaceOnly: number;
}

/** Where a native binding's methods are exported from. */
export const NAPI_LIB = 'crates/anvesa-napi/src/lib.rs';
const BINDING = /^Rust\w*Binding$/;

let previous: ts.Program | undefined;

const snake = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export function checkerCalls(
  root: string,
  holder: (path: string, line: number) => string,
): CheckerResult {
  const configPath = join(root, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  // Reusing the last program lets the checker skip the files that did not change (live mode).
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    ...(previous ? { oldProgram: previous } : {}),
  });
  previous = program;
  const checker = program.getTypeChecker();
  const rel = (file: string): string => relative(root, file).split(sep).join('/');
  const inProject = (file: string): boolean => {
    const path = rel(file);
    return !path.startsWith('..') && !path.includes('node_modules/') && !file.endsWith('.d.ts');
  };
  const walked = (file: ts.SourceFile): boolean =>
    inProject(file.fileName) &&
    !/\.test\.tsx?$/.test(file.fileName) &&
    !rel(file.fileName).startsWith('tooling/');
  const lineOf = (node: ts.Node): number => {
    const file = node.getSourceFile();
    return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  };

  // The type errors, as tsc reports them.
  const typeErrors: CheckedProblem[] = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    const message = `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    if (!d.file || d.start === undefined) {
      typeErrors.push({ path: 'tsconfig.json', line: undefined, message });
      continue;
    }
    typeErrors.push({
      path: rel(d.file.fileName),
      line: d.file.getLineAndCharacterOfPosition(d.start).line + 1,
      message,
    });
  }

  const sources = program.getSourceFiles().filter(walked);

  // Which classes implement which interface, by the interface's declaration.
  const implementers = new Map<ts.Declaration, ts.ClassLikeDeclaration[]>();
  for (const file of sources) {
    const visit = (node: ts.Node): void => {
      if (ts.isClassLike(node)) {
        for (const clause of node.heritageClauses ?? []) {
          for (const type of clause.types) {
            let symbol = checker.getSymbolAtLocation(type.expression);
            if (symbol && symbol.flags & ts.SymbolFlags.Alias)
              symbol = checker.getAliasedSymbol(symbol);
            for (const decl of symbol?.declarations ?? []) {
              const list = implementers.get(decl) ?? [];
              list.push(node);
              implementers.set(decl, list);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  /** The declaration a call's callee (or a passed function) names. */
  const declOf = (at: ts.Node): ts.Declaration | undefined => {
    let symbol = checker.getSymbolAtLocation(at);
    if (!symbol) return undefined;
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
    // `const { run } = await import('./x.ts')`, or a function parameter: the binding names the
    // function only through its type, so follow its call signature to where it is declared.
    if (decl && (ts.isBindingElement(decl) || ts.isParameter(decl))) {
      const signature = checker.getTypeAtLocation(at).getCallSignatures()[0];
      const target = signature?.declaration;
      return target && !ts.isJSDocSignature(target) ? (target as ts.Declaration) : undefined;
    }
    return decl;
  };

  const isFunctionish = (decl: ts.Declaration): boolean =>
    ts.isFunctionLike(decl) ||
    ts.isClassLike(decl) ||
    ((ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl)) &&
      decl.initializer !== undefined &&
      (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)));

  const declLine = (decl: ts.Declaration): number => {
    const name = (decl as { name?: ts.Node }).name;
    return lineOf(name ?? decl);
  };

  const edges: CheckedEdge[] = [];
  let interfaceOnly = 0;
  for (const file of sources) {
    const path = rel(file.fileName);
    const add = (from: number, to: string, kind: CheckedEdge['kind']) => {
      edges.push({
        from_ref: holder(path, from),
        to_ref: to,
        kind,
        lines: `[${from}]`,
        source_path: path,
      });
    };
    const consider = (callee: ts.Node, at: number, isCall: boolean, depth = 0): void => {
      const decl = declOf(callee);
      // `const extract = binding?.extractNative; extract(…)`: a local bound to a property or to
      // another name stands for what that names.
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && depth < 4) {
        let init: ts.Expression = decl.initializer;
        while (
          ts.isParenthesizedExpression(init) ||
          ts.isNonNullExpression(init) ||
          ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init)
        ) {
          init = init.expression;
        }
        if (
          ts.isBinaryExpression(init) &&
          init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ) {
          init = init.left;
        }
        if (ts.isPropertyAccessExpression(init) || ts.isIdentifier(init)) {
          consider(ts.isIdentifier(init) ? init : init.name, at, isCall, depth + 1);
          return;
        }
      }
      if (!isCall && decl && !isFunctionish(decl)) return; // a value passed along, not a function
      if (!decl) {
        if (isCall) add(at, callee.getText(file), 'calls:unresolved');
        return;
      }
      const target = decl.getSourceFile();
      if (!inProject(target.fileName)) return; // a library or the platform: not ours to follow
      const targetPath = rel(target.fileName);
      // A method declared on an interface: native binding, or whoever implements it.
      const owner = decl.parent;
      if (
        (ts.isMethodSignature(decl) || ts.isPropertySignature(decl)) &&
        owner &&
        ts.isInterfaceDeclaration(owner)
      ) {
        const member = decl.name.getText(target);
        if (BINDING.test(owner.name.text)) {
          add(at, `${NAPI_LIB}#${snake(member)}`, 'calls:native');
          return;
        }
        const classes = implementers.get(owner) ?? [];
        let found = false;
        for (const cls of classes) {
          const impl = cls.members.find((m) => m.name?.getText() === member);
          if (!impl) continue;
          found = true;
          add(at, holder(rel(cls.getSourceFile().fileName), declLine(impl)), 'calls');
        }
        if (!found && isCall) interfaceOnly += 1;
        return;
      }
      const to = holder(targetPath, declLine(decl));
      if (to === targetPath) return; // not a symbol of the index (a local closure, a type)
      add(at, to, 'calls');
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression;
        const at = lineOf(node);
        consider(ts.isPropertyAccessExpression(callee) ? callee.name : callee, at, true);
        for (const arg of node.arguments ?? []) {
          if (ts.isIdentifier(arg)) consider(arg, at, false);
          else if (ts.isPropertyAccessExpression(arg)) consider(arg.name, at, false);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { edges, typeErrors, files: sources.length, interfaceOnly };
}
