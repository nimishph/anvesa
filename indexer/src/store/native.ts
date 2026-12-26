/**
 * The index database's connection, in Rust (`crates/anvesa-store`, through `anvesa-napi`). Rust
 * opens the file, sets it up (WAL, busy timeout, foreign keys), applies the schema's migrations
 * and takes the copy before an upgrade; this module gives the store classes the small part of a
 * SQLite driver they use, so their statements run on that connection. Nothing here needs Bun.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { rustDenseBindingCandidates } from '@cntxt-labs/anvesa-dense';
import { StoreClosedError, StoreOpenError, StoreOperationError } from '../errors.ts';

/** A value a statement can bind: as SQLite stores it. */
export type SQLQueryBindings = string | number | boolean | null | undefined | Uint8Array;

interface NativeRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
}

interface NativeBackup {
  readonly path: string;
  readonly backupPath: string;
  readonly from: number;
  readonly to: number;
  readonly restore: string;
}

interface NativeMigration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
  readonly vacuumIf?: string | null;
}

/**
 * A result set as the native side sends it: the rows as one JSON text, with each blob's place
 * `null` and its bytes in `blobs`; `spans` is four numbers per blob (row, column, start, end).
 */
interface NativeRows {
  readonly json: string;
  readonly columns: readonly string[];
  readonly blobs?: Uint8Array | null;
  readonly spans?: Uint32Array | null;
}

/**
 * The rows of a result set, each blob put back as a `Uint8Array`. The blobs of one result share
 * one buffer, so a blob is a view: read it through its `byteOffset`, as every caller already does.
 */
function decode<Row extends Record<string, unknown> | unknown[]>(rows: NativeRows): Row[] {
  const decoded = JSON.parse(rows.json) as Row[];
  const { blobs, spans, columns } = rows;
  if (!blobs || !spans) return decoded;
  for (let at = 0; at < spans.length; at += 4) {
    const row = decoded[spans[at] as number] as Record<string | number, unknown>;
    const column = spans[at + 1] as number;
    const bytes = blobs.subarray(spans[at + 2] as number, spans[at + 3] as number);
    if (Array.isArray(row)) row[column] = bytes;
    else row[columns[column] as string] = bytes;
  }
  return decoded;
}

/**
 * One indexed file and its facts, as `anvesa-store`'s `write_file` takes them: every value already in
 * the form its column holds (a call's receiver name, an import's bindings as JSON text).
 */
export interface FileWrite {
  readonly path: string;
  readonly language: string;
  readonly packageRoot: string | null;
  readonly repo: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly contentHash: string;
  readonly hasSyntaxErrors: boolean;
  readonly importsSupported: boolean;
  readonly unnamedCalls: number;
  readonly computedImports: number;
  readonly symbols: readonly {
    readonly id: string;
    readonly name: string;
    readonly baseName: string;
    readonly kind: string;
    readonly parentId: string | null;
    readonly exported: boolean | null;
    readonly startLine: number;
    readonly endLine: number;
    readonly signature: string | null;
    readonly params: string | null;
    readonly doc: string | null;
    readonly aliasOf: string | null;
  }[];
  readonly calls: readonly {
    readonly from: string | null;
    readonly name: string;
    readonly receiverKind: string | null;
    readonly receiverName: string | null;
    readonly kind: string;
    readonly line: number;
  }[];
  readonly imports: readonly {
    readonly specifier: string;
    readonly kind: string;
    readonly relative: boolean;
    readonly typeOnly: boolean;
    readonly bindings: string;
    readonly line: number;
  }[];
  readonly exports: readonly {
    readonly name: string;
    readonly local: string;
    readonly line: number;
  }[];
  readonly types: readonly {
    readonly scope: string;
    readonly name: string;
    readonly type: string;
    readonly origin: string;
  }[];
  readonly wexpr: { readonly formatVersion: number; readonly text: string } | null;
}

/** An edge as `write_edges` takes it: `lines` already JSON text. */
export interface EdgeWrite {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly confidence: string;
  readonly lines: string | null;
}

