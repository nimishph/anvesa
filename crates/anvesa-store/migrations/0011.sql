-- how crowded each card is, its mean similarity to its nearest cards (the first stage of symbol search)
CREATE TABLE card_hub (
  channel TEXT NOT NULL,
  id TEXT NOT NULL,
  mean REAL NOT NULL,
  PRIMARY KEY (channel, id),
  FOREIGN KEY (channel, id) REFERENCES cards(channel, id) ON DELETE CASCADE
) WITHOUT ROWID;
