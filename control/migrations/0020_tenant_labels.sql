-- Unreleased builds which already ran the original 0019 stored raw names
-- in both domains. Normalize only those secondary-domain names.
UPDATE tenants
  SET name = name || '@' || domain
  WHERE domain <> '' AND instr(name, '@') = 0;

-- The original name column remains the unique label. Owner and data-plane
-- operations that build a host use the unqualified tenant_name.
ALTER TABLE tenants ADD COLUMN tenant_name TEXT GENERATED ALWAYS AS (
  CASE WHEN domain = '' THEN name ELSE substr(name, 1, instr(name, '@') - 1) END
) VIRTUAL CHECK (
  domain = '' OR (instr(name, '@') > 1 AND substr(name, instr(name, '@') + 1) = domain)
);

-- The original 0019 recreated this trigger for unqualified names. Both upgrade
-- paths now compare the same label directly.
DROP TRIGGER IF EXISTS tenants_released_name_hold;
CREATE TRIGGER tenants_released_name_hold
BEFORE INSERT ON tenants
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM released_tenant_names
  WHERE name = NEW.name
    AND owner_account_id != NEW.owner_account_id
    AND hold_until > NEW.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'name_held');
END;