/** A corpus record as `write_corpus_records` takes it: `attrs` already JSON text. */
export interface CorpusRecordWrite {
  readonly corpus: string;
  readonly id: string;
  readonly path: string;
  readonly attrs: string;
  readonly text: string | null;
}

/**
 * A source's cards as `write_source` takes them, without the vectors, which travel as bytes: card
 * `i`'s vector is `dims` floats from `i * dims`. `newDims` is set when this write fixes the
 * channel and model's dimensions. Each card and quarantine entry is JSON text.
 */
export interface SourceWrite {
  readonly channel: string;
  readonly path: string;
  readonly model: string;
  readonly contentHash: string;
  readonly transformerVersion: string;
  readonly dims: number;
  readonly newDims: number | null;
  readonly cards: readonly { readonly id: string; readonly group: string; readonly card: string }[];
  readonly quarantined: readonly string[];
}

interface NativeConnection {
  readonly backup: NativeBackup | null;
  readonly schemaVersion: number;
  readonly inTransaction: boolean;
  readonly isClosed: boolean;
  exec(sql: string): void;
  run(sql: string, params: readonly SQLQueryBindings[]): NativeRunResult;
  get(sql: string, params: readonly SQLQueryBindings[]): NativeRows;
  all(sql: string, params: readonly SQLQueryBindings[]): NativeRows;
  values(sql: string, params: readonly SQLQueryBindings[]): NativeRows;
  writeFile(file: string): void;
  clearFile(path: string): boolean;
  writeEdges(sourcePath: string, edges: string): void;
  writeCorpusRecords(records: string): void;
  writeSource(source: string, vectors: Uint8Array): void;
  each(
    sql: string,
    params: readonly SQLQueryBindings[],
    visit: (rows: NativeRows) => boolean,
  ): void;
  close(): void;
}

interface NativeStoreBinding {
  readonly NativeStoreDatabase: {
    open(path: string, readonly?: boolean, busyTimeoutMs?: number): NativeConnection;
  };
  storeMigrations(): NativeMigration[];
  storeSchemaVersion(): number;
}

const require = createRequire(import.meta.url);
let binding: NativeStoreBinding | undefined;

/**
 * The native addon. The store has no other implementation, so a missing addon is an error that
 * says how to build it, not a slower path.
 */
function native(): NativeStoreBinding {
  if (binding) return binding;
  // What each addon found was wrong with it: built for another platform, or older than the store.
  const rejected: { path: string; reason: string }[] = [];
  for (const candidate of rustDenseBindingCandidates()) {
    if (!existsSync(candidate)) continue;
    let loaded: Partial<NativeStoreBinding>;
    try {
      loaded = require(candidate) as Partial<NativeStoreBinding>;
    } catch (failure) {
      rejected.push({ path: candidate, reason: String(failure) });
      continue;
    }
    if (typeof loaded.NativeStoreDatabase?.open !== 'function') {
      rejected.push({ path: candidate, reason: 'it has no store' });
      continue;
    }
    binding = loaded as NativeStoreBinding;
    return binding;
  }
  throw new StoreOpenError('(native store)', {
    hint:
      rejected.length === 0
        ? 'The anvesa_napi native addon was not found. Build it with: bun run native:build'
        : `No anvesa_napi addon could be used (${rejected.map((r) => `${r.path}: ${r.reason}`).join('; ')}). Rebuild it with: bun run native:build`,
    context: { rejected },
  });
}

/** One step of the schema, as `crates/anvesa-store/migrations` holds it. */
export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
  /** Rewrite the file after this migration when this query returns a row. */
  readonly vacuumIf?: string;
}

/** The schema's migrations, in order. */
export function storeMigrations(): readonly Migration[] {
  return native()
    .storeMigrations()
    .map(({ version, description, sql, vacuumIf }) => ({
      version,
      description,
      sql,
      ...(vacuumIf ? { vacuumIf } : {}),
    }));
}

/** The schema version a fully migrated index is at. */
export function storeSchemaVersion(): number {
  return native().storeSchemaVersion();
}

