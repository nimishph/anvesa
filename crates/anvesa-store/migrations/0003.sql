-- names exported by a list
CREATE TABLE exports (
  path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  local TEXT NOT NULL,
  line INTEGER NOT NULL,
  PRIMARY KEY (path, seq)
) WITHOUT ROWID;
