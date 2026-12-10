/** Answers a DNS-over-HTTPS query from `answers` (A records only). Returns null for any other request. */
export function dohAnswer(request: Request, answers: Record<string, string>): Response | null {
	const u = new URL(request.url);
	if (u.origin !== "https://cloudflare-dns.com" || u.pathname !== "/dns-query") return null;
	const ip = answers[u.searchParams.get("name") || ""];
	if (u.searchParams.get("type") === "AAAA" || !ip) return Response.json({ Status: ip ? 0 : 3, Answer: [] });
	return Response.json({ Status: 0, Answer: [{ type: 1, data: ip }] });
}
