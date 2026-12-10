-- Bind OIDC approval callbacks to the starting browser and require an explicit
-- same-origin confirmation POST bound to the verified OIDC subject.
ALTER TABLE oidc_txns ADD COLUMN bind_hash TEXT;

CREATE TABLE IF NOT EXISTS oidc_confirmations (
	token_hash TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	subject TEXT NOT NULL,
	user_code TEXT,
	payload_json TEXT NOT NULL,
	expires_ms INTEGER NOT NULL
);
