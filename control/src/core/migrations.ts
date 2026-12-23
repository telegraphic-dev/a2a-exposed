// Control D1 migrations, in the same order `cf d1 migrations apply` runs them.
// The same files ship in this package at CONTROL_MIGRATIONS_DIR for `--dir`.
import m0001 from "../../migrations/0001_auth.sql?raw";
import m0002 from "../../migrations/0002_tenants.sql?raw";
import m0003 from "../../migrations/0003_oidc.sql?raw";
import m0004 from "../../migrations/0004_device.sql?raw";
import m0005 from "../../migrations/0005_agent_limit.sql?raw";
import m0006 from "../../migrations/0006_agent_limit_account.sql?raw";
import m0007 from "../../migrations/0007_outbox_lock.sql?raw";
import m0008 from "../../migrations/0008_account_provider.sql?raw";
import m0009 from "../../migrations/0009_feedback_rate.sql?raw";
import m0010 from "../../migrations/0010_cloudflare_grant.sql?raw";
import m0011 from "../../migrations/0011_cloudflare_inbox.sql?raw";
import m0012 from "../../migrations/0012_cloudflare_inbox_tag.sql?raw";
import m0013 from "../../migrations/0013_cloudflare_inbox_wizard.sql?raw";
import m0014 from "../../migrations/0014_cloudflare_inbox_agent.sql?raw";
import m0015 from "../../migrations/0015_cloudflare_grant_access.sql?raw";
import m0016 from "../../migrations/0016_tenant_limits_and_rate.sql?raw";
import m0017 from "../../migrations/0017_released_names.sql?raw";
import m0018 from "../../migrations/0018_clear_ready_cf_refresh.sql?raw";
import m0019 from "../../migrations/0019_tenant_domain.sql?raw";
import m0020 from "../../migrations/0020_tenant_labels.sql?raw";
import m0021 from "../../migrations/0021_tenant_host_labels.sql?raw";
import m0022 from "../../migrations/0022_person_card.sql?raw";

export interface ControlMigration {
	name: string;
	sql: string;
}

/** Path of the migration directory inside the `@a2a-exposed/control-core` package. */
export const CONTROL_MIGRATIONS_DIR = "control/migrations";

export const CONTROL_MIGRATIONS: readonly ControlMigration[] = [
	{ name: "0001_auth.sql", sql: m0001 },
	{ name: "0002_tenants.sql", sql: m0002 },
	{ name: "0003_oidc.sql", sql: m0003 },
	{ name: "0004_device.sql", sql: m0004 },
	{ name: "0005_agent_limit.sql", sql: m0005 },
	{ name: "0006_agent_limit_account.sql", sql: m0006 },
	{ name: "0007_outbox_lock.sql", sql: m0007 },
	{ name: "0008_account_provider.sql", sql: m0008 },
	{ name: "0009_feedback_rate.sql", sql: m0009 },
	{ name: "0010_cloudflare_grant.sql", sql: m0010 },
	{ name: "0011_cloudflare_inbox.sql", sql: m0011 },
	{ name: "0012_cloudflare_inbox_tag.sql", sql: m0012 },
	{ name: "0013_cloudflare_inbox_wizard.sql", sql: m0013 },
	{ name: "0014_cloudflare_inbox_agent.sql", sql: m0014 },
	{ name: "0015_cloudflare_grant_access.sql", sql: m0015 },
	{ name: "0016_tenant_limits_and_rate.sql", sql: m0016 },
	{ name: "0017_released_names.sql", sql: m0017 },
	{ name: "0018_clear_ready_cf_refresh.sql", sql: m0018 },
	{ name: "0019_tenant_domain.sql", sql: m0019 },
	{ name: "0020_tenant_labels.sql", sql: m0020 },
	{ name: "0021_tenant_host_labels.sql", sql: m0021 },
	{ name: "0022_person_card.sql", sql: m0022 },
];
