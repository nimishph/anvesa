import { CodeLensError, InvalidArgumentError } from '@cntxt-labs/anvesa-core';
import {
  StoreClosedError,
  StoreOpenError,
  StoreOperationError,
  StoreSchemaError,
} from '../errors.ts';
import {
  Database,
  nativeFailure,
  SQLiteError,
  type SQLQueryBindings,
  type Statement,
} from './native.ts';

export interface StoreOptions {
  /**
   * How long a statement waits for another connection's lock before failing. Defaults to
   * `DEFAULT_BUSY_TIMEOUT_MS`; `0` means it does not wait, so a locked database fails at once with
   * a `StoreOperationError` saying so, instead of stalling for a time nobody chose.
   */
  readonly busyTimeoutMs?: number;
  /** Open an existing index for reading only. It is never migrated or created. */
  readonly readonly?: boolean;
}

/** The in-memory database name SQLite understands. Nothing touches the disk. */
export const MEMORY_DATABASE = ':memory:';

/**
 * How long a statement waits for another connection's lock when the caller names no timeout.
 * Two anvesa processes on one index — a manual index while a session's reindex fires, two
 * terminals — meet at the write lock, and a bounded wait is what makes that a queue rather than a
 * failure. Long enough to outlast an ordinary statement, short enough that a wedged process is
 * reported rather than waited on forever.
 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/** How long grouped writes wait before they are committed together; see `beginGroup`. */
export const DEFAULT_GROUP_FLUSH_MS = 250;

/**
 * A copy of an index taken before it was changed, and what to do with it. The copy is a whole
 * index, not a record of what the upgrade did: putting it back puts the index back.
 */
export interface StoreBackup {
  /** The index that was copied. */
  readonly path: string;
  /** The copy: the index exactly as it was at `from`. */
  readonly backupPath: string;
  /** The schema version the index was at when the copy was taken. */
  readonly from: number;
  /** The schema version it was brought to. */
  readonly to: number;
  /** The one command that puts the copy back over the index. */
  readonly restore: string;
}

/**
 * One open index database. It owns the connection and the rules for using it: pragmas, migrations,
 * transactions, and turning every failure into a typed error that names the operation.
 */
export class StoreDatabase {
  readonly path: string;
  readonly #db: Database;
  readonly #backup: StoreBackup | undefined;
  readonly #onClose = new Set<() => void>();
  #group:
    | {
        readonly flushMs: number;
        /** Set while the group's transaction is open: it commits when this fires. */
        timer: ReturnType<typeof setTimeout> | undefined;
        /** A commit the timer could not make, raised by the next write or by `endGroup`. */
        failure: unknown;
      }
    | undefined;
  #closed = false;

  private constructor(path: string, db: Database, backup: StoreBackup | undefined) {
    this.path = path;
    this.#db = db;
    this.#backup = backup;
  }

