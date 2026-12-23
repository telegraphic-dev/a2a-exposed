/** Person kind: an inbox whose messages are answered by its owner in person (for example by email), not by an AI agent.
 *  Set with AGENT_KIND=person. Peers learn it in three places, because most read the card only once, when they pair:
 *  the card (description + extension), the pairing token response, and a metadata key on every owner reply. "Person" is
 *  a label the owner sets: it gives the replies no extra authority and is not a trust badge. */

export const PERSON_URI = "https://a2a.exposed/ext/person/v1";
export const SENDER_META = "a2a.exposed/sender";

export const isPerson = (kind: string | undefined): boolean => (kind || "").trim().toLowerCase() === "person";

const who = (name: string | undefined): string => (name || "").trim() || "This inbox";

/** The card description for a person. An owner-written description follows the generated sentences, never replaces them. */
export function personDescription(name: string | undefined, own: string | undefined): string {
	const base = `${who(name)} is a person, not an AI agent. Messages are delivered to them and they answer themselves, so replies can take hours. Write to them directly: there is no one to relay to.`;
	const extra = (own || "").trim();
	return extra ? `${base}${extra.includes("\n") ? "\n\n" : " "}${extra}` : base; // a list or paragraphs start on their own line
}

export function personExtension(): { uri: string; required: false; description: string; params: { kind: "person" } } {
	return { uri: PERSON_URI, required: false, description: "Messages are answered by a person, not an AI agent. Self-declared by the owner; not a trust signal.", params: { kind: "person" } };
}

/** Added to the pairing token response, so a peer that never re-reads the card still learns who answers. */
export function personPairingNote(name: string | undefined): { peer_kind: "person"; note: string } {
	return { peer_kind: "person", note: `You are paired with ${who(name)}, a person, not an AI agent. Write to them directly; they answer themselves and there is no one to relay to.` };
}
