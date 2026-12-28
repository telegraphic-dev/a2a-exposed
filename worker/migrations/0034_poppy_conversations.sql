-- Conversations of the Personal Agent Protocol ("Poppy"). Messages go to the inbox like any visitor's. These tables hold
-- what the inbox doesn't: the ordered event list a personal agent reads, conversation state, and accepted request ids.
CREATE TABLE IF NOT EXISTS poppy_conversations (
	id TEXT PRIMARY KEY,
	client_id TEXT NOT NULL,            -- owner: the agent, its id for the user, and the account that signed in
	user_id TEXT NOT NULL,
	account TEXT NOT NULL,
	parent_id TEXT,                     -- set on a Direct Conversation
	context_id TEXT,                    -- the inbox conversation, once a message was delivered
	handoff TEXT NOT NULL DEFAULT 'none',
	responder TEXT NOT NULL DEFAULT 'agent',
	closed INTEGER NOT NULL DEFAULT 0,
	context_json TEXT NOT NULL DEFAULT '{}',
	awaiting INTEGER NOT NULL DEFAULT 0, -- a message was turned back because the owner has not approved the visitor
	noticed INTEGER NOT NULL DEFAULT 0,  -- the agent was told that the answer comes later
	delivered_ms INTEGER NOT NULL DEFAULT 0,
	synced_seq INTEGER NOT NULL DEFAULT 0,
	updated_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS poppy_direct ON poppy_conversations(parent_id) WHERE parent_id IS NOT NULL AND closed = 0;
CREATE INDEX IF NOT EXISTS poppy_context ON poppy_conversations(context_id);
CREATE INDEX IF NOT EXISTS poppy_updated ON poppy_conversations(updated_ms);
CREATE TABLE IF NOT EXISTS poppy_events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	conversation_id TEXT NOT NULL,
	source TEXT,                        -- what the event was made from, so nothing is recorded twice
	created_at TEXT NOT NULL,
	body_json TEXT NOT NULL,
	UNIQUE (conversation_id, source)
);
CREATE INDEX IF NOT EXISTS poppy_events_conversation ON poppy_events(conversation_id, seq);
CREATE TABLE IF NOT EXISTS poppy_requests (
	client_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	request_id TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	path TEXT NOT NULL,
	body_hash TEXT NOT NULL,
	claimed_ms INTEGER NOT NULL,        -- when work on it started; 0 when it was refused and may be tried again
	done INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (client_id, user_id, request_id)
);
CREATE INDEX IF NOT EXISTS poppy_requests_conversation ON poppy_requests(conversation_id);
-- A personal agent gets a token for /mcp and a separate one for the agent's other endpoints. `resource` is the one its
-- sign-in named, or empty when it named none and may have both. NULL is a connection from before this migration: it may
-- have both too, and gets the /mcp token unless it asks for the other.
ALTER TABLE mcp_grants ADD COLUMN service_hash TEXT;
ALTER TABLE mcp_grants ADD COLUMN service_expires_ms INTEGER;
ALTER TABLE mcp_grants ADD COLUMN resource TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_grants_service ON mcp_grants(service_hash);
