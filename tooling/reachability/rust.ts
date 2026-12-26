/**
 * The Rust side of the graph: the native crate's calls into the other crates, and the compiler's
 * errors.
 *
 * The index knows every Rust `fn` and what each one calls, but names a call into another crate
 * only by its bare name (`normalize_simd`, from `anvesa_core::vector::normalize_simd`). Those are
 * matched here to the function of that name, nearest first: the same file, then the same crate,
 * then any crate. A name that still matches several is a guess, followed as the policy says.
 *
 * `cargo check -p anvesa-napi` gives the compiler's errors, which break the functions they land in.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export interface RustSymbol {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface RustCall {
  readonly from_ref: string;
  readonly to_ref: string;
  readonly kind: string;
  readonly lines: string | null;
  readonly source_path: string;
}

export interface RustLinks {
  readonly edges: { from: string; to: string }[];
  /** Calls by name that match several functions, by the caller. */
  readonly ambiguous: Map<string, number>;
  /** Calls that match no function of the project: the standard library, a dependency, a macro. */
  readonly external: number;
}

const crateOf = (path: string): string => path.split('/')[1] ?? '';

/**
 * Method names of the standard library and the common traits. A call by one of these names is
 * nearly always a method on a std type (`v.push(x)`, `a.cmp(b)`), so it is matched only to a
 * function of the same file, never across files.
 */
const STD_NAMES = new Set(
  (
    'new default from into clone push pop insert remove get get_mut iter iter_mut into_iter len ' +
    'is_empty contains map and_then ok_or ok_or_else unwrap unwrap_or unwrap_or_else expect cmp ' +
    'partial_cmp eq ne hash fmt to_string to_owned as_ref as_mut borrow collect extend clear sort ' +
    'sort_by sort_unstable_by dedup retain truncate reserve with_capacity entry or_insert ' +
    'or_insert_with keys values drain join split trim parse write read flush next take skip ' +
    'filter filter_map flat_map fold any all find position min max sum count rev zip chain ' +
    'enumerate last first starts_with ends_with replace lock send recv build finish close open'
  ).split(' '),
);

export function linkRust(
  symbols: readonly RustSymbol[],
  calls: readonly RustCall[],
  policy: 'unique' | 'all' | 'none',
): RustLinks {
  const byName = new Map<string, RustSymbol[]>();
  for (const symbol of symbols) {
    const list = byName.get(symbol.name) ?? [];
    list.push(symbol);
    byName.set(symbol.name, list);
  }
  const pathOf = new Map(symbols.map((symbol) => [symbol.id, symbol.path]));
  const edges: { from: string; to: string }[] = [];
  const ambiguous = new Map<string, number>();
  let external = 0;
  for (const call of calls) {
    if (call.kind !== 'calls:unresolved' || !call.source_path.startsWith('crates/')) continue;
    const name = call.to_ref.split('::').pop() ?? call.to_ref;
    const from = call.from_ref;
    const fromPath = pathOf.get(from) ?? call.source_path;
    const candidates = (byName.get(name) ?? []).filter((symbol) => symbol.id !== from);
    if (candidates.length === 0) {
      external += 1;
      continue;
    }
    const sameFile = candidates.filter((symbol) => symbol.path === fromPath);
    const sameCrate = candidates.filter((symbol) => crateOf(symbol.path) === crateOf(fromPath));
    const tier = STD_NAMES.has(name)
      ? sameFile
      : sameFile.length > 0
        ? sameFile
        : sameCrate.length > 0
          ? sameCrate
          : candidates;
    if (tier.length === 0) {
      external += 1;
      continue;
    }
    if (tier.length === 1 || policy === 'all') {
      for (const symbol of tier) edges.push({ from, to: symbol.id });
    } else ambiguous.set(from, (ambiguous.get(from) ?? 0) + 1);
  }
  return { edges, ambiguous, external };
}

export interface CargoResult {
  readonly status: 'ok' | 'errors' | 'unavailable' | 'not-run';
  readonly message: string;
  readonly errors: { path: string; line: number; message: string }[];
}

/**
 * The PATH for cargo. On Windows the gnullvm toolchain links build scripts with llvm-mingw; a
 * winget install of it may not be on the PATH this process started with.
 */
