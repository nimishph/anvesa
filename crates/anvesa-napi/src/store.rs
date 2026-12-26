//! The index database for JavaScript: one connection per `NativeStoreDatabase`, opened, migrated
//! and closed by `anvesa-store`. The TypeScript store runs its statements through it.
//!
//! Every failure is thrown as an `Error` whose message is a JSON object, so the TypeScript side can
//! rebuild its own typed errors without parsing prose:
//! - `{ "kind": "sqlite", "code": "SQLITE_BUSY", "message": "…" }` for a statement that failed;
//! - `{ "kind": "open" | "schema" | "operation", … }` for a failure opening the index;
//! - `{ "kind": "closed" }` for a connection used after `close`;
//! - `{ "kind": "parameter", "index": 0, "message": "…" }` for a value SQLite cannot bind.

use anvesa_store::rusqlite::{
    self,
    types::{Value, ValueRef},
    Row, Statement,
};
use anvesa_store::{
    clear_file, exec, sqlite_code, write_corpus_records, write_edges, write_file, write_source,
    CorpusRecordWrite, DatabaseError, EdgeWrite, FileWrite, OpenOptions, SourceWrite,
    SourceWriteError, SqliteFailure, StoreDatabase, MIGRATIONS, SCHEMA_VERSION,
};
use napi::bindgen_prelude::{Uint32Array, Uint8Array};
use napi::{Env, JsFunction, JsTypedArray, JsUnknown, Status, TypedArrayType, ValueType};
use napi_derive::napi;
use serde_json::{json, Map, Value as Json};
use std::cell::{Ref, RefCell};

fn thrown(body: Json) -> napi::Error {
    napi::Error::new(Status::GenericFailure, body.to_string())
}

fn sqlite_failure(failure: &rusqlite::Error) -> napi::Error {
    thrown(json!({
        "kind": "sqlite",
        "code": sqlite_code(failure),
        "message": failure.to_string(),
    }))
}

fn failure_json(failure: &Option<SqliteFailure>) -> Json {
    match failure {
        Some(failure) => json!({ "code": failure.code, "message": failure.message }),
        None => Json::Null,
    }
}

fn context_json(context: &[(String, String)]) -> Json {
    let mut map = Map::new();
    for (key, value) in context {
        map.insert(key.clone(), Json::String(value.clone()));
    }
    Json::Object(map)
}

fn database_failure(failure: DatabaseError) -> napi::Error {
    thrown(match failure {
        DatabaseError::Open {
            path,
            hint,
            context,
            cause,
        } => json!({
            "kind": "open",
            "path": path,
            "hint": hint,
            "context": context_json(&context),
            "cause": failure_json(&cause),
        }),
        DatabaseError::Schema {
            path,
            problem,
            hint,
            context,
            cause,
        } => json!({
            "kind": "schema",
            "path": path,
            "problem": problem,
            "hint": hint,
            "context": context_json(&context),
            "cause": failure_json(&cause),
        }),
        DatabaseError::Operation { operation, cause } => json!({
            "kind": "operation",
            "operation": operation,
            "cause": failure_json(&Some(cause)),
        }),
    })
}

/// A write's JSON text as the value it describes, or a `parameter` failure naming what it is not.
fn parsed<T: serde::de::DeserializeOwned>(text: &str, what: &str) -> napi::Result<T> {
    serde_json::from_str(text).map_err(|failure| {
        thrown(json!({
            "kind": "parameter",
            "index": 0,
            "message": format!("not a valid {what}: {failure}"),
        }))
    })
}

fn closed() -> napi::Error {
    thrown(json!({ "kind": "closed" }))
}

