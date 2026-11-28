//! The index schema, as an ordered list of migrations. A database records how many it has had
//! applied (`PRAGMA user_version`); opening applies the rest, each in its own transaction. A
//! migration is never edited once released: change the schema by appending one, as a new file in
//! `migrations/`.

/// One step of the schema.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: u32,
    pub description: &'static str,
    pub sql: &'static str,
    /// Rewrite the file after this migration, to give back the pages it freed, when this query
    /// returns a row: when there was data to move, not when the index is new.
    pub vacuum_if: Option<&'static str>,
}

macro_rules! migration {
    ($version:literal, $file:literal, $description:literal) => {
        Migration {
            version: $version,
            description: $description,
            sql: include_str!(concat!("../migrations/", $file)),
            vacuum_if: None,
        }
    };
    ($version:literal, $file:literal, $description:literal, vacuum_if: $query:literal) => {
        Migration {
            version: $version,
            description: $description,
            sql: include_str!(concat!("../migrations/", $file)),
            vacuum_if: Some($query),
        }
    };
}

pub const MIGRATIONS: &[Migration] = &[
    migration!(1, "0001.sql", "index tables and vector tables"),
    migration!(2, "0002.sql", "parameter names on symbols"),
    migration!(3, "0003.sql", "names exported by a list"),
    migration!(4, "0004.sql", "variables that are only another name"),
    migration!(5, "0005.sql", "corpus records from adapters"),
    migration!(6, "0006.sql", "edge confidence and declared types"),
    migration!(
        7,
        "0007.sql",
        "call lines per edge, and no confidence claimed for an unresolved call"
    ),
    migration!(
        8,
        "0008.sql",
        "card groups are scoped to their source, so equal group names in two files stay apart"
    ),
    // A `WITHOUT ROWID` row keeps about 1 KB on its page and spills the rest, so a card with its
    // vector took a page and an overflow page, and a search read both for every card. A rowid
    // table keeps up to ~4 KB on the page: a 384- or 768-float vector and its keys fit, and a scan
    // reads vectors packed together. Cards are read back only for the winners.
    migration!(
        9,
        "0009.sql",
        "vectors in a table of their own, so a search reads only vectors and not every card",
        vacuum_if: "SELECT 1 FROM card_vectors LIMIT 1"
    ),
    migration!(
        10,
        "0010.sql",
        "experimental: each vector as the encoder made it, so a vector searched with graph propagation can be rebuilt"
    ),
    migration!(
        11,
        "0011.sql",
        "how crowded each card is, its mean similarity to its nearest cards (the first stage of symbol search)"
    ),
];

/// The schema version a database has once fully migrated.
pub const SCHEMA_VERSION: u32 = MIGRATIONS[MIGRATIONS.len() - 1].version;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_count_up_from_one_without_gaps() {
        for (index, migration) in MIGRATIONS.iter().enumerate() {
            assert_eq!(migration.version as usize, index + 1);
            assert!(!migration.sql.trim().is_empty());
        }
        assert_eq!(SCHEMA_VERSION as usize, MIGRATIONS.len());
    }
}
