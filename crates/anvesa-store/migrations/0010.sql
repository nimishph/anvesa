-- experimental: each vector as the encoder made it, so a vector searched with graph propagation can be rebuilt
CREATE TABLE card_vectors_raw (
  channel TEXT NOT NULL,
  id TEXT NOT NULL,
  vector BLOB NOT NULL,
  PRIMARY KEY (channel, id),
  FOREIGN KEY (channel, id) REFERENCES cards(channel, id) ON DELETE CASCADE
) WITHOUT ROWID;
INSERT INTO card_vectors_raw (channel, id, vector)
  SELECT channel, id, vector FROM card_vectors;
