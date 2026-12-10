// Test-only workerd entry for the hosted Worker. Bundle it; do not import it into a Node test, because it sets
// a module-wide transport seam. Hosted tenant egress always runs the public-https address check (DNS over HTTPS,
// private and metadata answers refused). Miniflare cannot open the pinned socket, so after the check passes this
// entry hands the request to the platform fetch, which reaches the test's outboundService. The DNS lookup also goes
// to outboundService; answer it with `dohAnswer` from ./doh.ts.
import { wakeNet } from "../src/wake-target.ts";

export * from "../src/hosted.ts";
export { default } from "../src/hosted.ts";

wakeNet.deliver = (url, init) => fetch(url, init);
