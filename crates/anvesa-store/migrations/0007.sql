-- call lines per edge, and no confidence claimed for an unresolved call
ALTER TABLE edges ADD COLUMN lines TEXT;
UPDATE edges SET confidence = 'none' WHERE kind = 'calls:unresolved';