/// A JavaScript value as SQLite binds it: a whole number in the safe range as an integer, any
/// other number as a real, a boolean as 0 or 1, `null` and `undefined` as NULL, bytes as a blob.
fn bindable(index: usize, value: JsUnknown) -> napi::Result<Value> {
    let refuse = |what: &str| {
        thrown(json!({
            "kind": "parameter",
            "index": index,
            "message": format!("a {what} cannot be bound as an SQLite value"),
        }))
    };
    Ok(match value.get_type()? {
        ValueType::Null | ValueType::Undefined => Value::Null,
        ValueType::Boolean => Value::Integer(i64::from(value.coerce_to_bool()?.get_value()?)),
        ValueType::Number => {
            let number = value.coerce_to_number()?.get_double()?;
            const SAFE: f64 = 9_007_199_254_740_991.0;
            if number.fract() == 0.0 && number.abs() <= SAFE {
                Value::Integer(number as i64)
            } else {
                Value::Real(number)
            }
        }
        ValueType::String => Value::Text(value.coerce_to_string()?.into_utf8()?.into_owned()?),
        ValueType::Object => {
            if value.is_buffer()? {
                let buffer = unsafe { value.cast::<napi::JsBuffer>() }.into_value()?;
                Value::Blob(buffer.to_vec())
            } else if value.is_typedarray()? {
                let array = unsafe { value.cast::<napi::JsTypedArray>() }.into_value()?;
                let bytes: &[u8] = array.as_ref();
                Value::Blob(bytes.to_vec())
            } else {
                return Err(refuse("plain object"));
            }
        }
        other => return Err(refuse(&format!("{other:?}").to_lowercase())),
    })
}

fn bindables(params: Vec<JsUnknown>) -> napi::Result<Vec<Value>> {
    params
        .into_iter()
        .enumerate()
        .map(|(index, value)| bindable(index, value))
        .collect()
}

/// A result set as the TypeScript side decodes it: the rows as one JSON text (objects keyed by
/// column name, or arrays in column order), with every blob's place left `null` and its bytes in
/// `blobs`. `spans` holds four numbers per blob: its row, its column, and where its bytes start
/// and end in `blobs`. One string and two buffers cross into JavaScript instead of a value per
/// cell, which is what made large reads slow.
#[napi(object)]
pub struct NapiRows {
    pub json: String,
    pub columns: Vec<String>,
    pub blobs: Option<Uint8Array>,
    pub spans: Option<Uint32Array>,
}

/// Rows as objects keyed by column name, or as arrays of values in column order.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    Objects,
    Arrays,
}

/// Write one column's value as JSON: a number for an integer or a real (`null` for one JSON
/// cannot hold), a string for text, `null` for NULL and for a blob, whose bytes go to `blobs`.
fn write_value(
    out: &mut String,
    value: ValueRef<'_>,
    row: u32,
    column: u32,
    blobs: &mut Vec<u8>,
    spans: &mut Vec<u32>,
) -> napi::Result<()> {
    use std::fmt::Write as _;
    match value {
        ValueRef::Null => out.push_str("null"),
        ValueRef::Integer(n) => {
            let _ = write!(out, "{n}");
        }
        ValueRef::Real(n) => {
            if n.is_finite() {
                out.push_str(&serde_json::to_string(&n).unwrap_or_else(|_| "null".to_string()));
            } else {
                out.push_str("null");
            }
        }
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes);
            out.push_str(&serde_json::to_string(text.as_ref()).map_err(|failure| {
                napi::Error::from_reason(format!("cannot encode text: {failure}"))
            })?);
        }
        ValueRef::Blob(bytes) => {
            let start = u32::try_from(blobs.len())
                .map_err(|_| napi::Error::from_reason("a result's blobs exceed 4 GB"))?;
            blobs.extend_from_slice(bytes);
            let end = u32::try_from(blobs.len())
                .map_err(|_| napi::Error::from_reason("a result's blobs exceed 4 GB"))?;
            spans.extend_from_slice(&[row, column, start, end]);
            out.push_str("null");
        }
    }
    Ok(())
}

/// The most rows, and about the most bytes, `each` hands over at once. A scan holds one batch, so
/// its memory does not grow with the index.
const BATCH_ROWS: u32 = 256;
const BATCH_BYTES: usize = 1024 * 1024;

/// Rows being encoded into a `NapiRows`.
struct Encoded {
    json: String,
    blobs: Vec<u8>,
    spans: Vec<u32>,
    count: u32,
}

impl Encoded {
    fn new() -> Self {
        Encoded {
            json: String::from("["),
            blobs: Vec::new(),
            spans: Vec::new(),
            count: 0,
        }
    }

    fn push(&mut self, row: &Row<'_>, keys: &[String], shape: Shape) -> napi::Result<()> {
        if self.count > 0 {
            self.json.push(',');
        }
        self.json
            .push(if shape == Shape::Objects { '{' } else { '[' });
        for (index, key) in keys.iter().enumerate() {
            if index > 0 {
                self.json.push(',');
            }
            if shape == Shape::Objects {
                self.json.push_str(key);
                self.json.push(':');
            }
            let value = row
                .get_ref(index)
                .map_err(|failure| sqlite_failure(&failure))?;
            write_value(
                &mut self.json,
                value,
                self.count,
                index as u32,
                &mut self.blobs,
                &mut self.spans,
            )?;
        }
        self.json
            .push(if shape == Shape::Objects { '}' } else { ']' });
        self.count += 1;
        Ok(())
    }

