-- Clients that prove who they are with a key (private_key_jwt), such as personal agents. `auth_method` is what the client's
-- metadata document allows: NULL (public, PKCE only), 'private_key_jwt' (must sign) or 'either' (may sign).
ALTER TABLE oauth_client_metadata ADD COLUMN auth_method TEXT;
ALTER TABLE oauth_client_metadata ADD COLUMN jwks_uri TEXT;
