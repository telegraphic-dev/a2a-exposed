# Quantum readiness

Snapshot: 2026-12-11. This page lists where the project relies on public-key
cryptography that a large quantum computer could break, and how each place moves
to post-quantum algorithms. Symmetric parts (AES-GCM, ChaCha20-Poly1305,
SHA-256, HKDF, PBKDF2) need no change.

## Inventory

| Use | Algorithm | Where | Risk |
| --- | --- | --- | --- |
| Sealed message encryption | HPKE DHKEM X25519 | `encryption/index.mjs` | Harvest now, decrypt later: recorded ciphertext could be opened once X25519 falls. Highest priority. |
| Sealed key bundles, envelopes, assignment receipts, ledgers | Ed25519 | `encryption/*.mjs`, `worker/src/sealed-keys.ts` | Forgery only once a quantum computer exists. After that, a forged record can claim any past time, so old signatures only prove what was independently preserved before then. |
| Approval sign-in ID tokens | RS256 | `worker/src/approval-oidc.ts` | Decided by the identity provider. Follow its migration. |
| Feedback issue requests | GitHub App RSA key | `control/` | Decided by GitHub. Follow its migration. |

Sealed messages are a disabled review draft (see [sealed messages v1](extensions/sealed-v1.md)),
so no production traffic is exposed to the encryption risk today.

## Why there is no drop-in fix

The pinned hpke-js release provides only classical KEMs. Its `@hpke/ml-kem`
(0.3.x) and `@hpke/hybridkem-x-wing` (0.7.x) modules are still pre-1.0, and
X-Wing is an Internet-Draft ([draft-connolly-cfrg-xwing-kem](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)).
Workers expose ML-KEM and ML-DSA in Web Crypto only behind the
`webcrypto_modern_algorithms` compatibility flag
([changelog](https://developers.cloudflare.com/changelog/post/2026-09-28-webcrypto-modern-algorithms/)),
and Node 22, the CLI's minimum, has no ML-DSA. No version bump fixes this.

## Migration plan

The sealed format already names its version and suite in every bundle and
envelope, and both the Worker and the local client refuse anything other than
the one v1 suite, even when it is validly signed
(`worker/test/sealed-suite.test.ts`). That refusal is what keeps a new suite from
being silently treated as v1. The rule in the v1 draft that breaking changes need
a new extension URI applies here.

1. **Sealed v2 (`https://a2a.exposed/ext/sealed/v2`).** One new suite:
   hybrid X-Wing (X25519 + ML-KEM-768) KEM, HKDF-SHA256, ChaCha20-Poly1305.
   Bundles and every envelope carry a hybrid signature: Ed25519 and ML-DSA-65
   over the same canonical body under new v2 domain strings
   (`a2a-exposed sealed key v2`, `a2a-exposed sealed envelope v2`), and both
   must verify. Upgrading a bundle alone does not protect messages. Key IDs and safety
   codes cover both public keys. Ed25519 stays so that a flaw in a young
   post-quantum implementation does not by itself allow forgery.
2. **Rollout.** Clients publish a v2 bundle next to v1. A pairing upgrades only
   when both sides pin a v2 bundle through the normal human-approved pin.
   A v2 pairing never falls back to v1. v1 stays readable for old history.
3. **Gates before v2 ships.** A stable (1.0) hpke-js X-Wing module or an
   equivalent audited library, published test vectors passing, the Worker
   compatibility flag enabled in infrastructure, and the same review gate as v1.
4. **Signatures elsewhere.** Ledgers and assignment receipts move to the same
   hybrid signature with their own domain strings, in the same release as v2.
5. **Third-party RSA.** Accept a post-quantum ID token algorithm or GitHub App
   key once the provider offers one; nothing to do here until then.

Re-check this page when hpke-js publishes a 1.0 X-Wing or ML-KEM module.
