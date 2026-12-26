/**
 * Serves the reachability graph: the static analysis on demand, and single leaves run for real.
 *
 *   bun run reach                  (http://localhost:4477, this machine only)
 *   bun run reach -- --port 5000
 *   bun run reach -- --lan         (also on the local network, behind a token)
 *
 * The API runs anvesa commands on this machine, so on the network every request must carry the
 * token printed at start (the page takes it from the URL once and keeps it); requests from this
 * machine itself need none.
 *
 * POST /api/recompute re-indexes the project without embeddings (unless asked not to) and rebuilds
 * the graph: calls resolved by the TypeScript checker (or the index), crossed into the Rust crates,
 * with `cargo check` when asked. POST /api/live {on} watches the sources and rebuilds on every
 * change; GET /api/events streams the progress and each new graph to the page. POST /api/run runs one leaf through the real CLI in a fresh copy of the
 * fixture project (or, for read-only commands, this project) and maps its failure, if any, onto
 * the graph.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, type FSWatcher, mkdtempSync, rmSync, watch } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { InvalidArgumentError } from '@cntxt-labs/anvesa-core';
import { type Analysis, analyze, type GuessPolicy, locate, type Resolver } from './analyze.ts';
import { REPORT_MARK, type TraceReport } from './trace-leaf.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
const PAGE = join(import.meta.dir, 'page');
const FIXTURE = join(import.meta.dir, 'fixture');
const CLI = join(ROOT, 'cli', 'src', 'bin.ts');
const TRACER = join(import.meta.dir, 'trace-leaf.ts');
/** How long one leaf may run before it counts as not returning. */
const RUN_TIMEOUT_MS = 120_000;
/** Output kept per stream, from the end: the tail is where a failure is reported. */
const OUTPUT_KEEP = 12_000;

const portFlag = process.argv.indexOf('--port');
const PORT = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : 4477;
const LAN = process.argv.includes('--lan');
const TOKEN = randomBytes(18).toString('base64url');

const isLoopback = (address: string | undefined): boolean =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

function tokenMatches(given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A request from another machine must present the token, as a header or in the query. One from this
 * machine need not, if it comes from this page: any website open in a browser here can also send
 * requests to localhost, so another origin, or a foreign name pointed at this address, needs it too.
 */
function allowed(request: Request, address: string | undefined): boolean {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  const samePage = origin === null || origin === url.origin;
  const localName = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (isLoopback(address) && localName && samePage) return true;
  return tokenMatches(request.headers.get('x-reach-token') ?? url.searchParams.get('token'));
}

/** Runs never touch the person's usage record, telemetry or the network. */
const RUN_ENV = {
  ...process.env,
  ANVESA_NO_USAGE: '1',
  ANVESA_TELEMETRY: '0',
  ANVESA_NO_NETWORK: '1',
};

interface Settings {
  policy: GuessPolicy;
  resolver: Resolver;
  cargo: boolean;
}

interface State {
  busy: boolean;
  stage: string;
  error: string | undefined;
  analysis: Analysis | undefined;
  log: string[];
  settings: Settings;
  live: boolean;
  /** Files changed since the last live rebuild began. */
  changed: string[];
}

const state: State = {
  busy: false,
  stage: 'idle',
  error: undefined,
  analysis: undefined,
  log: [],
  settings: { policy: 'unique', resolver: 'checker', cargo: false },
  live: false,
  changed: [],
};

// Server-sent events: every open page hears each stage and each new graph.
type Sink = ReadableStreamDefaultController<Uint8Array>;
const sinks = new Set<Sink>();
const encoder = new TextEncoder();
const publicState = () => ({
  busy: state.busy,
  stage: state.stage,
  error: state.error,
  log: state.log,
  generatedAt: state.analysis?.generatedAt,
  settings: state.settings,
  live: state.live,
  changed: state.changed,
});
function broadcast(event: string, data: unknown): void {
  const bytes = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const sink of sinks) {
    try {
      sink.enqueue(bytes);
    } catch {
      sinks.delete(sink); // the page went away
    }
  }
}

const note = (line: string) => {
  state.stage = line;
  state.log.push(`${new Date().toISOString().replace(/.*T/, '').replace('Z', '')}  ${line}`);
  broadcast('state', publicState());
};

function tail(text: string): { text: string; omitted: number } {
  const omitted = Math.max(0, text.length - OUTPUT_KEEP);
  return { text: omitted > 0 ? text.slice(omitted) : text, omitted };
}

async function spawn(argv: string[], cwd: string, timeoutMs: number) {
  const child = Bun.spawn(argv, { cwd, env: RUN_ENV, stdout: 'pipe', stderr: 'pipe' });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { stdout, stderr, exit, timedOut };
}

