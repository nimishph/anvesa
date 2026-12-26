import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ClonesJson,
  EmbedderUnavailableError,
  type FileStructure,
  NotIndexedError,
  type StructureFile,
  TargetError,
} from '@cntxt-labs/anvesa-retriever';
import { ASSETS } from './assets.ts';
import { buildDashboardUrl, ensureUiRunning, type LiveRetriever, startUiServer } from './server.ts';

interface ApiResponse {
  readonly success: boolean;
  /** Why there is no answer, when there is none. */
  readonly state?: string;
}

/** Past the token check: an answer, or a named reason there is none. */
const authorized = (body: ApiResponse): boolean => body.success || typeof body.state === 'string';

/** The status of a GET whose path is sent exactly as given. */
function rawStatus(port: number, path: string): Promise<number> {
  return new Promise((resolveStatus, rejectStatus) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let response = '';
    socket.on('data', (chunk) => {
      response += chunk.toString('latin1');
    });
    socket.on('end', () => resolveStatus(Number(response.split(' ')[1])));
    socket.on('error', rejectStatus);
  });
}

/** Holds a port, as another program would. */
async function occupy(port: number): Promise<() => Promise<void>> {
  const blocker = createServer();
  await new Promise<void>((done, fail) => {
    blocker.once('error', fail);
    blocker.listen(port, '127.0.0.1', done);
  });
  return () => new Promise((done) => blocker.close(() => done()));
}

/**
 * A project with nothing in it, and no models, for tests that are not about the index. Without a
 * root the server opens the index of the directory the tests run in and loads its encoder, which
 * is slow and depends on what this machine has indexed.
 */
const emptyRoot = mkdtempSync(join(tmpdir(), 'anvesa-ui-empty-'));
const emptyProject = { root: emptyRoot, models: join(emptyRoot, 'models') };
afterAll(() => rmSync(emptyRoot, { recursive: true, force: true }));

