-- An agent on another tenant domain is named by its host (alice.example.com),
-- not alice@example.com. A tenant name has no dot, so the first dot ends it.
-- The generated column and its check read the separator, so they are rebuilt.
ALTER TABLE tenants DROP COLUMN tenant_name;

UPDATE tenants
  SET name = replace(name, '@', '.')
  WHERE domain <> '' AND instr(name, '@') > 0;

UPDATE released_tenant_names
  SET name = replace(name, '@', '.')
  WHERE instr(name, '@') > 0;

ALTER TABLE tenants ADD COLUMN tenant_name TEXT GENERATED ALWAYS AS (
  CASE WHEN domain = '' THEN name ELSE substr(name, 1, instr(name, '.') - 1) END
) VIRTUAL CHECK (
  domain = '' OR (instr(name, '.') > 1 AND substr(name, instr(name, '.') + 1) = domain)
);
