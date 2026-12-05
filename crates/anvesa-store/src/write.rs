//! Writes to the index: one file's rows, replaced whole. The caller holds the transaction (the
//! TypeScript store wraps each write in one, or in a savepoint inside a grouped write), so a
//! failure part way leaves nothing behind once that transaction rolls back.
//!
//! A write arrives as one value rather than a statement per row, so JavaScript crosses into Rust
//! once per file instead of once per symbol, call and import.

use rusqlite::{params, Connection};
use serde::Deserialize;

/// One indexed file and every fact extracted from it, as `files` and the tables under it hold them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWrite {
    pub path: String,
    pub language: String,
    pub package_root: Option<String>,
    pub repo: String,
    pub size: i64,
    pub mtime_ms: f64,
    pub content_hash: String,
    pub has_syntax_errors: bool,
    pub imports_supported: bool,
    pub unnamed_calls: i64,
    pub computed_imports: i64,
    #[serde(default)]
    pub symbols: Vec<SymbolWrite>,
    #[serde(default)]
    pub calls: Vec<CallWrite>,
    #[serde(default)]
    pub imports: Vec<ImportWrite>,
    #[serde(default)]
    pub exports: Vec<ExportWrite>,
    #[serde(default)]
    pub types: Vec<TypeBindingWrite>,
    pub wexpr: Option<WexprWrite>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolWrite {
    pub id: String,
    pub name: String,
    pub base_name: String,
    pub kind: String,
    pub parent_id: Option<String>,
    pub exported: Option<bool>,
    pub start_line: i64,
    pub end_line: i64,
    pub signature: Option<String>,
    pub params: Option<String>,
    pub doc: Option<String>,
    pub alias_of: Option<String>,
}

/// A call. `receiver_name` is already in its stored form: a name, or a JSON text for a call on
/// another call's result.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallWrite {
    pub from: Option<String>,
    pub name: String,
    pub receiver_kind: Option<String>,
    pub receiver_name: Option<String>,
    pub kind: String,
    pub line: i64,
}