async function recompute(reindex: boolean, settings: Settings = state.settings): Promise<void> {
  if (state.busy) return;
  state.settings = settings;
  state.busy = true;
  state.error = undefined;
  state.log = [];
  try {
    if (reindex) {
      note('re-indexing the project (no embeddings)');
      const run = await spawn(
        [process.execPath, CLI, 'index', '--no-embed', '--no-network', '--root', ROOT],
        ROOT,
        600_000,
      );
      const summary = run.stdout.trim().split('\n').filter(Boolean).pop() ?? '';
      note(`index exited ${run.exit}${run.timedOut ? ' (timed out)' : ''}: ${summary}`);
      if (run.exit !== 0) note(tail(run.stderr).text.trim());
    }
    // analyze() runs synchronously; let the stage reach the page first.
    await Bun.sleep(10);
    state.analysis = analyze({
      root: ROOT,
      policy: settings.policy,
      resolver: settings.resolver,
      cargo: settings.cargo,
      log: (stage) => note(stage),
    });
    const closed = state.analysis.leaves.filter((leaf) => leaf.closed).length;
    note(`done: ${closed} of ${state.analysis.leaves.length} leaves close back to the CLI`);
    broadcast('graph', { generatedAt: state.analysis.generatedAt });
  } catch (failure) {
    state.error = failure instanceof Error ? (failure.stack ?? failure.message) : String(failure);
    note(`failed: ${state.error.split('\n')[0]}`);
  } finally {
    state.busy = false;
    broadcast('state', publicState());
    if (state.live && state.changed.length > 0) scheduleLive();
  }
}

// Live mode: a change to a source file re-indexes (incrementally, no embeddings) and rebuilds.
const WATCHED = [
  'cli',
  'core',
  'syntax',
  'structural',
  'dense',
  'indexer',
  'retriever',
  'ui',
  'crates',
];
const SOURCE = /\.(ts|tsx|rs|json)$/;
const IGNORED = /(^|[\\/])(node_modules|target|dist|\.anvesa|fixture)([\\/]|$)/;
let watchers: FSWatcher[] = [];
let liveTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleLive(): void {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => {
    if (state.busy) return; // the run in flight reschedules when it ends
    const changed = state.changed;
    state.changed = [];
    note(`live: ${changed.length} file(s) changed, last ${changed.at(-1) ?? ''}`);
    // cargo check runs again only if Rust changed.
    const rust = changed.some((path) => path.endsWith('.rs'));
    void recompute(true, { ...state.settings, cargo: state.settings.cargo && rust });
  }, 1200);
}

function setLive(on: boolean): void {
  for (const watcher of watchers) watcher.close();
  watchers = [];
  state.live = on;
  if (on) {
    for (const dir of WATCHED) {
      const full = join(ROOT, dir);
      if (!existsSync(full)) continue;
      watchers.push(
        watch(full, { recursive: true }, (_event, file) => {
          if (!file) return;
          const path = `${dir}/${String(file).replaceAll('\\', '/')}`;
          if (!SOURCE.test(path) || IGNORED.test(path)) return;
          if (!state.changed.includes(path)) state.changed.push(path);
          broadcast('state', publicState());
          scheduleLive();
        }),
      );
    }
  }
  broadcast('state', publicState());
}

/** Commands that write to the project they run in; they only ever run in the fixture copy. */
const WRITES = new Set([
  'init',
  'index',
  'channel',
  'grammar',
  'mapping',
  'model',
  'fragments',
  'skill',
  'telemetry',
  'issue',
  'ui',
  'mcp',
]);

interface RunRequest {
  readonly argv: readonly string[];
  readonly where?: 'fixture' | 'project';
}

/**
 * An anvesa error: a subclass with a code in the house format. A raw `Error`, a `TypeError` or a
 * system error (`ENOENT`) escaping a command is not one: that is code that broke, not a refusal.
 */
function isTyped(name: string, code: string | undefined): boolean {
  return code !== undefined && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(code) && name !== 'Error';
}

