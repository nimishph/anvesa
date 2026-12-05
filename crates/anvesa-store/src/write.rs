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

/// An edge between two symbols or files, found in one source file. `lines` is JSON text.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeWrite {
    pub from: String,
    pub to: String,
    pub kind: String,
    pub confidence: String,
    pub lines: Option<String>,
}

/// Replace the edges found in `source_path` with `edges`, numbered in order.
pub fn write_edges(
    conn: &Connection,
    source_path: &str,
    edges: &[EdgeWrite],
) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM edges WHERE source_path = ?")?
        .execute([source_path])?;
    let mut insert = conn.prepare_cached(
        "INSERT INTO edges (source_path, seq, from_ref, to_ref, kind, confidence, lines)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )?;
    for (seq, edge) in edges.iter().enumerate() {
        insert.execute(params![
            source_path,
            seq as i64,
            edge.from,
            edge.to,
            edge.kind,
            edge.confidence,
            edge.lines,
        ])?;
    }
    Ok(())
}

/// A record of a corpus. `attrs` is JSON text.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorpusRecordWrite {
    pub corpus: String,
    pub id: String,
    pub path: String,
    pub attrs: String,
    pub text: Option<String>,
}

/// Insert or update each record, keyed by corpus and id.
pub fn write_corpus_records(
    conn: &Connection,
    records: &[CorpusRecordWrite],
) -> rusqlite::Result<()> {
    let mut upsert = conn.prepare_cached(
        "INSERT INTO corpus_records (corpus, id, path, attrs, text)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(corpus, id) DO UPDATE SET
           path = excluded.path,
           attrs = excluded.attrs,
           text = excluded.text",
    )?;
    for record in records {
        upsert.execute(params![
            record.corpus,
            record.id,
            record.path,
            record.attrs,
            record.text,
        ])?;
    }
    Ok(())
}

/// One card of a source: its id, the group it collapses into, and the card as JSON text.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardWrite {
    pub id: String,
    pub group: String,
    pub card: String,
}

/// A source file's cards for one channel and model. The vectors travel apart, as bytes: card `i`'s
/// vector is `dims` floats starting at `i * dims`. `new_dims` is set when this write is the first
/// to fix the channel and model's dimensions. Each quarantine entry is JSON text.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceWrite {
    pub channel: String,
    pub path: String,
    pub model: String,
    pub content_hash: String,
    pub transformer_version: String,
    pub dims: usize,
    pub new_dims: Option<i64>,
    #[serde(default)]
    pub cards: Vec<CardWrite>,
    #[serde(default)]
    pub quarantined: Vec<String>,
}

