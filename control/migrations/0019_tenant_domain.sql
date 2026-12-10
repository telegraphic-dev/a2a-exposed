-- Keep the existing table, foreign keys and downstream triggers in place.
-- The original unique name column stores the label: name for the first domain,
-- name@domain for another. Existing names and IDs need no rewrite.
ALTER TABLE tenants ADD COLUMN domain TEXT NOT NULL DEFAULT ''
  CHECK (domain = '' OR (instr(name, '@') > 1 AND substr(name, instr(name, '@') + 1) = domain));
ALTER TABLE tenants ADD COLUMN tenant_name TEXT GENERATED ALWAYS AS (
  CASE WHEN domain = '' THEN name ELSE substr(name, 1, instr(name, '@') - 1) END
) VIRTUAL;
