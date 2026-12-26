pub mod database;
pub mod errors;
pub mod models;
pub mod reader;
pub mod scan;
pub mod schema;
pub mod write;

/// The SQLite driver, for the crate that hands statements over from JavaScript: it takes the types
/// from here, so only this crate chooses the driver and its version.
pub use rusqlite;

pub use database::{
    exec, is_locked, sqlite_code, DatabaseError, OpenOptions, SqliteFailure, StoreBackup,
    StoreDatabase, DEFAULT_BUSY_TIMEOUT_MS, MEMORY_DATABASE,
};
pub use errors::StoreError;
pub use models::{CallEdge, IndexStats, StoredHit, SymbolRow};
pub use reader::IndexReader;
pub use scan::{open_for_scan, scan_vectors, Connection, ScanError, ScanHit, ScanOptions};
pub use schema::{Migration, MIGRATIONS, SCHEMA_VERSION};
pub use write::{
    clear_file, write_corpus_records, write_edges, write_file, write_source, CallWrite, CardWrite,
    CorpusRecordWrite, EdgeWrite, ExportWrite, FileWrite, ImportWrite, SourceWrite,
    SourceWriteError, SymbolWrite, TypeBindingWrite, WexprWrite,
};
