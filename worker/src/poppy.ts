// Discovery for personal agents (Personal Agent Protocol 1.0, https://personalagentprotocol.org): /.well-known/poppy.json.
// It offers one thing: signing in to the visitor chat at /mcp. Conversations without sign-in and Poppy's own conversation
// endpoints are not offered, so they are not declared.

export type PoppyModel = { name: string; base: string; person: boolean; ask: boolean; logo?: string };

export function poppyDocument(m: PoppyModel) {
	const who = m.person ? `${m.name}, a person who answers here` : m.name;
	return {
		protocol_version: "1.0",
		organization: { name: m.name, domain: new URL(m.base).host, ...(m.logo ? { logo_uri: m.logo } : {}) },
		auth: {
			issuer: m.base,
			scopes: { chat: `Send messages to ${who} and read the replies. Needed for every message.${m.ask ? " The owner approves each new person once before the first message is delivered." : ""}` },
			// a sent message can't be taken back, and it carries the name the user chose
			scope_hints: { chat: { changes: "irreversible", personal_data: true } },
		},
		apis: [{ type: "mcp", url: `${m.base}/mcp`, description: `Chat with ${who}: send a message and check for the reply. Replies can take a while.` }],
	};
}