describe('anvesa-ui server', () => {
  test('buildDashboardUrl constructs target URLs with search parameters', () => {
    expect(buildDashboardUrl('http://localhost:3847')).toBe('http://localhost:3847');
    expect(
      buildDashboardUrl('http://localhost:3847', {
        q: 'authentication token',
        mode: 'fused',
        wql: '//class//method',
        symbol: 'Retriever.search',
      }),
    ).toBe(
      'http://localhost:3847/?q=authentication+token&mode=fused&wql=%2F%2Fclass%2F%2Fmethod&symbol=Retriever.search',
    );
  });

  test('ensureUiRunning starts or reuses running instance', async () => {
    const running = await ensureUiRunning({
      ...emptyProject,
      port: 3899,
      open: false,
      queryParams: { q: 'token' },
    });
    try {
      expect(running.port).toBe(3899);
      expect(running.url).toContain('q=token');

      // Second call reuses running instance
      const second = await ensureUiRunning({
        open: false,
        queryParams: { symbol: 'fuse' },
      });
      expect(second.port).toBe(3899);
      expect(second.url).toContain('symbol=fuse');
    } finally {
      await running.close();
    }
  });

  test('serves web assets and requires session token for JSON API endpoints', async () => {
    const instance = await startUiServer({ ...emptyProject, port: 3898, open: false });

    try {
      // Static assets are accessible without token
      const resIndex = await fetch('http://127.0.0.1:3898/');
      expect(resIndex.status).toBe(200);
      expect(resIndex.headers.get('content-type')).toContain('text/html');

      // API calls without token are rejected with 401
      const resUnauth = await fetch('http://127.0.0.1:3898/api/status');
      expect(resUnauth.status).toBe(401);

      // API calls with invalid token are rejected with 401
      const resBadToken = await fetch('http://127.0.0.1:3898/api/status', {
        headers: { 'X-Anvesa-Token': 'invalid-token' },
      });
      expect(resBadToken.status).toBe(401);

      // API calls with valid token in header succeed
      const resStatus = await fetch('http://127.0.0.1:3898/api/status', {
        headers: { 'X-Anvesa-Token': instance.token },
      });
      expect(resStatus.status).toBe(200);
      expect(authorized((await resStatus.json()) as ApiResponse)).toBe(true);

      // API calls with valid token in query param succeed
      const resSearch = await fetch(`http://127.0.0.1:3898/api/search?token=${instance.token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'parse' }),
      });
      expect(resSearch.status).toBe(200);
      expect(authorized((await resSearch.json()) as ApiResponse)).toBe(true);

      const resRoutes = await fetch(`http://127.0.0.1:3898/api/routes?token=${instance.token}`);
      expect(resRoutes.status).toBe(200);
      expect(authorized((await resRoutes.json()) as ApiResponse)).toBe(true);
    } finally {
      await instance.close();
    }
  });

  test('the Settings API reads the config, saves only from the dashboard, and names reindexes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvesa-ui-settings-'));
    mkdirSync(join(root, '.anvesa'), { recursive: true });
    const file = join(root, '.anvesa', 'config.json');
    writeFileSync(file, '{ "search": { "defaultLimit": 7 } }');
    const retriever = { close: async () => undefined } as unknown as LiveRetriever;
    const instance = await startUiServer({
      port: 3896,
      open: false,
      root,
      retriever,
      models: join(root, 'models'),
    });
    const base = 'http://127.0.0.1:3896/api/config';
    const json = { 'Content-Type': 'application/json' };
    try {
      const read = (await (
        await fetch(base, { headers: { 'X-Anvesa-Token': instance.token } })
      ).json()) as {
        success: boolean;
        revision: string;
        models: { id: string; family: string }[];
        channels: { name: string; builtin: boolean }[];
      };
      expect(read.success).toBe(true);
      expect(read.models.some((m) => m.family === 'anvesa-code')).toBe(true);
      expect(read.models.some((m) => m.id === 'gte-modernbert-base')).toBe(true);
      expect(read.channels.map((c) => c.name)).toEqual(['symbols', 'docs']);

      const body = JSON.stringify({
        revision: read.revision,
        edits: { model: 'gte-modernbert-base' },
      });
      // The token in the URL is enough to read; a change needs it in the header.
      const viaUrl = await fetch(`${base}?token=${instance.token}`, {
        method: 'PUT',
        headers: json,
        body,
      });
      expect(viaUrl.status).toBe(403);
      const otherSite = await fetch(base, {
        method: 'PUT',
        headers: { ...json, 'X-Anvesa-Token': instance.token, Origin: 'https://evil.example' },
        body,
      });
      expect(otherSite.status).toBe(403);
      const notJson = await fetch(base, {
        method: 'PUT',
        headers: { 'X-Anvesa-Token': instance.token, 'Content-Type': 'text/plain' },
        body,
      });
      expect(notJson.status).toBe(403);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ search: { defaultLimit: 7 } });

      const saved = await fetch(base, {
        method: 'PUT',
        headers: { ...json, 'X-Anvesa-Token': instance.token },
        body,
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        success: true,
        changed: ['model'],
        reindex: ['model'],
      });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
        search: { defaultLimit: 7 },
        model: 'gte-modernbert-base',
      });

      // The same revision again: the file moved on, so nothing is written.
      const stale = await fetch(base, {
        method: 'PUT',
        headers: { ...json, 'X-Anvesa-Token': instance.token },
        body: JSON.stringify({ revision: read.revision, edits: { fusionK: 10 } }),
      });
      expect(stale.status).toBe(400);
      expect(((await stale.json()) as { error: string }).error).toContain('changed since');
    } finally {
      await instance.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a live index that cannot answer names its state, never demo data', async () => {
    const failing = new EmbedderUnavailableError('the query is not structural (WQL)');
    const retriever = {
      close: async () => undefined,
      status: async () => ({}),
      search: async () => {
        throw failing;
      },
      neighbors: async () => {
        throw new TargetError('Retriever.search', 'names nothing in this index', []);
      },
    } as unknown as LiveRetriever;
    const instance = await startUiServer({ port: 3897, open: false, retriever });
    const headers = { 'X-Anvesa-Token': instance.token, 'Content-Type': 'application/json' };
    try {
      const search = await fetch('http://127.0.0.1:3897/api/search', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: 'retry failed quote' }),
      });
      const body = (await search.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ success: false, live: true, state: 'no-encoder' });
      expect(String(body.error)).toContain('No embedder is available');
      expect(body).not.toHaveProperty('fallback');

      const graph = await fetch(
        'http://127.0.0.1:3897/api/graph/neighbors?symbol=Retriever.search',
        { headers },
      );
      expect(await graph.json()).toMatchObject({ success: false, live: true, state: 'error' });

      // A request that names nothing is the caller's to fix, not an index failure.
      const nothing = await fetch('http://127.0.0.1:3897/api/graph/neighbors', { headers });
      expect(await nothing.json()).toMatchObject({ success: false, state: 'invalid' });
    } finally {
      await instance.close();
    }
  });

  test('a project with no index says so, and nothing answers with demo data', async () => {
    const notIndexed = new NotIndexedError('/project');
    const retriever = {
      close: async () => undefined,
      status: async () => ({ index: { files: 0 } }),
      routes: async () => {
        throw notIndexed;
      },
    } as unknown as LiveRetriever;
    const instance = await startUiServer({ port: 3894, open: false, retriever });
    try {
      const routes = await fetch(`http://127.0.0.1:3894/api/routes?token=${instance.token}`);
      // An index that opened with nothing in it is not indexed either.
      const status = await fetch(`http://127.0.0.1:3894/api/status?token=${instance.token}`);
      expect(await status.json()).toMatchObject({ success: false, state: 'not-indexed' });
      expect(await routes.json()).toMatchObject({
        success: false,
        live: false,
        state: 'not-indexed',
      });
    } finally {
      await instance.close();
    }
    for (const [path, script] of ASSETS) {
      if (!path.endsWith('.js')) continue;
      expect(readFileSync(script, 'utf8')).not.toContain('ANVESA_MOCK');
    }
    expect(ASSETS.has('/js/mock-data.js')).toBe(false);
  });

  test('rejects requests with invalid Host header and blocks path traversal', async () => {
    const instance = await startUiServer({ ...emptyProject, port: 3897, open: false });

    try {
      // Invalid Host header returns 403 Forbidden
      const resBadHost = await fetch('http://127.0.0.1:3897/', {
        headers: { Host: 'evil-site.com' },
      });
      expect(resBadHost.status).toBe(403);

      // HTTP clients normalise `..` away, so the request line is written by hand. Bun's parser
      // may refuse it (400) before the handler does (403); either way nothing is read.
      for (const path of ['/../package.json', '/%2e%2e/package.json', '/js/../../package.json']) {
        const status = await rawStatus(3897, path);
        expect([400, 403, 404]).toContain(status);
      }

      // Only the dashboard's own files are served
      expect(await rawStatus(3897, '/package.json')).toBe(404);
      expect(await rawStatus(3897, '/js/app.js')).toBe(200);

      // Non-existent static files with extensions return 404
      const resNotFound = await fetch('http://127.0.0.1:3897/nonexistent.js');
      expect(resNotFound.status).toBe(404);
    } finally {
      await instance.close();
    }
  });

  test('a port asked for that is taken is an error, and nothing is left running', async () => {
    const release = await occupy(3896);
    try {
      await expect(startUiServer({ ...emptyProject, port: 3896, open: false })).rejects.toThrow(
        /port/,
      );
      // The failed start did not register itself, so the next call starts afresh.
      const started = await ensureUiRunning({ ...emptyProject, port: 3895, open: false });
      try {
        expect(started.port).toBe(3895);
      } finally {
        await started.close();
      }
    } finally {
      await release();
    }
  });

  test('with no port asked for, a taken default falls back to a free port', async () => {
    const previous = process.env.ANVESA_PORT;
    delete process.env.ANVESA_PORT;
    // When something else already holds the default port, that is the case under test.
    const release = await occupy(3847).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EADDRINUSE') throw err;
      return undefined;
    });
    try {
      const instance = await startUiServer({ ...emptyProject, open: false });
      try {
        expect(instance.port).not.toBe(3847);
        expect(instance.port).toBeGreaterThan(0);
        const res = await fetch(`http://127.0.0.1:${instance.port}/api/status`, {
          headers: { 'X-Anvesa-Token': instance.token },
        });
        expect(res.status).toBe(200);
      } finally {
        await instance.close();
      }
    } finally {
      await release?.();
      if (previous !== undefined) process.env.ANVESA_PORT = previous;
    }
  });

  test('every dashboard script parses as a module', () => {
    // The browser scripts are outside lint and typecheck, so a syntax error would ship silently.
    const transpiler = new Bun.Transpiler({ loader: 'js' });
    const scripts = [...ASSETS].filter(([path]) => path.endsWith('.js'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, file] of scripts) {
      expect(() => transpiler.transformSync(readFileSync(file, 'utf8'))).not.toThrow();
    }
  });
});

