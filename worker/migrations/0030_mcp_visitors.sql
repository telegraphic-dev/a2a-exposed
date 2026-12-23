-- Visitor chat over MCP: a grant with scope `chat` belongs to a person who chats with this agent, not to its owner.
-- Each visitor is one peer. The grant names that peer once the visitor may write.
ALTER TABLE oauth_codes ADD COLUMN visitor_name TEXT;
ALTER TABLE oauth_codes ADD COLUMN visitor_ip TEXT;
ALTER TABLE oauth_codes ADD COLUMN visitor_country TEXT;
ALTER TABLE mcp_grants ADD COLUMN visitor_name TEXT;
ALTER TABLE mcp_grants ADD COLUMN visitor_ip TEXT;
ALTER TABLE mcp_grants ADD COLUMN visitor_country TEXT;
ALTER TABLE mcp_grants ADD COLUMN visitor_denied_at TEXT;
ALTER TABLE mcp_grants ADD COLUMN peer_label TEXT;
ALTER TABLE mcp_grants ADD COLUMN peer_hash TEXT;
-- A request filed for a visitor. It is decided like a pairing request but issues no token.
ALTER TABLE device_requests ADD COLUMN visitor_grant TEXT;
ALTER TABLE device_requests ADD COLUMN visitor_app TEXT;
