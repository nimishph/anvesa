//! Opening an index database: the connection's settings, WAL, the schema's migrations and the copy
//! taken before an upgrade. Everything that decides what an index file looks like is here; the
//! statements that read and write its rows run on the connection this gives back.

use crate::schema::{MIGRATIONS, SCHEMA_VERSION};
use rusqlite::{Batch, Connection, ErrorCode, OpenFlags};
use std::fmt;
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::Duration;

/// The in-memory database name SQLite understands. Nothing touches the disk.
pub const MEMORY_DATABASE: &str = ":memory:";

/// How long a statement waits for another connection's lock when the caller names no timeout.
/// Two anvesa processes on one index meet at the write lock, and a bounded wait is what makes that
/// a queue rather than a failure.
pub const DEFAULT_BUSY_TIMEOUT_MS: u32 = 5000;

/// How long to wait between asks for WAL. Long enough for the other process to finish writing.
const WAL_RETRY_MS: u64 = 25;

/// How many times to re-ask for WAL before believing the lock is not coming. SQLite's busy
/// timeout does not cover this switch, so it gets its own retries, adding up to the same budget.
const WAL_ATTEMPTS: u32 = DEFAULT_BUSY_TIMEOUT_MS.div_ceil(WAL_RETRY_MS as u32);

/// How many times a migration step retries after losing a duplicate-object race, and how long it
/// waits between attempts. Each retry re-enters a fresh, locked transaction; see [`migrate`].
const DUPLICATE_OBJECT_ATTEMPTS: u32 = 8;
const DUPLICATE_OBJECT_RETRY_MS: u64 = 20;

/// What a copy of an index is called, followed by the version it was taken at.
const BACKUP_SUFFIX: &str = ".backup-v";

/// How to open an index database.
#[derive(Debug, Clone, Copy, Default)]
pub struct OpenOptions {
    /// Open an existing index for reading only. It is never migrated or created.
    pub readonly: bool,
    /// How long a statement waits for another connection's lock. `None` is
    /// [`DEFAULT_BUSY_TIMEOUT_MS`]; `Some(0)` does not wait.
    pub busy_timeout_ms: Option<u32>,
}

/// A copy of an index taken before it was changed. Putting it back puts the index back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreBackup {
    /// The index that was copied.
    pub path: String,
    /// The copy: the index exactly as it was at `from`.
    pub backup_path: String,
    /// The schema version the index was at when the copy was taken.
    pub from: u32,
    /// The schema version it was brought to.
    pub to: u32,
    /// The one command that puts the copy back over the index.
    pub restore: String,
}

/// What went wrong opening or using an index database. Each kind matches one of the TypeScript
/// store's errors, which the bindings rebuild from it.
#[derive(Debug, Clone, PartialEq)]
pub enum DatabaseError {
    /// The file could not be opened or created.
    Open {
        path: String,
        hint: Option<String>,
        context: Vec<(String, String)>,
        cause: Option<SqliteFailure>,
    },
    /// The file is not an index this version can use.
    Schema {
        path: String,
        problem: String,
        hint: Option<String>,
        context: Vec<(String, String)>,
        cause: Option<SqliteFailure>,
    },
    /// A statement failed.
    Operation {
        operation: String,
        cause: SqliteFailure,
    },
}

/// SQLite's own report of a failure: its result code name (`SQLITE_BUSY`) and message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteFailure {
    pub code: Option<String>,
    pub message: String,
}

impl fmt::Display for DatabaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DatabaseError::Open { path, cause, .. } => {
                write!(f, "Cannot open index database {path}")?;
                if let Some(cause) = cause {
                    write!(f, ": {}", cause.message)?;
                }
                Ok(())
            }
            DatabaseError::Schema { path, problem, .. } => {
                write!(f, "Index database {path} cannot be used: {problem}")
            }
            DatabaseError::Operation { operation, cause } => {
                write!(f, "Index database failed to {operation}: {}", cause.message)
            }
        }
    }
}

impl std::error::Error for DatabaseError {}

impl From<&rusqlite::Error> for SqliteFailure {
    fn from(failure: &rusqlite::Error) -> Self {
        SqliteFailure {
            code: sqlite_code(failure),
            message: failure.to_string(),
        }
    }
}