describe('the Structure view API', () => {
  test('lists source files, walks one stage by stage, finds shared shapes, and reads nothing else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anvesa-ui-structure-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(
      join(root, 'src', 'a.js'),
      'export class Todo {\n  title = "";\n  get done() { return 1; }\n}\nexport const twice = (x) => { const y = x * 2; return y + 1; };\n',
    );
    writeFileSync(
      join(root, 'src', 'b.js'),
      'import { Todo } from "./a.js";\nexport const again = (n) => { const m = n * 3; return m + 4; };\nnew Todo();\n',
    );
    writeFileSync(join(root, 'notes.md'), '# not source\n');
    const retriever = { close: async () => undefined } as unknown as LiveRetriever;
    const instance = await startUiServer({ port: 3893, open: false, root, retriever });
    /** One answer of the Structure API: `T` when it succeeded, else a state saying why not. */
    const get = async <T = object>(path: string) =>
      (await (
        await fetch(`http://127.0.0.1:3893/api/structure/${path}`, {
          headers: { 'X-Anvesa-Token': instance.token },
        })
      ).json()) as { success: boolean; state?: string } & T;
    try {
      const files = await get<{ files: readonly StructureFile[] }>('files');
      expect(files.success).toBe(true);
      expect(files.files.map((f) => f.path)).toEqual(['src/a.js', 'src/b.js']);
      expect(files.files.every((f) => f.native)).toBe(true);

      const { file } = await get<{ file: FileStructure }>('file?path=src%2Fa.js');
      expect(file.language).toBe('javascript');
      expect(file.source).toContain('class Todo');
      expect(file.cst.nodes).toBeGreaterThan(file.stats.nodes);
      expect(file.kept.map((k) => k.kind)).toContain('class_declaration');
      const members = file.outline.children[0]?.children[0]?.children.map((child) => [
        child.tag,
        child.attrs.name,
      ]);
      expect(members).toEqual([
        ['property', 'Todo.title'],
        ['method', 'Todo.done'],
      ]);
      const facts = file.facts as { symbols: { name: string }[] };
      expect(facts.symbols.map((s) => s.name)).toContain('twice');

      const clones = await get<ClonesJson>('clones');
      expect(clones.files).toBe(2);
      expect(clones.groups.map((g) => g.occurrences.map((o) => o.path))).toEqual([
        ['src/a.js', 'src/b.js'],
      ]);
      expect(clones.skipped).toEqual([]);

      // Only files the walk offers: not docs, not paths outside the project, not missing ones.
      for (const path of ['notes.md', '../outside.js', 'src/missing.js']) {
        const refused = await get(`file?path=${encodeURIComponent(path)}`);
        expect(refused.success).toBe(false);
        expect(refused.state).toBe('invalid');
      }
      expect((await get('file')).state).toBe('invalid');
    } finally {
      await instance.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
