-- MCP Events for visitors: an app asks to be told when the agent answers. `destination_enc` seals the callback URL and
-- its signing key. `scope` and `proof` are hashes that find a subscription again without opening it.
CREATE TABLE IF NOT EXISTS visitor_event_subs (
	id TEXT PRIMARY KEY,
	grant_label TEXT NOT NULL,
	conversation_id TEXT,
	scope TEXT NOT NULL,
	proof TEXT NOT NULL,
	destination_enc TEXT NOT NULL,
	verified_ms INTEGER NOT NULL,
	expires_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS visitor_event_subs_grant ON visitor_event_subs (grant_label, scope);
CREATE INDEX IF NOT EXISTS visitor_event_subs_expiry ON visitor_event_subs (expires_ms);
CREATE TABLE IF NOT EXISTS visitor_event_outbox (
	event_id TEXT NOT NULL,
	sub_id TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	body TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_ms INTEGER NOT NULL,
	PRIMARY KEY (event_id, sub_id)
);
CREATE INDEX IF NOT EXISTS visitor_event_outbox_due ON visitor_event_outbox (next_ms);