    fn is_full(&self) -> bool {
        self.count >= BATCH_ROWS || self.json.len() + self.blobs.len() >= BATCH_BYTES
    }

    fn finish(mut self, columns: &[String]) -> NapiRows {
        self.json.push(']');
        let any = !self.spans.is_empty();
        NapiRows {
            json: self.json,
            columns: columns.to_vec(),
            blobs: any.then(|| Uint8Array::new(self.blobs)),
            spans: any.then(|| Uint32Array::new(self.spans)),
        }
    }
}

/// A statement's column names, and each as a JSON string, written once and copied into every row.
fn column_names(statement: &Statement<'_>) -> (Vec<String>, Vec<String>) {
    let columns: Vec<String> = statement
        .column_names()
        .into_iter()
        .map(str::to_string)
        .collect();
    let keys = columns
        .iter()
        .map(|name| serde_json::to_string(name).unwrap_or_else(|_| "\"\"".to_string()))
        .collect();
    (columns, keys)
}

/// `bytes` as a typed array of `length` elements in memory the JavaScript engine owns. A batch
/// made this way is collected like any other value; one that borrows Rust's memory is only let go
/// by a finalizer, which does not run while a scan is still going.
fn owned_array(
    env: &Env,
    bytes: &[u8],
    kind: TypedArrayType,
    length: usize,
) -> napi::Result<JsTypedArray> {
    let mut buffer = env.create_arraybuffer(bytes.len())?;
    buffer.copy_from_slice(bytes);
    buffer.into_raw().into_typedarray(kind, length, 0)
}

/// Hand one batch, shaped as a `NapiRows`, to `visit`, which answers whether to go on. The batch
/// gets a handle scope of its own, so it can be collected before the scan ends.
fn deliver(
    env: &Env,
    visit: &JsFunction,
    mut batch: Encoded,
    columns: &[String],
) -> napi::Result<bool> {
    batch.json.push(']');
    env.run_in_scope(|| {
        let mut rows = env.create_object()?;
        rows.set_named_property("json", env.create_string(&batch.json)?)?;
        let mut names = env.create_array_with_length(columns.len())?;
        for (index, name) in columns.iter().enumerate() {
            names.set_element(index as u32, env.create_string(name)?)?;
        }
        rows.set_named_property("columns", names)?;
        if !batch.spans.is_empty() {
            let blobs = owned_array(env, &batch.blobs, TypedArrayType::Uint8, batch.blobs.len())?;
            rows.set_named_property("blobs", blobs)?;
            let numbers: Vec<u8> = batch.spans.iter().flat_map(|n| n.to_ne_bytes()).collect();
            let spans = owned_array(env, &numbers, TypedArrayType::Uint32, batch.spans.len())?;
            rows.set_named_property("spans", spans)?;
        }
        visit
            .call(None, &[rows.into_unknown()])?
            .coerce_to_bool()?
            .get_value()
    })
}

/// The result of a statement that writes.
#[napi(object)]
pub struct NapiRunResult {
    /// How many rows the statement changed.
    pub changes: f64,
    pub last_insert_rowid: f64,
}

/// The copy taken before an upgrade; see `anvesa_store::StoreBackup`.
#[napi(object)]
pub struct NapiStoreBackup {
    pub path: String,
    pub backup_path: String,
    pub from: u32,
    pub to: u32,
    pub restore: String,
}

/// One step of the schema; see `anvesa_store::Migration`.
#[napi(object)]
pub struct NapiMigration {
    pub version: u32,
    pub description: String,
    pub sql: String,
    pub vacuum_if: Option<String>,
}

/// The index schema's migrations, in order.
#[napi]
pub fn store_migrations() -> Vec<NapiMigration> {
    MIGRATIONS
        .iter()
        .map(|migration| NapiMigration {
            version: migration.version,
            description: migration.description.to_string(),
            sql: migration.sql.to_string(),
            vacuum_if: migration.vacuum_if.map(str::to_string),
        })
        .collect()
}

/// The schema version a fully migrated index is at.
#[napi]
pub fn store_schema_version() -> u32 {
    SCHEMA_VERSION
}