/// An import. `bindings` is the JSON text the column holds.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportWrite {
    pub specifier: String,
    pub kind: String,
    pub relative: bool,
    pub type_only: bool,
    pub bindings: String,
    pub line: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportWrite {
    pub name: String,
    pub local: String,
    pub line: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeBindingWrite {
    pub scope: String,
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub origin: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WexprWrite {
    pub format_version: i64,
    pub text: String,
}

/// Remove everything held for `path`, indexed or quarantined; the tables under `files` go with it.
/// Says whether anything was there.
pub fn clear_file(conn: &Connection, path: &str) -> rusqlite::Result<bool> {
    let indexed = conn
        .prepare_cached("DELETE FROM files WHERE path = ?")?
        .execute([path])?;
    let quarantined = conn
        .prepare_cached("DELETE FROM file_quarantine WHERE path = ?")?
        .execute([path])?;
    Ok(indexed + quarantined > 0)
}

/// Replace everything held for `file.path` with `file`. Each table's rows keep the order they
/// came in, numbered from 0 in `seq`.
pub fn write_file(conn: &Connection, file: &FileWrite) -> rusqlite::Result<()> {
    let path = file.path.as_str();
    clear_file(conn, path)?;
    conn.prepare_cached(
        "INSERT INTO files (path, language, package_root, repo, size, mtime_ms, content_hash,
           has_syntax_errors, imports_supported, unnamed_calls, computed_imports)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
        path,
        file.language,
        file.package_root,
        file.repo,
        file.size,
        file.mtime_ms,
        file.content_hash,
        file.has_syntax_errors,
        file.imports_supported,
        file.unnamed_calls,
        file.computed_imports,
    ])?;

    let mut insert = conn.prepare_cached(
        "INSERT INTO symbols (path, seq, id, name, base_name, kind, parent_id, exported, start_line,
           end_line, signature, params, doc, alias_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (seq, symbol) in file.symbols.iter().enumerate() {
        insert.execute(params![
            path,
            seq as i64,
            symbol.id,
            symbol.name,
            symbol.base_name,
            symbol.kind,
            symbol.parent_id,
            symbol.exported,
            symbol.start_line,
            symbol.end_line,
            symbol.signature,
            symbol.params,
            symbol.doc,
            symbol.alias_of,
        ])?;
    }

    let mut insert = conn.prepare_cached(
        "INSERT INTO calls (path, seq, from_symbol, name, receiver_kind, receiver_name, kind, line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (seq, call) in file.calls.iter().enumerate() {
        insert.execute(params![
            path,
            seq as i64,
            call.from,
            call.name,
            call.receiver_kind,
            call.receiver_name,
            call.kind,
            call.line,
        ])?;
    }

    let mut insert = conn.prepare_cached(
        "INSERT INTO imports (path, seq, specifier, kind, relative, type_only, bindings, line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (seq, entry) in file.imports.iter().enumerate() {
        insert.execute(params![
            path,
            seq as i64,
            entry.specifier,
            entry.kind,
            entry.relative,
            entry.type_only,
            entry.bindings,
            entry.line,
        ])?;
    }

    let mut insert = conn.prepare_cached(
        "INSERT INTO exports (path, seq, name, local, line) VALUES (?, ?, ?, ?, ?)",
    )?;
    for (seq, entry) in file.exports.iter().enumerate() {
        insert.execute(params![
            path,
            seq as i64,
            entry.name,
            entry.local,
            entry.line
        ])?;
    }

    let mut insert = conn.prepare_cached(
        "INSERT INTO type_bindings (path, seq, scope, name, type, origin) VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    for (seq, entry) in file.types.iter().enumerate() {
        insert.execute(params![
            path,
            seq as i64,
            entry.scope,
            entry.name,
            entry.type_name,
            entry.origin,
        ])?;
    }

    if let Some(wexpr) = &file.wexpr {
        conn.prepare_cached(
            "INSERT INTO wexpr_cache (path, format_version, text) VALUES (?, ?, ?)",
        )?
        .execute(params![path, wexpr.format_version, wexpr.text])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::{OpenOptions, StoreDatabase, MEMORY_DATABASE};

    fn file(path: &str) -> FileWrite {
        serde_json::from_value(serde_json::json!({
            "path": path,
            "language": "typescript",
            "packageRoot": null,
            "repo": "",
            "size": 120,
            "mtimeMs": 1700000000000.5,
            "contentHash": "abc",
            "hasSyntaxErrors": false,
            "importsSupported": true,
            "unnamedCalls": 0,
            "computedImports": 1,
            "symbols": [
                { "id": format!("{path}#a"), "name": "a", "baseName": "a", "kind": "function",
                  "parentId": null, "exported": true, "startLine": 1, "endLine": 3,
                  "signature": "a()", "params": null, "doc": null, "aliasOf": null },
                { "id": format!("{path}#b"), "name": "b", "baseName": "b", "kind": "function",
                  "parentId": null, "exported": null, "startLine": 4, "endLine": 6,
                  "signature": null, "params": null, "doc": null, "aliasOf": null }
            ],
            "calls": [
                { "from": format!("{path}#a"), "name": "b", "receiverKind": null,
                  "receiverName": null, "kind": "call", "line": 2 }
            ],
            "imports": [
                { "specifier": "./x", "kind": "static", "relative": true, "typeOnly": false,
                  "bindings": "[]", "line": 1 }
            ],
            "exports": [ { "name": "a", "local": "a", "line": 1 } ],
            "types": [ { "scope": "a", "name": "x", "type": "X", "origin": "annotation" } ],
            "wexpr": { "formatVersion": 2, "text": "(module)" }
        }))
        .unwrap()
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    fn open() -> StoreDatabase {
        StoreDatabase::open(MEMORY_DATABASE, OpenOptions::default()).unwrap()
    }

    #[test]
    fn writes_every_table_in_order() {
        let db = open();
        let conn = db.connection();
        write_file(conn, &file("src/a.ts")).unwrap();
        for (table, expected) in [
            ("files", 1),
            ("symbols", 2),
            ("calls", 1),
            ("imports", 1),
            ("exports", 1),
            ("type_bindings", 1),
            ("wexpr_cache", 1),
        ] {
            assert_eq!(count(conn, table), expected, "{table}");
        }
        let (seq, exported): (i64, Option<i64>) = conn
            .query_row(
                "SELECT seq, exported FROM symbols WHERE name = 'b'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((seq, exported), (1, None));
        let mtime: f64 = conn
            .query_row("SELECT mtime_ms FROM files", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mtime, 1700000000000.5);
    }

    #[test]
    fn a_second_write_replaces_the_first() {
        let db = open();
        let conn = db.connection();
        write_file(conn, &file("src/a.ts")).unwrap();
        let mut second = file("src/a.ts");
        second.symbols.truncate(1);
        second.calls.clear();
        second.wexpr = None;
        write_file(conn, &second).unwrap();
        assert_eq!(count(conn, "files"), 1);
        assert_eq!(count(conn, "symbols"), 1);
        assert_eq!(count(conn, "calls"), 0);
        assert_eq!(count(conn, "wexpr_cache"), 0);
    }

    #[test]
    fn clear_file_says_whether_anything_was_there() {
        let db = open();
        let conn = db.connection();
        assert!(!clear_file(conn, "src/a.ts").unwrap());
        write_file(conn, &file("src/a.ts")).unwrap();
        assert!(clear_file(conn, "src/a.ts").unwrap());
        assert_eq!(count(conn, "symbols"), 0);
    }
}