/// The name of SQLite's primary result code for a failure, as SQLite's own headers spell it.
pub fn sqlite_code(failure: &rusqlite::Error) -> Option<String> {
    let rusqlite::Error::SqliteFailure(error, _) = failure else {
        return None;
    };
    let name = match error.extended_code & 0xff {
        1 => "ERROR",
        2 => "INTERNAL",
        3 => "PERM",
        4 => "ABORT",
        5 => "BUSY",
        6 => "LOCKED",
        7 => "NOMEM",
        8 => "READONLY",
        9 => "INTERRUPT",
        10 => "IOERR",
        11 => "CORRUPT",
        12 => "NOTFOUND",
        13 => "FULL",
        14 => "CANTOPEN",
        15 => "PROTOCOL",
        16 => "EMPTY",
        17 => "SCHEMA",
        18 => "TOOBIG",
        19 => "CONSTRAINT",
        20 => "MISMATCH",
        21 => "MISUSE",
        22 => "NOLFS",
        23 => "AUTH",
        24 => "FORMAT",
        25 => "RANGE",
        26 => "NOTADB",
        _ => return None,
    };
    Some(format!("SQLITE_{name}"))
}

/// Whether `failure` is another connection holding the file, rather than anything being wrong.
pub fn is_locked(failure: &rusqlite::Error) -> bool {
    matches!(
        failure.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy) | Some(ErrorCode::DatabaseLocked)
    )
}

/// Whether `failure` is SQLite refusing to (re)create an object that is already there.
fn is_duplicate_object(failure: &rusqlite::Error) -> bool {
    failure
        .to_string()
        .to_lowercase()
        .contains("already exists")
}

/// An open index database, at the current schema.
pub struct StoreDatabase {
    path: String,
    conn: Connection,
    backup: Option<StoreBackup>,
}

impl StoreDatabase {
    /// Open (and, unless read-only, create and migrate) the index database at `path`.
    pub fn open(path: &str, options: OpenOptions) -> Result<Self, DatabaseError> {
        let readonly = options.readonly;
        let open_failed = |failure: &rusqlite::Error| DatabaseError::Open {
            path: path.to_string(),
            hint: None,
            context: Vec::new(),
            cause: Some(failure.into()),
        };
        if path != MEMORY_DATABASE && !readonly {
            if let Some(parent) = Path::new(path).parent() {
                create_dir_idempotent(parent).map_err(|failure| DatabaseError::Open {
                    path: path.to_string(),
                    hint: None,
                    context: Vec::new(),
                    cause: Some(SqliteFailure {
                        code: None,
                        message: failure.to_string(),
                    }),
                })?;
            }
        }
        let conn = if path == MEMORY_DATABASE {
            Connection::open_in_memory()
        } else if readonly {
            Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
        } else {
            Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_CREATE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
        }
        .map_err(|failure| open_failed(&failure))?;

        // Statements are prepared once per SQL text and kept until close; see `exec_cached`.
        conn.set_prepared_statement_cache_capacity(256);
        let settled = (|| -> Result<Option<StoreBackup>, DatabaseError> {
            let busy = options.busy_timeout_ms.unwrap_or(DEFAULT_BUSY_TIMEOUT_MS);
            conn.execute_batch("PRAGMA foreign_keys = ON")
                .map_err(|failure| open_failed(&failure))?;
            conn.busy_timeout(Duration::from_millis(u64::from(busy)))
                .map_err(|failure| open_failed(&failure))?;
            if path != MEMORY_DATABASE && !readonly {
                // Readers do not block the writer and the writer does not block readers. NORMAL
                // sync is safe under WAL: a crash can lose the last commits but cannot corrupt
                // the file.
                enable_wal(&conn).map_err(|failure| open_failed(&failure))?;
                conn.execute_batch("PRAGMA synchronous = NORMAL")
                    .map_err(|failure| open_failed(&failure))?;
            }
            migrate(&conn, path, readonly)
        })();
        match settled {
            Ok(backup) => Ok(StoreDatabase {
                path: path.to_string(),
                conn,
                backup,
            }),
            Err(failure) => {
                let _ = conn.close();
                Err(failure)
            }
        }
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    /// The copy taken before this open changed the index, or `None` when it had nothing to change.
    pub fn backup(&self) -> Option<&StoreBackup> {
        self.backup.as_ref()
    }

    /// The schema version the database is at.
    pub fn schema_version(&self) -> Result<u32, rusqlite::Error> {
        user_version(&self.conn)
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    /// Close the connection. Prepared statements are finalised first, so a statement nobody
    /// finished cannot leave the file locked.
    pub fn close(self) -> Result<(), rusqlite::Error> {
        self.conn.flush_prepared_statement_cache();
        self.conn.close().map_err(|(_, failure)| failure)
    }
}

/// `create_dir_all`, tolerant of another process creating the same directory at the same moment:
/// several processes opening a brand-new index all race on `.anvesa`, and Windows can report the
/// loser as a permission error. The directory existing afterwards is success.
fn create_dir_idempotent(dir: &Path) -> std::io::Result<()> {
    if dir.as_os_str().is_empty() {
        return Ok(());
    }
    match std::fs::create_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(failure) => {
            if dir.is_dir() {
                Ok(())
            } else {
                Err(failure)
            }
        }
    }
}

/// Run every statement in `sql`, reading and discarding any rows they return (a `PRAGMA` that
/// reports its new value, say). Nothing is bound.
pub fn exec(conn: &Connection, sql: &str) -> Result<(), rusqlite::Error> {
    let mut batch = Batch::new(conn, sql);
    while let Some(mut statement) = batch.next()? {
        let mut rows = statement.raw_query();
        while rows.next()?.is_some() {}
    }
    Ok(())
}

fn user_version(conn: &Connection) -> Result<u32, rusqlite::Error> {
    conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
        .map(|version| version.max(0) as u32)
}

fn has_tables(conn: &Connection) -> Result<bool, rusqlite::Error> {
    conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map(|count| count > 0)
}

fn journal_mode(conn: &Connection) -> Result<String, rusqlite::Error> {
    conn.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))
}