/** What the native side threw, parsed from its JSON message. */
type NativeFailure =
  | { kind: 'sqlite'; code: string | null; message: string }
  | { kind: 'parameter'; index: number; message: string }
  | { kind: 'closed' }
  | {
      kind: 'open';
      path: string;
      hint: string | null;
      context: Record<string, string>;
      cause: { code: string | null; message: string } | null;
    }
  | {
      kind: 'schema';
      path: string;
      problem: string;
      hint: string | null;
      context: Record<string, string>;
      cause: { code: string | null; message: string } | null;
    }
  | { kind: 'operation'; operation: string; cause: { code: string | null; message: string } };

export function nativeFailure(failure: unknown): NativeFailure | undefined {
  if (!(failure instanceof Error) || !failure.message.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(failure.message) as { kind?: unknown };
    return typeof parsed.kind === 'string' ? (parsed as NativeFailure) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A failure from SQLite, as Bun's SQLite driver reported one: an `Error` whose `code` is SQLite's result
 * code (`SQLITE_BUSY`) and whose message is SQLite's own.
 */
export class SQLiteError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.name = 'SQLiteError';
    this.code = code;
  }
}

/** Run `call` on the connection, turning what it throws into the error a caller can act on. */
function call<T>(work: () => T): T {
  try {
    return work();
  } catch (failure) {
    const parsed = nativeFailure(failure);
    if (!parsed) throw failure;
    switch (parsed.kind) {
      case 'sqlite':
        throw new SQLiteError(parsed.message, parsed.code ?? undefined);
      case 'parameter':
        throw new SQLiteError(
          `parameter ${parsed.index + 1}: ${parsed.message}`,
          'SQLITE_MISMATCH',
        );
      case 'closed':
        throw new StoreClosedError('use the database');
      case 'operation':
        throw new StoreOperationError(parsed.operation, parsed.cause.code ?? undefined, {
          cause: new SQLiteError(parsed.cause.message, parsed.cause.code ?? undefined),
        });
      default:
        throw failure;
    }
  }
}

/** A prepared statement. The connection keeps one prepared copy of each SQL text until it closes. */
export class Statement {
  readonly #connection: NativeConnection;
  readonly sql: string;

  constructor(connection: NativeConnection, sql: string) {
    this.#connection = connection;
    this.sql = sql;
  }

