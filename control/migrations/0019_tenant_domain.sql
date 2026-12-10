-- Keep the existing table, foreign keys and downstream triggers in place.
ALTER TABLE tenants ADD COLUMN domain TEXT NOT NULL DEFAULT '';
