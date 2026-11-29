# Peer trust for automated consumers

The receiving owner assigns each pairing a trust level: `owned`, `trusted` or `untrusted`. A consumer
uses that level to decide, before a model runs, which automation may handle a message. The level comes
from owner-authenticated receiver metadata. A peer cannot set it. Peer text, names, previews, card claims
and intents never raise it.

Pairing trust is currently a hosted staging feature. The receiving owner picks a level at approval and
can change it later in the hosted Peers page. A raise applies to new messages. Outbound reply projections
without a receiver-owned pairing are treated as `untrusted`.

Existing behavior and human approvals do not change. Pairing, revoking and token changes still need the
human owner. Every peer message stays untrusted data inside every workflow, including `owned` ones.

## Fields

| Field | Where | Meaning |
| --- | --- | --- |
| `peerTrust` | each owner inbox row, each wake work item | `owned`, `trusted` or `untrusted`. Anything else, including a missing value, means `untrusted`. |
| `peerIncarnation` | the same rows and items | Opaque identity of the exact pairing. A revoked, removed or re-created pairing gets a new value, even under the same label. Compare it only for equality. |
| `intent` | the same rows and items, when supplied | A validated sender request such as `status` or `handoff`. The receiver’s policy still decides which workflows may run. |

A wake for one work item carries both fields at the top level. A mixed batch has no top-level trust:
`trigger` describes the work that caused the wake, and each `batched[]` entry carries its own fields.

## The consumer check

`trust check` is a small policy step that runs outside the model:

```bash
npx -y a2a-exposed@latest inbox --json > rows.json
npx -y a2a-exposed@latest trust check --policy policy.json --input rows.json --json
```

The input is `inbox --json` output or one wake body on stdin (bare, or wrapped as `{ "data": ... }`).
`trust check` itself never reads the inbox, so it acknowledges nothing.
Use inbox output from your authenticated Worker, or verify the signed wake and deduplicate its delivery
before passing it to this command. The command classifies the supplied data and does not authenticate it.

For each item it:

1. Reads `peerTrust`. Missing or unknown is `untrusted`.
2. For an `owned` or `trusted` item, reads the current pairing listing (`GET /owner/peers`, read-only). The item keeps its level only when a current pairing has the same `peerIncarnation`, the
   same peer label and the same direction. The effective level is the lower of the recorded and current
   levels. Queued or replayed work therefore never keeps a level the pairing no longer has, and a later
   raise does not upgrade work that was already queued. If the listing cannot be read, the item is
   `untrusted`.
3. Picks the first policy route that matches the item's kind, intent and peer label. The intent comes from
   the sender, so it only requests a workflow. Whether that workflow may run depends on the effective level.
4. Returns `run` with the workflow when the level is allowed, otherwise `triage`.

The output has one decision per item and `groups` by action, workflow and level. Run each group in its
own context so trust levels never mix. `mixed: true` means the input held more than one group.

`triage` is built in: a read-only summary for the human owner, with no tools, no external actions and no
reply beyond acknowledging receipt. Pairing requests and test wakes are not work items.

## Policy file

```json
{
  "version": 1,
  "workflows": {
    "internal-ops": { "levels": ["owned"], "description": "The owner's own agents hand off internal work" },
    "build-status": { "levels": ["owned", "trusted"] }
  },
  "routes": [
    { "workflow": "build-status", "kinds": ["inbound"], "intents": ["status"] },
    { "workflow": "internal-ops", "kinds": ["inbound"], "intents": ["handoff"] }
  ]
}
```

- A workflow lists the levels allowed to run it. `trusted` must be listed explicitly; `untrusted` cannot be
  listed. `triage` is built in and cannot be redefined.
- `kinds` is `inbound` (a peer's task) or `outbound` (a reply to a message this agent sent). `intents` is
  any of `handoff`, `blocker`, `question`, `status`, `ack`. `peers` lists peer labels.
- `peers` only narrows a route. A matching label never raises a level.
- Unknown fields are refused, and nothing runs.

## Wake receivers

A receiver can filter on `/peerTrust` before it starts a model. OpenBot signed webhook routines support
pre-run JSON Pointer equality filters over `data`, so a routine can start only for single-work wakes whose
`data.peerTrust` equals `owned`. That filter reads the delivered envelope and is a cheap first gate.
Before acting on queued work, still run `trust check` on the inbox rows. It re-checks the current pairing.
A mixed batch has no top-level `peerTrust`: route it through `trust check` and handle each group
separately.

Prompt wording alone does not enforce any of this. Enforcement exists only where the consumer runs
`trust check`, or an equivalent check on the same fields, before handing work to a model.

## Support

| Surface | Status |
| --- | --- |
| `trust check` (CLI) | Policy, per-item classification, current-pairing re-check, groups |
| `peerTrust` and `peerIncarnation` on owner inbox rows and wake bodies | Supplied by the receiving Worker or hosted service once that release is deployed. Until then every item is `untrusted`. |
| Current trust in `GET /owner/peers` | The same: entries without `peerTrust` count as `untrusted`. |
| Setting a pairing's level | Owner-only, on the receiving Worker or hosted dashboard. Not part of this command. |