  /** Run it, discarding any rows, and say how many rows it changed. */
  run(...params: SQLQueryBindings[]): NativeRunResult {
    return call(() => this.#connection.run(this.sql, params));
  }

  /** The first row, or `null`. */
  get(...params: SQLQueryBindings[]): unknown {
    return call(() => decode(this.#connection.get(this.sql, params))[0] ?? null);
  }

  /** Every row, as objects keyed by column name. */
  all(...params: SQLQueryBindings[]): unknown[] {
    return call(() => decode(this.#connection.all(this.sql, params)));
  }

  /** Every row, as arrays of values in column order. */
  values(...params: SQLQueryBindings[]): unknown[][] {
    return call(() => decode<unknown[]>(this.#connection.values(this.sql, params)));
  }

  /**
   * Call `visit` with every row, in order. The rows are read a batch at a time, so a scan of a
   * large table never holds all of it. What `visit` throws ends the read and is thrown from here.
   */
  forEach(params: readonly SQLQueryBindings[], visit: (row: unknown) => void): void {
    // Carried out past the native frames rather than thrown through them.
    let stopped: { readonly thrown: unknown } | undefined;
    call(() =>
      this.#connection.each(this.sql, params, (rows) => {
        try {
          for (const row of decode(rows)) visit(row);
          return true;
        } catch (thrown) {
          stopped = { thrown };
          return false;
        }
      }),
    );
    if (stopped) throw stopped.thrown;
  }

  finalize(): void {
    // Nothing to do: the connection finalises its statements when it closes.
  }
}

/** A function that runs its work in a transaction, and the forms that choose the lock it takes. */
export interface Transaction<T> {
  (): T;
  deferred(): T;
  immediate(): T;
  exclusive(): T;
}

/** An open index database: the connection the store classes run their statements on. */
export class Database {
  readonly #connection: NativeConnection;
  /** One `Statement` per SQL text, as the connection keeps one prepared copy of each. */
  readonly #statements = new Map<string, Statement>();
  #savepoints = 0;

  private constructor(connection: NativeConnection) {
    this.#connection = connection;
  }

  /**
   * Open, and unless `readonly` create and migrate, the index at `path`. A failure to open is a
   * `StoreOpenError` or a `StoreSchemaError`'s inputs, which `StoreDatabase.open` turns into one.
   */
  static open(
    path: string,
    options: { readonly?: boolean; busyTimeoutMs?: number } = {},
  ): Database {
    return new Database(
      native().NativeStoreDatabase.open(path, options.readonly, options.busyTimeoutMs),
    );
  }

  /** The copy taken before this open upgraded the index, if it took one. */
  get backup(): NativeBackup | undefined {
    return this.#connection.backup ?? undefined;
  }

  get schemaVersion(): number {
    return call(() => this.#connection.schemaVersion);
  }

  get inTransaction(): boolean {
    return call(() => this.#connection.inTransaction);
  }

  /** Run every statement in `sql`, binding nothing. */
  exec(sql: string): void {
    call(() => this.#connection.exec(sql));
  }

  /** Replace one file's rows in one call into Rust. Run it inside a transaction. */
  writeFile(file: FileWrite): void {
    call(() => this.#connection.writeFile(JSON.stringify(file)));
  }

  /** Remove everything held for `path`, indexed or quarantined; says whether anything was. */
  clearFile(path: string): boolean {
    return call(() => this.#connection.clearFile(path));
  }

  /** Replace the edges found in `sourcePath`, in one call into Rust. Run it inside a transaction. */
  writeEdges(sourcePath: string, edges: readonly EdgeWrite[]): void {
    call(() => this.#connection.writeEdges(sourcePath, JSON.stringify(edges)));
  }

  /** Insert or update corpus records, keyed by corpus and id, in one call into Rust. */
  writeCorpusRecords(records: readonly CorpusRecordWrite[]): void {
    call(() => this.#connection.writeCorpusRecords(JSON.stringify(records)));
  }

  /** Replace a source's cards and their vectors in one call into Rust. Run it inside a transaction. */
  writeSource(source: SourceWrite, vectors: Uint8Array): void {
    call(() => this.#connection.writeSource(JSON.stringify(source), vectors));
  }

  prepare(sql: string): Statement {
    let prepared = this.#statements.get(sql);
    if (!prepared) {
      prepared = new Statement(this.#connection, sql);
      this.#statements.set(sql, prepared);
    }
    return prepared;
  }

  query(sql: string): Statement {
    return this.prepare(sql);
  }

  /**
   * `work` as a function that runs it in one transaction: it lands whole or not at all. Inside
   * another transaction it runs as a savepoint, so it can fail alone.
   */
  transaction<T>(work: () => T): Transaction<T> {
    const run = (begin: string): T => {
      if (this.inTransaction) {
        const name = `anvesa_${++this.#savepoints}`;
        this.exec(`SAVEPOINT ${name}`);
        try {
          const result = work();
          this.exec(`RELEASE ${name}`);
          return result;
        } catch (failure) {
          this.exec(`ROLLBACK TO ${name}`);
          this.exec(`RELEASE ${name}`);
          throw failure;
        } finally {
          this.#savepoints -= 1;
        }
      }
      this.exec(begin);
      try {
        const result = work();
        this.exec('COMMIT');
        return result;
      } catch (failure) {
        if (this.inTransaction) this.exec('ROLLBACK');
        throw failure;
      }
    };
    const transaction = (() => run('BEGIN')) as Transaction<T>;
    transaction.deferred = () => run('BEGIN DEFERRED');
    transaction.immediate = () => run('BEGIN IMMEDIATE');
    transaction.exclusive = () => run('BEGIN EXCLUSIVE');
    return transaction;
  }

  get isClosed(): boolean {
    return this.#connection.isClosed;
  }

  /** Close the connection, finalising every statement it prepared. */
  close(): void {
    call(() => this.#connection.close());
  }
}
