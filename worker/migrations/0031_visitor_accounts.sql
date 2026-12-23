-- Visitors of a hosted agent sign in with an account. One account is one peer, however many MCP apps it connects, and
-- an account the owner removed or declined stays out. `subject` is the issuer's pseudonym for this owner, stored hashed.
CREATE TABLE IF NOT EXISTS visitor_accounts (
	subject TEXT PRIMARY KEY,
	peer_label TEXT,
	peer_hash TEXT,
	denied_at TEXT
);
ALTER TABLE oauth_codes ADD COLUMN visitor_subject TEXT;
ALTER TABLE mcp_grants ADD COLUMN visitor_subject TEXT;
