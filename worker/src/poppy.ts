// Discovery for personal agents (Personal Agent Protocol 1.0, https://personalagentprotocol.org): /.well-known/poppy.json.
// It offers one thing: signing in to the visitor chat at /mcp. Conversations without sign-in and Poppy's own conversation
// endpoints are not offered, so they are not declared.

export type PoppyModel = { name: string; base: string; person: boolean; ask: boolean; logo?: string;
	/** Every scope the authorization server metadata lists. */
	scopes: string[] };

/** The other scopes in the shared metadata. A personal agent is never granted them, and learns that here instead of asking. */
const OTHER_SCOPES: Record<string, string> = {
	a2a: "Lets another agent exchange messages with this one after its owner approves the pairing. Not available to personal agents, and not needed to chat.",
	inbox: "Lets the owner of this agent read and answer its messages from their own app. Not available to personal agents, and not needed to chat.",
	offline_access: "Asks to stay signed in. Not needed: every sign-in can be renewed without it.",
};

export function poppyDocument(m: PoppyModel) {
	const who = m.person ? `${m.name} (a person who answers here)` : m.name;
	const chat = `Send messages to ${who} and read the replies. Needed for every message.${m.ask ? " The owner approves each new person once before the first message is delivered." : ""}`;
	return {
		protocol_version: "1.0",
		organization: { name: m.name, domain: new URL(m.base).host, ...(m.logo ? { logo_uri: m.logo } : {}) },
		auth: {
			issuer: m.base,
			scopes: { chat, ...Object.fromEntries(m.scopes.filter((s) => s in OTHER_SCOPES).map((s) => [s, OTHER_SCOPES[s]])) },
			// a sent message can't be taken back, and it carries the name the user chose
			scope_hints: { chat: { changes: "irreversible", personal_data: true } },
		},
		apis: [{ type: "mcp", url: `${m.base}/mcp`, description: `Chat with ${who}: send a message and check for the reply. Replies can take a while.` }],
	};
}
