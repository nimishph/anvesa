-- edge confidence and declared types
ALTER TABLE edges ADD COLUMN confidence TEXT NOT NULL DEFAULT 'exact';
UPDATE edges SET confidence = 'guess' WHERE kind = 'calls:name';
CREATE TABLE type_bindings (
  path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY (path, seq)
) WITHOUT ROWID;
