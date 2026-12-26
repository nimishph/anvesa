export {
  allRows,
  getRow,
  MEMORY_DATABASE,
  type StoreBackup,
  StoreDatabase,
  type StoreOptions,
} from './database.ts';
export { MemoryIndexStore } from './memory-index-store.ts';
export { type Migration, SQLiteError, storeMigrations, storeSchemaVersion } from './native.ts';
export type { DriftReport, Misplaced, ShardSetOptions, ShardSummary } from './shard-set.ts';
export { ShardSet } from './shard-set.ts';
export type { ShardedIndexOptions, ShardedVectorOptions, ShardProvider } from './sharded.ts';
export { ShardedIndexStore, ShardedVectorStore, sourcePathOf } from './sharded.ts';
export { SqliteIndexStore } from './sqlite-index-store.ts';
export { SqliteVectorStore } from './sqlite-vector-store.ts';
export type {
  CallQuery,
  CallRecord,
  Confidence,
  CorpusQuery,
  EdgeQuery,
  EdgeRecord,
  FileFingerprint,
  FileListQuery,
  FileQuarantine,
  FileState,
  FileStatus,
  ImportQuery,
  ImportRecord,
  IndexedFile,
  IndexStats,
  IndexStore,
  QuarantineReason,
  StoredCorpusRecord,
  SymbolQuery,
} from './types.ts';
