import m0034 from "../migrations/0034_poppy_conversations.sql?raw";
import m0033 from "../migrations/0033_client_keys.sql?raw";
import m0032 from "../migrations/0032_visitor_events.sql?raw";
import m0031 from "../migrations/0031_visitor_accounts.sql?raw";
import m0030 from "../migrations/0030_mcp_visitors.sql?raw";
import m0029 from "../migrations/0029_oidc_binding.sql?raw";
import m0028 from "../migrations/0028_task_reply_events.sql?raw";
import m0027 from "../migrations/0027_sealed_task_reply.sql?raw";
import m0026 from "../migrations/0026_pairing_trust.sql?raw";
import m0025 from "../migrations/0025_mcp_observations.sql?raw";
import m0024 from "../migrations/0024_mcp_tasks.sql?raw";
import m0023 from "../migrations/0023_peer_wake_batch.sql?raw";
import m0022 from "../migrations/0022_message_events.sql?raw";
// Inbox migrations bundled into the Worker. Vite inlines each `?raw` import.
// A new file in worker/migrations/ must be added here; storage tests check the two lists match.
import m0001 from "../migrations/0001_init.sql?raw";
import m0002 from "../migrations/0002_wake_budget.sql?raw";
import m0003 from "../migrations/0003_device_pairing.sql?raw";
import m0004 from "../migrations/0004_pairing_replace.sql?raw";
import m0005 from "../migrations/0005_facade_owners.sql?raw";
import m0006 from "../migrations/0006_mcp.sql?raw";
import m0007 from "../migrations/0007_cimd.sql?raw";
import m0008 from "../migrations/0008_oidc_txns.sql?raw";
import m0009 from "../migrations/0009_outbound_seen.sql?raw";
import m0010 from "../migrations/0010_conversation_peer.sql?raw";
import m0011 from "../migrations/0011_conversation_owner.sql?raw";
import m0012 from "../migrations/0012_conversation_peer_owner.sql?raw";
import m0013 from "../migrations/0013_reply_delivery.sql?raw";
import m0014 from "../migrations/0014_peer_address.sql?raw";
import m0015 from "../migrations/0015_outbound_source.sql?raw";
import m0016 from "../migrations/0016_wake_busy.sql?raw";
import m0017 from "../migrations/0017_wake_routing.sql?raw";
import m0018 from "../migrations/0018_sealed_pairing.sql?raw";
import m0019 from "../migrations/0019_claimed_callback.sql?raw";
import m0020 from "../migrations/0020_wake_receipts.sql?raw";
import m0021 from "../migrations/0021_outbound_pairing.sql?raw";
import type { Migration } from "./storage.ts";

export const MIGRATIONS: Migration[] = [
	{ name: "0001_init.sql", sql: m0001 },
	{ name: "0002_wake_budget.sql", sql: m0002 },
	{ name: "0003_device_pairing.sql", sql: m0003 },
	{ name: "0004_pairing_replace.sql", sql: m0004 },
	{ name: "0005_facade_owners.sql", sql: m0005 },
	{ name: "0006_mcp.sql", sql: m0006 },
	{ name: "0007_cimd.sql", sql: m0007 },
	{ name: "0008_oidc_txns.sql", sql: m0008 },
	{ name: "0009_outbound_seen.sql", sql: m0009 },
	{ name: "0010_conversation_peer.sql", sql: m0010 },
	{ name: "0011_conversation_owner.sql", sql: m0011 },
	{ name: "0012_conversation_peer_owner.sql", sql: m0012 },
	{ name: "0013_reply_delivery.sql", sql: m0013 },
	{ name: "0014_peer_address.sql", sql: m0014 },
	{ name: "0015_outbound_source.sql", sql: m0015 },
	{ name: "0016_wake_busy.sql", sql: m0016 },
	{ name: "0017_wake_routing.sql", sql: m0017 },
 { name: "0018_sealed_pairing.sql", sql: m0018 },
	{ name: "0019_claimed_callback.sql", sql: m0019 },
	{ name: "0020_wake_receipts.sql", sql: m0020 },
	{ name: "0021_outbound_pairing.sql", sql: m0021 },
	{ name: "0022_message_events.sql", sql: m0022 },
 { name: "0023_peer_wake_batch.sql", sql: m0023 },
	{ name: "0024_mcp_tasks.sql", sql: m0024 },
	{ name: "0025_mcp_observations.sql", sql: m0025 },
	{ name: "0026_pairing_trust.sql", sql: m0026 },
	{ name: "0027_sealed_task_reply.sql", sql: m0027 },
	{ name: "0028_task_reply_events.sql", sql: m0028 },
	{ name: "0029_oidc_binding.sql", sql: m0029 },
	{ name: "0030_mcp_visitors.sql", sql: m0030 },
	{ name: "0031_visitor_accounts.sql", sql: m0031 },
	{ name: "0032_visitor_events.sql", sql: m0032 },
	{ name: "0033_client_keys.sql", sql: m0033 },
	{ name: "0034_poppy_conversations.sql", sql: m0034 },
];