async function runLeaf(request: RunRequest) {
  const argv = request.argv.map(String);
  const word = argv[0];
  if (!word) throw new InvalidArgumentError('argv', 'a command and its arguments', argv);
  const where = request.where ?? 'fixture';
  if (where === 'project' && WRITES.has(word)) {
    throw new InvalidArgumentError('where', `the fixture for "${word}", which writes`, where);
  }
  let root = ROOT;
  let scratch: string | undefined;
  const steps: { argv: string[]; exit: number; ms: number }[] = [];
  try {
    if (where === 'fixture') {
      scratch = mkdtempSync(join(tmpdir(), 'anvesa-reach-'));
      cpSync(FIXTURE, scratch, { recursive: true });
      root = scratch;
      // Everything but init and index needs an index to read.
      if (word !== 'init' && word !== 'index') {
        const setup = ['index', '--no-embed', '--no-network', '--root', root];
        const started = performance.now();
        const run = await spawn([process.execPath, CLI, ...setup], root, RUN_TIMEOUT_MS);
        steps.push({ argv: setup, exit: run.exit, ms: Math.round(performance.now() - started) });
      }
    }
    const full = [...argv, '--root', root, '--no-network'];
    const run = await spawn([process.execPath, TRACER, ...full], root, RUN_TIMEOUT_MS);
    const at = run.stdout.lastIndexOf(REPORT_MARK);
    const report: TraceReport | undefined =
      at >= 0
        ? (JSON.parse(run.stdout.slice(at + REPORT_MARK.length).trim()) as TraceReport)
        : undefined;
    const stdout = at >= 0 ? run.stdout.slice(0, at) : run.stdout;
    const code = /\(([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\)\s*$/.exec(run.stderr.trim())?.[1];
    const analysis = state.analysis;
    const frames = (report?.failures ?? []).flatMap((failure) =>
      failure.frames
        .filter((frame) => frame.file !== TRACER)
        .map((frame) => {
          const path = frame.file.startsWith(ROOT)
            ? relative(ROOT, frame.file).split(sep).join('/')
            : undefined;
          return {
            ...frame,
            path,
            node: analysis && path ? locate(analysis, path, frame.line) : undefined,
          };
        }),
    );
    const exit = report?.exit ?? run.exit;
    const first = report?.failures[0];
    const outcome = run.timedOut
      ? 'broken'
      : exit === 0
        ? 'returned'
        : first
          ? isTyped(first.name, first.code)
            ? 'handled'
            : 'broken'
          : code
            ? 'handled'
            : 'broken';
    return {
      argv: full,
      where,
      steps,
      exit: report?.exit ?? run.exit,
      outcome,
      // The return reached the CLI: it finished, or failed with an error the CLI reported.
      returned: outcome !== 'broken',
      timedOut: run.timedOut,
      ms: report?.ms,
      code: report?.failures[0]?.code ?? code,
      failures: report?.failures ?? [],
      frames,
      stdout: tail(stdout),
      stderr: tail(run.stderr),
    };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const server = Bun.serve({
  port: PORT,
  hostname: LAN ? '0.0.0.0' : '127.0.0.1',
  idleTimeout: 255,
  async fetch(request, served) {
    const url = new URL(request.url);
    // The page itself is not secret; the API, which runs commands, is.
    if (url.pathname.startsWith('/api/') && !allowed(request, served.requestIP(request)?.address)) {
      return new Response(
        'This page needs the token printed when the server started: open the URL with ?token=…',
        {
          status: 401,
        },
      );
    }
    if (url.pathname === '/api/state') return json(publicState());
    if (url.pathname === '/api/events') {
      let mine: Sink | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          mine = controller;
          sinks.add(controller);
          controller.enqueue(
            encoder.encode(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`),
          );
        },
        cancel() {
          if (mine) sinks.delete(mine);
        },
      });
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      });
    }
    if (url.pathname === '/api/live' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { on?: boolean };
      setLive(body.on === true);
      return json({ live: state.live });
    }
    if (url.pathname === '/api/graph') {
      return state.analysis ? json(state.analysis) : json({ error: 'not computed yet' }, 404);
    }
    if (url.pathname === '/api/recompute' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        reindex?: boolean;
        policy?: GuessPolicy;
        resolver?: Resolver;
        cargo?: boolean;
      };
      void recompute(body.reindex !== false, {
        policy: body.policy ?? state.settings.policy,
        resolver: body.resolver ?? state.settings.resolver,
        cargo: body.cargo ?? state.settings.cargo,
      });
      return json({ started: true }, 202);
    }
    if (url.pathname === '/api/run' && request.method === 'POST') {
      try {
        return json(await runLeaf((await request.json()) as RunRequest));
      } catch (failure) {
        return json({ error: failure instanceof Error ? failure.message : String(failure) }, 400);
      }
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = join(PAGE, name);
    if (!file.startsWith(PAGE) || !existsSync(file))
      return new Response('not found', { status: 404 });
    const type = TYPES[name.slice(name.lastIndexOf('.'))] ?? 'application/octet-stream';
    return new Response(Bun.file(file), { headers: { 'content-type': type } });
  },
});

process.stdout.write(`reachability graph: http://localhost:${server.port}\n`);
if (LAN) {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry?.address);
  for (const address of addresses) {
    process.stdout.write(`on the network:     http://${address}:${server.port}/?token=${TOKEN}\n`);
  }
  process.stdout.write(
    'anyone with that URL can run anvesa commands on this machine; stop the server to revoke it\n',
  );
}
// Keeps the event streams open through the server's idle timeout.
setInterval(() => broadcast('ping', {}), 30_000);
// The first graph comes from the index as it is; Recompute refreshes the index too.
void recompute(false);