/// Whether `query` returns a row.
fn returns_row(conn: &Connection, query: &str) -> Result<bool, rusqlite::Error> {
    let mut statement = conn.prepare(query)?;
    let mut rows = statement.query([])?;
    Ok(rows.next()?.is_some())
}

/// Whether the index holds anything an upgrade could lose: files, cards, or recorded state.
fn holds_data(conn: &Connection) -> Result<bool, rusqlite::Error> {
    returns_row(
        conn,
        "SELECT 1 WHERE EXISTS (SELECT 1 FROM files) OR EXISTS (SELECT 1 FROM cards)
                    OR EXISTS (SELECT 1 FROM meta)",
    )
}

/// Put the file in WAL, once. Switching journal mode needs a moment nobody else is touching the
/// database, and SQLite does not apply the busy timeout to that change: two processes opening a
/// brand-new index at the same instant see `SQLITE_BUSY` from the loser. The mode is a property
/// of the file, so the loser waits for the winner to finish writing it and carries on.
fn enable_wal(conn: &Connection) -> Result<(), rusqlite::Error> {
    let mut attempt = 1;
    loop {
        let switched = journal_mode(conn).and_then(|mode| {
            if mode == "wal" {
                Ok(())
            } else {
                exec(conn, "PRAGMA journal_mode = WAL")
            }
        });
        match switched {
            Ok(()) => return Ok(()),
            Err(failure) if is_locked(&failure) && attempt < WAL_ATTEMPTS => {
                attempt += 1;
                sleep(Duration::from_millis(WAL_RETRY_MS));
            }
            Err(failure) => return Err(failure),
        }
    }
}

fn too_new_schema(path: &str, current: u32) -> DatabaseError {
    DatabaseError::Schema {
        path: path.to_string(),
        problem: format!(
            "it is schema version {current}, newer than the {SCHEMA_VERSION} this version understands"
        ),
        hint: Some("Upgrade anvesa, or delete the index to rebuild it.".to_string()),
        context: Vec::new(),
        cause: None,
    }
}