/// One open index database.
#[napi]
pub struct NativeStoreDatabase {
    /// Borrowed while a statement runs, so `close` from inside `each` is refused, not obeyed.
    inner: RefCell<Option<StoreDatabase>>,
}

#[napi]
impl NativeStoreDatabase {
    /// Open, and unless `readonly` create and migrate, the index at `path` (`:memory:` for one in
    /// memory). `busyTimeoutMs` is how long a statement waits for another connection's lock.
    #[napi(factory)]
    pub fn open(
        path: String,
        readonly: Option<bool>,
        busy_timeout_ms: Option<u32>,
    ) -> napi::Result<Self> {
        let database = StoreDatabase::open(
            &path,
            OpenOptions {
                readonly: readonly.unwrap_or(false),
                busy_timeout_ms,
            },
        )
        .map_err(database_failure)?;
        Ok(Self {
            inner: RefCell::new(Some(database)),
        })
    }

    fn database(&self) -> napi::Result<Ref<'_, StoreDatabase>> {
        Ref::filter_map(self.inner.borrow(), Option::as_ref).map_err(|_| closed())
    }

    /// The copy taken before this open changed the index, if it took one.
    #[napi(getter)]
    pub fn backup(&self) -> napi::Result<Option<NapiStoreBackup>> {
        Ok(self.database()?.backup().map(|backup| NapiStoreBackup {
            path: backup.path.clone(),
            backup_path: backup.backup_path.clone(),
            from: backup.from,
            to: backup.to,
            restore: backup.restore.clone(),
        }))
    }

    #[napi(getter)]
    pub fn schema_version(&self) -> napi::Result<u32> {
        self.database()?
            .schema_version()
            .map_err(|failure| sqlite_failure(&failure))
    }

    /// Whether a transaction is open on this connection.
    #[napi(getter)]
    pub fn in_transaction(&self) -> napi::Result<bool> {
        Ok(!self.database()?.connection().is_autocommit())
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        self.inner.borrow().is_none()
    }

    /// Run every statement in `sql`, binding nothing and discarding any rows.
    #[napi]
    pub fn exec(&self, sql: String) -> napi::Result<()> {
        exec(self.database()?.connection(), &sql).map_err(|failure| sqlite_failure(&failure))
    }

    /// Replace one file's rows with `file`, a `FileWrite` as JSON text: one call per file, not one
    /// per row. The caller holds the transaction.
    #[napi]
    pub fn write_file(&self, file: String) -> napi::Result<()> {
        let file: FileWrite = parsed(&file, "file write")?;
        write_file(self.database()?.connection(), &file).map_err(|failure| sqlite_failure(&failure))
    }

    /// Replace the edges found in `source_path` with `edges`, an `EdgeWrite` list as JSON text.
    #[napi]
    pub fn write_edges(&self, source_path: String, edges: String) -> napi::Result<()> {
        let edges: Vec<EdgeWrite> = parsed(&edges, "edges")?;
        write_edges(self.database()?.connection(), &source_path, &edges)
            .map_err(|failure| sqlite_failure(&failure))
    }

    /// Insert or update corpus records, a `CorpusRecordWrite` list as JSON text.
    #[napi]
    pub fn write_corpus_records(&self, records: String) -> napi::Result<()> {
        let records: Vec<CorpusRecordWrite> = parsed(&records, "corpus records")?;
        write_corpus_records(self.database()?.connection(), &records)
            .map_err(|failure| sqlite_failure(&failure))
    }

    /// Replace a source's cards: `source` is a `SourceWrite` as JSON text, `vectors` every card's
    /// normalised vector, back to back, as raw floats.
    #[napi]
    pub fn write_source(&self, source: String, vectors: Uint8Array) -> napi::Result<()> {
        let source: SourceWrite = parsed(&source, "source")?;
        write_source(self.database()?.connection(), &source, &vectors).map_err(|failure| {
            match failure {
                SourceWriteError::Sqlite(failure) => sqlite_failure(&failure),
                other => thrown(json!({
                    "kind": "parameter",
                    "index": 1,
                    "message": other.to_string(),
                })),
            }
        })
    }

    /// Remove everything held for `path`, indexed or quarantined, and say whether anything was.
    #[napi]
    pub fn clear_file(&self, path: String) -> napi::Result<bool> {
        clear_file(self.database()?.connection(), &path).map_err(|failure| sqlite_failure(&failure))
    }

    /// Run one statement with `params`, discarding any rows, and say what it changed.
    #[napi]
    pub fn run(&self, sql: String, params: Vec<JsUnknown>) -> napi::Result<NapiRunResult> {
        let values = bindables(params)?;
        let database = self.database()?;
        let conn = database.connection();
        let ran = (|| -> rusqlite::Result<()> {
            let mut statement = conn.prepare_cached(&sql)?;
            let mut rows = statement.query(rusqlite::params_from_iter(values.iter()))?;
            while rows.next()?.is_some() {}
            Ok(())
        })();
        ran.map_err(|failure| sqlite_failure(&failure))?;
        Ok(NapiRunResult {
            changes: conn.changes() as f64,
            last_insert_rowid: conn.last_insert_rowid() as f64,
        })
    }

    /// The first row of `sql` with `params`, as objects keyed by column name (none or one).
    #[napi]
    pub fn get(&self, sql: String, params: Vec<JsUnknown>) -> napi::Result<NapiRows> {
        let values = bindables(params)?;
        self.rows(&sql, &values, Shape::Objects, Some(1))
    }

    /// Every row of `sql` with `params`, as objects keyed by column name.
    #[napi]
    pub fn all(&self, sql: String, params: Vec<JsUnknown>) -> napi::Result<NapiRows> {
        let values = bindables(params)?;
        self.rows(&sql, &values, Shape::Objects, None)
    }

    /// Every row of `sql` with `params`, as arrays of values in column order.
    #[napi]
    pub fn values(&self, sql: String, params: Vec<JsUnknown>) -> napi::Result<NapiRows> {
        let values = bindables(params)?;
        self.rows(&sql, &values, Shape::Arrays, None)
    }

    /// Every row of `sql` with `params`, as objects keyed by column name, handed to `visit` a
    /// batch at a time until the rows run out or it answers `false`. `visit` must not throw, and
    /// may run other statements on this connection.
    #[napi]
    pub fn each(
        &self,
        env: Env,
        sql: String,
        params: Vec<JsUnknown>,
        visit: JsFunction,
    ) -> napi::Result<()> {
        let values = bindables(params)?;
        let database = self.database()?;
        let mut statement = database
            .connection()
            .prepare_cached(&sql)
            .map_err(|failure| sqlite_failure(&failure))?;
        let (columns, keys) = column_names(&statement);
        let mut rows = statement
            .query(rusqlite::params_from_iter(values.iter()))
            .map_err(|failure| sqlite_failure(&failure))?;
        let mut batch = Encoded::new();
        while let Some(row) = rows.next().map_err(|failure| sqlite_failure(&failure))? {
            batch.push(row, &keys, Shape::Objects)?;
            if batch.is_full() {
                let full = std::mem::replace(&mut batch, Encoded::new());
                if !deliver(&env, &visit, full, &columns)? {
                    return Ok(());
                }
            }
        }
        if batch.count > 0 {
            deliver(&env, &visit, batch, &columns)?;
        }
        Ok(())
    }

    fn rows(
        &self,
        sql: &str,
        values: &[Value],
        shape: Shape,
        limit: Option<usize>,
    ) -> napi::Result<NapiRows> {
        let database = self.database()?;
        let mut statement = database
            .connection()
            .prepare_cached(sql)
            .map_err(|failure| sqlite_failure(&failure))?;
        let (columns, keys) = column_names(&statement);
        let mut rows = statement
            .query(rusqlite::params_from_iter(values.iter()))
            .map_err(|failure| sqlite_failure(&failure))?;
        let mut encoded = Encoded::new();
        while let Some(row) = rows.next().map_err(|failure| sqlite_failure(&failure))? {
            encoded.push(row, &keys, shape)?;
            if limit.is_some_and(|limit| encoded.count as usize >= limit) {
                break;
            }
        }
        Ok(encoded.finish(&columns))
    }

    /// Close the connection, finalising every statement it prepared. Closing twice does nothing.
    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        let mut inner = self.inner.try_borrow_mut().map_err(|_| {
            thrown(json!({
                "kind": "sqlite",
                "code": "SQLITE_BUSY",
                "message": "the database cannot be closed while its rows are being read",
            }))
        })?;
        match inner.take() {
            Some(database) => database.close().map_err(|failure| sqlite_failure(&failure)),
            None => Ok(()),
        }
    }
}