  static open(path: string, options: StoreOptions = {}): StoreDatabase {
    if (
      options.busyTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.busyTimeoutMs) || options.busyTimeoutMs < 0)
    ) {
      throw new InvalidArgumentError(
        'busyTimeoutMs',
        'a non-negative whole number of milliseconds',
        options.busyTimeoutMs,
      );
    }
    let db: Database;
    try {
      db = Database.open(path, {
        readonly: options.readonly === true,
        busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
      });
    } catch (failure) {
      throw openFailure(path, failure);
    }
    const backup = db.backup;
    return new StoreDatabase(path, db, backup === undefined ? undefined : { ...backup });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /**
   * The copy taken before this open changed the index, or `undefined` when it had nothing to
   * change: a new file, an index already at this version, or a database in memory. The copy is
   * named after the version the index was at, so it is clear which upgrade it belongs to.
   */
  get backup(): StoreBackup | undefined {
    return this.#backup;
  }

  /** The schema version the database is at. */
  get schemaVersion(): number {
    return this.#db.schemaVersion;
  }

  /** The connection, for the store classes in this package. Throws once closed. */
  connection(operation: string): Database {
    if (this.#closed) throw new StoreClosedError(operation);
    return this.#db;
  }

  /** Run `work`, reporting any failure as a `StoreOperationError` for `operation`. */
  guard<T>(operation: string, work: (db: Database) => T): T {
    const db = this.connection(operation);
    try {
      return work(db);
    } catch (failure) {
      throw asStoreError(operation, failure);
    }
  }

  /**
   * Run `work` in one transaction: everything it writes lands together or not at all. The write
   * lock is taken up front, so two writers meet at the start instead of deadlocking midway.
   * Transactions nest.
   */
  transaction<T>(operation: string, work: (db: Database) => T): T {
    const db = this.connection(operation);
    this.#openGroupTransaction(db);
    let result: T;
    try {
      result = db.transaction(() => work(db)).immediate();
    } catch (failure) {
      throw asStoreError(operation, failure);
    }
    return result;
  }

  /**
   * Let the small transactions that follow reach the disk together: while writes are grouped, the
   * first one opens a transaction that the rest join as savepoints (each still lands whole or not
   * at all), and it is committed `flushMs` after it opened, by a timer, whether or not anything
   * else is written. A commit rewrites every index page a write touched, so on an index with many
   * small files most of the time went to commits. Until {@link endGroup}.
   *
   * The write lock is held only from a grouped write until that timer, never while nothing is
   * written, so another process's writer waits at most about `flushMs` longer than it did. A crash
   * loses what was written since the last commit, which an index run that was cut short redoes.
   * Nothing happens when a group is already open.
   */
  beginGroup(flushMs = DEFAULT_GROUP_FLUSH_MS): void {
    this.connection('group writes');
    if (this.#group) return;
    this.#group = { flushMs, timer: undefined, failure: undefined };
  }

  /** Commit what the group holds and stop grouping. */
  endGroup(): void {
    const group = this.#group;
    if (!group) return;
    this.#group = undefined;
    if (group.timer !== undefined) clearTimeout(group.timer);
    if (group.failure !== undefined) throw group.failure;
    if (group.timer === undefined) return;
    try {
      this.connection('commit grouped writes').exec('COMMIT');
    } catch (failure) {
      throw asStoreError('commit grouped writes', failure);
    }
  }

  /** Whether writes are being grouped, so some may not yet be visible to other connections. */
  get grouping(): boolean {
    return this.#group !== undefined;
  }

  /** Open the group's transaction for the first write since the last commit, and time its commit. */
  #openGroupTransaction(db: Database): void {
    const group = this.#group;
    if (!group) return;
    if (group.failure !== undefined) {
      // The timer could not commit; nothing grouped since then can be trusted to land.
      this.#group = undefined;
      throw group.failure;
    }
    if (group.timer !== undefined || db.inTransaction) return;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (failure) {
      throw asStoreError('group writes', failure);
    }
    // Statements run to completion between awaits, so when the timer fires the only transaction
    // open on this connection is the group's own.
    const timer = setTimeout(() => {
      group.timer = undefined;
      if (this.#group !== group || this.#closed) return;
      try {
        db.exec('COMMIT');
      } catch (failure) {
        group.failure = asStoreError('commit grouped writes', failure);
      }
    }, group.flushMs);
    // A pending commit must not keep the process alive; closing commits it anyway.
    timer.unref?.();
    group.timer = timer;
  }

  /** Run `release` when this database closes, to let go of what was opened alongside it. */
  onClose(release: () => void): void {
    if (this.#closed) release();
    else this.#onClose.add(release);
  }

  /**
   * Close the connection. It is strict: a statement still running would leave the file locked, so
   * that is an error to see rather than a handle to leak.
   */
  close(): void {
    if (this.#closed) return;
    // What a group holds was written by transactions that each completed: keep it. The connection
    // is closed even if that fails, and the failure is reported after.
    let unsaved: unknown;
    try {
      this.endGroup();
    } catch (failure) {
      unsaved = failure;
    }
    this.#closed = true;
    for (const release of this.#onClose) release();
    this.#onClose.clear();
    try {
      this.#db.close();
    } catch (failure) {
      throw asStoreError('close the database', failure);
    }
    if (unsaved !== undefined) throw unsaved;
  }
}

/** The statement for `sql` on this connection. The connection prepares each SQL text once. */
export function statement(db: Database, sql: string): Statement {
  return db.prepare(sql);
}

/** The first row of a query, or `null`. */
export function getRow(db: Database, sql: string, ...params: SQLQueryBindings[]): unknown {
  return db.prepare(sql).get(...params);
}

/** Every row of a query. */
export function allRows(db: Database, sql: string, ...params: SQLQueryBindings[]): unknown[] {
  return db.prepare(sql).all(...params);
}

function asStoreError(operation: string, failure: unknown): CodeLensError {
  if (failure instanceof CodeLensError) return failure;
  const code = (failure as { code?: unknown } | null)?.code;
  return new StoreOperationError(
    operation,
    typeof code === 'string' && code.startsWith('SQLITE_') ? code : undefined,
    { cause: failure },
  );
}

/** Why the native side could not open the index, as the store's own typed error. */
function openFailure(path: string, failure: unknown): CodeLensError {
  if (failure instanceof CodeLensError) return failure;
  const parsed = nativeFailure(failure);
  if (!parsed) return new StoreOpenError(path, { cause: failure });
  const cause = (reported: { code: string | null; message: string } | null) =>
    reported === null
      ? {}
      : { cause: new SQLiteError(reported.message, reported.code ?? undefined) };
  const hint = (text: string | null) => (text === null ? {} : { hint: text });
  switch (parsed.kind) {
    case 'open':
      return new StoreOpenError(parsed.path, {
        ...cause(parsed.cause),
        ...hint(parsed.hint),
        context: contextOf(parsed.context),
      });
    case 'schema':
      return new StoreSchemaError(parsed.path, parsed.problem, {
        ...cause(parsed.cause),
        ...hint(parsed.hint),
        context: contextOf(parsed.context),
      });
    case 'operation':
      return new StoreOperationError(parsed.operation, parsed.cause.code ?? undefined, {
        ...cause(parsed.cause),
      });
    default:
      return new StoreOpenError(path, { cause: failure });
  }
}

/** The native side's context, with the numbers it carries as text turned back into numbers. */
function contextOf(context: Record<string, string>): Record<string, unknown> {
  const numeric = new Set(['version', 'from', 'to']);
  return Object.fromEntries(
    Object.entries(context).map(([key, value]) => [
      key,
      numeric.has(key) && /^\d+$/.test(value) ? Number(value) : value,
    ]),
  );
}