/// Refuse the two states no amount of migrating can fix.
fn check_usable(conn: &Connection, path: &str, current: u32) -> Result<(), DatabaseError> {
    if current > SCHEMA_VERSION {
        return Err(too_new_schema(path, current));
    }
    if current == 0 && has_tables(conn).map_err(|failure| operation("read the schema", &failure))? {
        return Err(DatabaseError::Schema {
            path: path.to_string(),
            problem: "it is a database, but not a anvesa index".to_string(),
            hint: Some("Point the store at a different file.".to_string()),
            context: Vec::new(),
            cause: None,
        });
    }
    Ok(())
}

fn operation(what: &str, failure: &rusqlite::Error) -> DatabaseError {
    DatabaseError::Operation {
        operation: what.to_string(),
        cause: failure.into(),
    }
}

fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Every copy of this index taken by an earlier upgrade, the target for the next one included.
fn backups_of(path: &str) -> Vec<PathBuf> {
    let index = Path::new(path);
    let (Some(dir), Some(name)) = (index.parent(), index.file_name()) else {
        return Vec::new();
    };
    let dir = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    let prefix = format!("{}{BACKUP_SUFFIX}", name.to_string_lossy());
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            name.strip_prefix(&prefix).is_some_and(|version| {
                !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit())
            })
        })
        .map(|entry| dir.join(entry.file_name()))
        .collect()
}

/// Copy the index aside before anything changes it. Every migration is transactional, so the
/// file cannot be left half-written, but a migration that is simply wrong leaves nothing to go
/// back to. Only the copy from the latest upgrade is kept.
fn take_backup(conn: &Connection, path: &str, from: u32) -> Result<StoreBackup, DatabaseError> {
    let backup_path = format!("{path}{BACKUP_SUFFIX}{from}");
    for stale in backups_of(path) {
        let _ = std::fs::remove_file(stale);
    }
    // VACUUM INTO writes the whole database as it stands in one statement, so the copy is
    // consistent even in WAL, and it refuses to write over an existing file.
    if let Err(failure) = exec(conn, &format!("VACUUM INTO {}", quote(&backup_path))) {
        let dir = Path::new(path)
            .parent()
            .map(|p| p.display().to_string())
            .unwrap_or_default();
        return Err(DatabaseError::Open {
            path: path.to_string(),
            hint: Some(format!(
                "The index could not be copied to {backup_path} before upgrading it, so nothing was changed. Make room in {dir} and try again."
            )),
            context: vec![
                ("backupPath".to_string(), backup_path),
                ("from".to_string(), from.to_string()),
                ("to".to_string(), SCHEMA_VERSION.to_string()),
            ],
            cause: Some((&failure).into()),
        });
    }
    Ok(StoreBackup {
        path: path.to_string(),
        restore: format!(
            "Move {backup_path} over {path}, then open the index with this version of anvesa."
        ),
        backup_path,
        from,
        to: SCHEMA_VERSION,
    })
}

/// What one locked attempt at a migration step did.
enum Step {
    Applied,
    AlreadyThere,
}

fn apply_step(conn: &Connection, path: &str, version: u32, sql: &str) -> Result<Step, StepFailure> {
    exec(conn, "BEGIN IMMEDIATE").map_err(StepFailure::Sqlite)?;
    let outcome = (|| {
        // Re-read under the write lock, which is where the version is settled. Two processes
        // opening a brand-new index at the same instant both read an empty file and both find
        // work to do; the one that waited for the lock must see the other's tables and take the
        // next step, not try to create what is already there.
        let now = user_version(conn).map_err(StepFailure::Sqlite)?;
        check_usable(conn, path, now).map_err(StepFailure::Refused)?;
        if now >= version {
            return Ok(Step::AlreadyThere);
        }
        exec(conn, sql).map_err(StepFailure::Sqlite)?;
        exec(conn, &format!("PRAGMA user_version = {version}")).map_err(StepFailure::Sqlite)?;
        Ok(Step::Applied)
    })();
    match outcome {
        Ok(step) => {
            exec(conn, "COMMIT").map_err(StepFailure::Sqlite)?;
            Ok(step)
        }
        Err(failure) => {
            let _ = exec(conn, "ROLLBACK");
            Err(failure)
        }
    }
}

enum StepFailure {
    Refused(DatabaseError),
    Sqlite(rusqlite::Error),
}