/// What is wrong with a source write before anything is written.
#[derive(Debug, thiserror::Error)]
pub enum SourceWriteError {
    #[error("{cards} cards of {dims} dimensions need {expected} bytes of vectors, not {actual}")]
    VectorBytes {
        cards: usize,
        dims: usize,
        expected: usize,
        actual: usize,
    },
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

/// Replace the cards of `source.path` in `source.channel` with `source.cards` and `vectors` (each
/// vector already normalised, as raw floats in this machine's byte order).
pub fn write_source(
    conn: &Connection,
    source: &SourceWrite,
    vectors: &[u8],
) -> Result<(), SourceWriteError> {
    let width = source.dims * std::mem::size_of::<f32>();
    let expected = source.cards.len() * width;
    if vectors.len() != expected {
        return Err(SourceWriteError::VectorBytes {
            cards: source.cards.len(),
            dims: source.dims,
            expected,
            actual: vectors.len(),
        });
    }
    conn.prepare_cached("DELETE FROM vector_sources WHERE channel = ? AND path = ?")?
        .execute(params![source.channel, source.path])?;
    conn.prepare_cached(
        "INSERT INTO vector_sources
           (channel, path, model, content_hash, transformer_version, cards, quarantined)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
        source.channel,
        source.path,
        source.model,
        source.content_hash,
        source.transformer_version,
        source.cards.len() as i64,
        source.quarantined.len() as i64,
    ])?;
    if let Some(dims) = source.new_dims {
        conn.prepare_cached("INSERT INTO vector_dims (channel, model, dims) VALUES (?, ?, ?)")?
            .execute(params![source.channel, source.model, dims])?;
    }
    let mut insert_card = conn.prepare_cached(
        "INSERT INTO cards (channel, id, path, model, group_key, card) VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    let mut insert_vector = conn.prepare_cached(
        "INSERT INTO card_vectors (channel, id, model, group_key, dims, vector)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    let mut insert_raw = conn.prepare_cached(
        "INSERT OR REPLACE INTO card_vectors_raw (channel, id, vector) VALUES (?, ?, ?)",
    )?;
    for (at, card) in source.cards.iter().enumerate() {
        let blob = &vectors[at * width..(at + 1) * width];
        insert_card.execute(params![
            source.channel,
            card.id,
            source.path,
            source.model,
            card.group,
            card.card,
        ])?;
        insert_vector.execute(params![
            source.channel,
            card.id,
            source.model,
            card.group,
            source.dims as i64,
            blob,
        ])?;
        insert_raw.execute(params![source.channel, card.id, blob])?;
    }
    let mut insert_quarantine = conn.prepare_cached(
        "INSERT INTO card_quarantine (channel, path, seq, entry) VALUES (?, ?, ?, ?)",
    )?;
    for (seq, entry) in source.quarantined.iter().enumerate() {
        insert_quarantine.execute(params![source.channel, source.path, seq as i64, entry])?;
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

    #[test]
    fn edges_are_replaced_per_source() {
        let db = open();
        let conn = db.connection();
        write_file(conn, &file("src/a.ts")).unwrap();
        let edge = |to: &str| EdgeWrite {
            from: "src/a.ts#a".into(),
            to: to.into(),
            kind: "calls".into(),
            confidence: "exact".into(),
            lines: Some("[2]".into()),
        };
        write_edges(conn, "src/a.ts", &[edge("x"), edge("y")]).unwrap();
        write_edges(conn, "src/a.ts", &[edge("z")]).unwrap();
        assert_eq!(count(conn, "edges"), 1);
    }

    #[test]
    fn corpus_records_upsert_by_corpus_and_id() {
        let db = open();
        let conn = db.connection();
        write_file(conn, &file("README.md")).unwrap();
        let record = |text: &str| CorpusRecordWrite {
            corpus: "docs".into(),
            id: "1".into(),
            path: "README.md".into(),
            attrs: "{}".into(),
            text: Some(text.into()),
        };
        write_corpus_records(conn, &[record("one")]).unwrap();
        write_corpus_records(conn, &[record("two")]).unwrap();
        let text: String = conn
            .query_row("SELECT text FROM corpus_records", [], |row| row.get(0))
            .unwrap();
        assert_eq!((count(conn, "corpus_records"), text.as_str()), (1, "two"));
    }

    fn source(cards: usize) -> SourceWrite {
        SourceWrite {
            channel: "code".into(),
            path: "src/a.ts".into(),
            model: "m".into(),
            content_hash: "h".into(),
            transformer_version: "1".into(),
            dims: 2,
            new_dims: Some(2),
            cards: (0..cards)
                .map(|i| CardWrite {
                    id: format!("c{i}"),
                    group: format!("g{i}"),
                    card: "{}".into(),
                })
                .collect(),
            quarantined: vec!["{\"reason\":\"x\"}".into()],
        }
    }

    #[test]
    fn a_source_stores_each_vector_byte_for_byte() {
        let db = open();
        let conn = db.connection();
        let floats: [f32; 4] = [0.6, 0.8, 1.0, 0.0];
        let bytes: Vec<u8> = floats.iter().flat_map(|f| f.to_ne_bytes()).collect();
        write_source(conn, &source(2), &bytes).unwrap();
        let blob: Vec<u8> = conn
            .query_row(
                "SELECT vector FROM card_vectors WHERE id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(blob, bytes[8..16]);
        assert_eq!(count(conn, "cards"), 2);
        assert_eq!(count(conn, "card_vectors_raw"), 2);
        assert_eq!(count(conn, "card_quarantine"), 1);
        assert_eq!(count(conn, "vector_dims"), 1);
    }

    #[test]
    fn a_source_refuses_vectors_of_the_wrong_length() {
        let db = open();
        let conn = db.connection();
        let failure = write_source(conn, &source(2), &[0u8; 12]).unwrap_err();
        assert!(matches!(
            failure,
            SourceWriteError::VectorBytes {
                expected: 16,
                actual: 12,
                ..
            }
        ));
        assert_eq!(count(conn, "vector_sources"), 0);
    }
}
