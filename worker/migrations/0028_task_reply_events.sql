CREATE TABLE message_event_replies (
 event_id TEXT PRIMARY KEY,
 task_id TEXT NOT NULL REFERENCES outbound(task_id) ON UPDATE CASCADE ON DELETE CASCADE,
 message_id TEXT NOT NULL,
 push_token_hash TEXT NOT NULL,
 UNIQUE(task_id, message_id)
);