fn migrate(
    conn: &Connection,
    path: &str,
    readonly: bool,
) -> Result<Option<StoreBackup>, DatabaseError> {
    // A file ahead of this version has nothing pending, so the loop below would never look at it.
    let current = user_version(conn).map_err(|failure| DatabaseError::Open {
        path: path.to_string(),
        hint: None,
        context: Vec::new(),
        cause: Some((&failure).into()),
    })?;
    if current > SCHEMA_VERSION {
        return Err(too_new_schema(path, current));
    }
    let pending: Vec<_> = MIGRATIONS
        .iter()
        .filter(|migration| migration.version > current)
        .collect();
    if pending.is_empty() {
        return Ok(None);
    }
    if readonly {
        // A reader cannot create the tables, so it says what the file is rather than what it wants.
        check_usable(conn, path, current)?;
        return Err(DatabaseError::Schema {
            path: path.to_string(),
            problem: format!(
                "it is at schema version {current} and needs {SCHEMA_VERSION}, which needs a writable open"
            ),
            hint: None,
            context: Vec::new(),
            cause: None,
        });
    }
    // An index that is not there yet has nothing to lose, so only an existing one is copied, and
    // only if it holds something: a process that finds a new index part-way created is looking at
    // another process creating it at that moment, and copying a file another process is still
    // writing breaks that process's open.
    let has_data = path != MEMORY_DATABASE
        && current != 0
        && holds_data(conn).map_err(|failure| operation("read the index", &failure))?;
    let backup = if has_data {
        Some(take_backup(conn, path, current)?)
    } else {
        None
    };
    // Set only by a migration this process applied itself, and that had data to move.
    let mut vacuum = false;
    for migration in pending {
        let mut attempt = 0;
        loop {
            match apply_step(conn, path, migration.version, migration.sql) {
                Ok(step) => {
                    if let (Step::Applied, Some(query)) = (step, migration.vacuum_if) {
                        if returns_row(conn, query)
                            .map_err(|failure| operation("read the index", &failure))?
                        {
                            vacuum = true;
                        }
                    }
                    break;
                }
                Err(StepFailure::Refused(failure)) => return Err(failure),
                Err(StepFailure::Sqlite(failure)) => {
                    let context = vec![
                        ("version".to_string(), migration.version.to_string()),
                        ("description".to_string(), migration.description.to_string()),
                    ];
                    // Another process holding the write lock past the busy timeout is not a
                    // broken migration.
                    if is_locked(&failure) {
                        return Err(DatabaseError::Open {
                            path: path.to_string(),
                            hint: Some(
                                "Another process is upgrading this index. Wait for it to finish, then run this again."
                                    .to_string(),
                            ),
                            context,
                            cause: Some((&failure).into()),
                        });
                    }
                    // Two processes racing this same step can both find nothing pending and both
                    // start creating it: exactly one succeeds and the other's DDL fails against
                    // what the winner just committed. Retry the whole step through a fresh, locked
                    // transaction: its re-read of the version is the one that counts.
                    if is_duplicate_object(&failure) && attempt < DUPLICATE_OBJECT_ATTEMPTS {
                        attempt += 1;
                        sleep(Duration::from_millis(DUPLICATE_OBJECT_RETRY_MS));
                        continue;
                    }
                    let mut context = context;
                    let hint = backup.as_ref().map(|backup| {
                        context.extend([
                            ("path".to_string(), backup.path.clone()),
                            ("backupPath".to_string(), backup.backup_path.clone()),
                            ("from".to_string(), backup.from.to_string()),
                            ("to".to_string(), backup.to.to_string()),
                            ("restore".to_string(), backup.restore.clone()),
                        ]);
                        format!(
                            "The index as it was before this upgrade is at {}. {}",
                            backup.backup_path, backup.restore
                        )
                    });
                    return Err(DatabaseError::Schema {
                        path: path.to_string(),
                        problem: format!("migration {} failed", migration.version),
                        hint,
                        context,
                        cause: Some((&failure).into()),
                    });
                }
            }
        }
    }
    // A migration that moves data out of a table leaves its old pages free. VACUUM cannot run
    // inside a transaction, so it follows the steps, and only in the process that applied such a
    // migration to an index with data in it. If another process holds the lock, it is skipped:
    // the free pages are used again by later writes.
    if vacuum {
        if let Err(failure) = exec(conn, "VACUUM") {
            if !is_locked(&failure) {
                return Err(operation("give back the space the upgrade freed", &failure));
            }
        }
    }
    Ok(backup)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_index() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".anvesa").join("index.db");
        (dir, path.to_string_lossy().to_string())
    }

    #[test]
    fn a_new_index_is_created_in_wal_at_the_current_version() {
        let (_dir, path) = temp_index();
        let db = StoreDatabase::open(&path, OpenOptions::default()).unwrap();
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
        assert_eq!(journal_mode(db.connection()).unwrap(), "wal");
        assert!(db.backup().is_none());
        db.close().unwrap();
    }

    #[test]
    fn memory_databases_migrate_without_touching_disk() {
        let db = StoreDatabase::open(MEMORY_DATABASE, OpenOptions::default()).unwrap();
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn an_old_index_with_data_is_copied_before_it_is_upgraded() {
        let (_dir, path) = temp_index();
        std::fs::create_dir_all(Path::new(&path).parent().unwrap()).unwrap();
        {
            let raw = Connection::open(&path).unwrap();
            exec(&raw, MIGRATIONS[0].sql).unwrap();
            exec(
                &raw,
                "INSERT INTO meta (key, value) VALUES ('index.started', '0')",
            )
            .unwrap();
            exec(&raw, "PRAGMA user_version = 1").unwrap();
        }
        let db = StoreDatabase::open(&path, OpenOptions::default()).unwrap();
        let backup = db.backup().cloned().unwrap();
        assert_eq!(backup.from, 1);
        assert_eq!(backup.to, SCHEMA_VERSION);
        assert!(Path::new(&backup.backup_path).exists());
        assert_eq!(db.schema_version().unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn a_newer_schema_and_a_foreign_database_are_refused() {
        let (_dir, path) = temp_index();
        StoreDatabase::open(&path, OpenOptions::default())
            .unwrap()
            .close()
            .unwrap();
        {
            let raw = Connection::open(&path).unwrap();
            exec(
                &raw,
                &format!("PRAGMA user_version = {}", SCHEMA_VERSION + 1),
            )
            .unwrap();
        }
        let refused = StoreDatabase::open(&path, OpenOptions::default())
            .err()
            .unwrap();
        assert!(
            matches!(refused, DatabaseError::Schema { ref problem, .. } if problem.contains("newer"))
        );

        let (_other_dir, other) = temp_index();
        std::fs::create_dir_all(Path::new(&other).parent().unwrap()).unwrap();
        {
            let raw = Connection::open(&other).unwrap();
            exec(&raw, "CREATE TABLE unrelated (x INTEGER)").unwrap();
        }
        let refused = StoreDatabase::open(&other, OpenOptions::default())
            .err()
            .unwrap();
        assert!(
            matches!(refused, DatabaseError::Schema { ref problem, .. } if problem.contains("not a anvesa index"))
        );
    }

    #[test]
    fn a_reader_does_not_create_or_migrate() {
        let (_dir, path) = temp_index();
        let missing = StoreDatabase::open(
            &path,
            OpenOptions {
                readonly: true,
                busy_timeout_ms: None,
            },
        );
        assert!(matches!(missing, Err(DatabaseError::Open { .. })));
        StoreDatabase::open(&path, OpenOptions::default())
            .unwrap()
            .close()
            .unwrap();
        let reader = StoreDatabase::open(
            &path,
            OpenOptions {
                readonly: true,
                busy_timeout_ms: None,
            },
        )
        .unwrap();
        assert_eq!(reader.schema_version().unwrap(), SCHEMA_VERSION);
    }

    #[test]
    fn busy_is_named_as_sqlite_names_it() {
        let (_dir, path) = temp_index();
        let writer = StoreDatabase::open(&path, OpenOptions::default()).unwrap();
        exec(writer.connection(), "BEGIN IMMEDIATE").unwrap();
        let other = StoreDatabase::open(
            &path,
            OpenOptions {
                readonly: false,
                busy_timeout_ms: Some(0),
            },
        )
        .unwrap();
        let failure = exec(other.connection(), "BEGIN IMMEDIATE").unwrap_err();
        assert_eq!(sqlite_code(&failure).as_deref(), Some("SQLITE_BUSY"));
        assert!(is_locked(&failure));
    }
}
