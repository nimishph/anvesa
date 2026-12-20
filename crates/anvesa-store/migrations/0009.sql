-- vectors in a table of their own, so a search reads only vectors and not every card
CREATE TABLE card_vectors (
  channel TEXT NOT NULL,
  id TEXT NOT NULL,
  model TEXT NOT NULL,
  group_key TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  FOREIGN KEY (channel, id) REFERENCES cards(channel, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX card_vectors_card ON card_vectors(channel, id);
CREATE INDEX card_vectors_scan ON card_vectors(channel, model);
INSERT INTO card_vectors (channel, id, model, group_key, dims, vector)
  SELECT channel, id, model, group_key, dims, vector FROM cards ORDER BY channel, model, id;
DROP INDEX cards_scan;
ALTER TABLE cards DROP COLUMN vector;
ALTER TABLE cards DROP COLUMN dims;