function cargoPath(): string {
  const path = process.env.PATH ?? '';
  if (process.platform !== 'win32') return path;
  const packages = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(packages)) return path;
  const extra: string[] = [];
  for (const pkg of readdirSync(packages)) {
    if (!pkg.startsWith('MartinStorsjo.LLVM-MinGW')) continue;
    for (const inner of readdirSync(join(packages, pkg))) {
      const bin = join(packages, pkg, inner, 'bin');
      if (existsSync(bin)) extra.push(bin);
    }
  }
  return [...extra, path].join(delimiter);
}

export function cargoCheck(root: string): CargoResult {
  let run: ReturnType<typeof Bun.spawnSync>;
  try {
    run = Bun.spawnSync(
      ['cargo', 'check', '-p', 'anvesa-napi', '--message-format=json', '--quiet'],
      {
        cwd: root,
        env: { ...process.env, PATH: cargoPath() },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 600_000,
      },
    );
  } catch (cause) {
    return { status: 'unavailable', message: `cargo did not start: ${String(cause)}`, errors: [] };
  }
  const errors: CargoResult['errors'] = [];
  for (const line of (run.stdout?.toString() ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let message: {
      reason?: string;
      message?: {
        level?: string;
        message?: string;
        spans?: { file_name: string; line_start: number; is_primary: boolean }[];
      };
    };
    try {
      message = JSON.parse(line);
    } catch {
      continue; // cargo also prints lines that are not its messages
    }
    if (message.reason !== 'compiler-message' || message.message?.level !== 'error') continue;
    const span = message.message.spans?.find((s) => s.is_primary) ?? message.message.spans?.[0];
    if (!span) continue;
    errors.push({
      path: span.file_name.replaceAll('\\', '/'),
      line: span.line_start,
      message: `rustc: ${message.message.message ?? 'error'}`,
    });
  }
  if (run.exitCode === 0) return { status: 'ok', message: 'cargo check passed', errors };
  if (errors.length > 0) {
    return { status: 'errors', message: `${errors.length} Rust compile errors`, errors };
  }
  const stderr = (run.stderr?.toString() ?? '').trim();
  return {
    status: 'unavailable',
    message: `cargo check failed without compiler errors: ${stderr.split('\n').filter(Boolean).pop() ?? ''}`,
    errors,
  };
}

/**
 * `AsyncTask::new(Work { … })` in a function: the work happens later, in the `compute` (and
 * `resolve`) of `impl Task for Work`, which no call names. Links the function to those.
 */
export function asyncTaskLinks(
  root: string,
  symbols: readonly (RustSymbol & { start: number; end: number })[],
): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  const byFile = new Map<string, (RustSymbol & { start: number; end: number })[]>();
  for (const symbol of symbols) {
    const list = byFile.get(symbol.path) ?? [];
    list.push(symbol);
    byFile.set(symbol.path, list);
  }
  for (const [path, list] of byFile) {
    let text: string;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch {
      continue; // a file the index knows but the disk no longer has
    }
    if (!text.includes('AsyncTask::new')) continue;
    const lines = text.split(/\r?\n/);
    // Where each `impl … Task for Name {` block runs.
    const impls = new Map<string, [number, number]>();
    for (const [at, line] of lines.entries()) {
      const match = /^\s*impl\b.*\bTask\s+for\s+(\w+)/.exec(line);
      if (!match?.[1]) continue;
      let depth = 0;
      let end = at;
      for (let i = at; i < lines.length; i += 1) {
        for (const ch of lines[i] ?? '') {
          if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        if (depth === 0 && i > at) {
          end = i;
          break;
        }
      }
      impls.set(match[1], [at + 1, end + 1]);
    }
    for (const fn of list) {
      const body = lines.slice(fn.start - 1, fn.end).join('\n');
      for (const match of body.matchAll(/AsyncTask::new\(\s*(\w+)\s*[{(]/g)) {
        const range = match[1] ? impls.get(match[1]) : undefined;
        if (!range) continue;
        for (const member of list) {
          if (member.start >= range[0] && member.end <= range[1])
            out.push({ from: fn.id, to: member.id });
        }
      }
    }
  }
  return out;
}
