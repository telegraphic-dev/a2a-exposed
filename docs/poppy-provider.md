# Personal Agent Protocol provider feasibility

Since this review, the Worker serves a 1.0 discovery document and lets personal agents sign in to the visitor chat over MCP. See [Personal agents](mcp.md#personal-agents). Native Poppy conversations and sessions are still not implemented, and the rest of this page is about them as reviewed for 0.2.

[Issue 111](https://github.com/telegraphic-dev/a2a-exposed/issues/111) asks whether an existing inbox can serve as a Company for a visiting Personal Agent. This review covers [draft 0.2](https://personalagentprotocol.org/docs/0.2/spec) and public commit `77537b5d63e2cb403e8e30764818bc2d53ee7124`. Neither path is ready to advertise. The evidence below is static. Deployment behavior and any external Company issuer are unverified.

This review answers issue #111 for archived version 0.2. Its fixtures cover 0.2 only and provide no evidence of 1.0 compatibility. For new implementation planning, use the published [1.0 specification](https://personalagentprotocol.org/docs/1.0/spec). The [official changelog](https://personalagentprotocol.org/docs/changelog) lists 1.1 as a draft.

| Capability | Finding at the reviewed revision |
| --- | --- |
| [Discovery and issuer linkage](https://personalagentprotocol.org/docs/0.2/spec#discovery) | **Absent on both paths.** The [Worker router](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/worker/src/index.ts#L5424-L5456) serves A2A, MCP and OAuth metadata. It has no Poppy 0.2 discovery document binding the serving host to the organization and the exact issuer back to that domain through `poppy_domains`. |
| [Company sessions](https://personalagentprotocol.org/docs/0.2/spec#sessions) | **Absent on both paths.** The source documents [owner-approved MCP grants](mcp.md#authorization) and [peer-scoped conversations](protocol.md). Neither demonstrates starting a signed-out session for a particular agent and user, upgrading it with delegated account scopes, or the Poppy session-token lifecycle. An issuer choice remains open. |
| [MCP API](https://personalagentprotocol.org/docs/0.2/spec#apis) | **Demonstrated transport, absent Poppy API access.** The [remote Worker connector](mcp.md) implements Streamable HTTP and [negotiates 2025-06-18 or later](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/worker/src/mcp.ts#L11-L16). Its existing tools operate for the owner. A listed MCP API must accept Company Session Tokens. The draft permits Bearer for MCP without DPoP support only for the exact MCP resource. Local stdio supplies no remote endpoint. |
| [Native messages](https://personalagentprotocol.org/docs/0.2/spec#sending-messages) | **Demonstrated A2A storage, absent native wire contract.** [Peer contexts, task history and reply deduplication](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/docs/protocol.md#L28-L38) are reusable inputs. The router has no Poppy conversation collection, message POSTs or corresponding 201/202 responses. Draft 0.2 defines the native conversation type as `poppy`. |
| [Conversation events](https://personalagentprotocol.org/docs/0.2/spec#reading-events) | **Absent.** The [committed-message outbox](message-events.md#event-and-acknowledgement) carries metadata and retries delivery. Native reads need ordered messages and state changes, opaque resume cursors, wait and pagination. JSON reads suffice without SSE. |
| [Attribution and lifecycle](https://personalagentprotocol.org/docs/0.2/spec#status) | **Absent as native behavior.** A2A task state and peer/agent roles do not establish Poppy message authorship, independent responder changes, handoff, linked direct conversations or idempotent close. Whether a particular inbox can supply authoritative human authorship is **unverified**. |

## Offline text exchange

Static fixtures only. The two synthetic rows below follow the [history schema](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/worker/migrations/0001_init.sql#L34-L47), [inbound insert](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/worker/src/index.ts#L1263-L1267) and [ordinary owner reply insert](https://github.com/telegraphic-dev/a2a-exposed/blob/77537b5d63e2cb403e8e30764818bc2d53ee7124/worker/src/index.ts#L2943-L2948). No handler ran. Both rows belong to peer `sample`, context `ctx1`, task `t1`.

```json
[{"seq":21,"ts":"2026-01-01T12:00:00Z","dir":"in","role":"user","state":"submitted","text":"Is pickup available?","data_json":"{\"messageId\":\"m1\"}","context_id":"ctx1","task_id":"t1","peer":"sample"},{"seq":22,"ts":"2026-01-01T12:01:00Z","dir":"out","role":"agent","state":"completed","text":"Yes.","data_json":null,"context_id":"ctx1","task_id":"t1","peer":"sample"}]
```

The following is an expected draft event page for this exchange. Assume an open, idle conversation with an automated responder throughout these first two messages. The A2A task becoming completed does not close the conversation.

```json
{"conversation_id":"c1","events":[{"id":"e1","type":"message","created_at":"2026-01-01T12:00:00Z","message":{"id":"m1","role":"user","sender":"agent","text":"Is pickup available?"}},{"id":"e2","type":"message","created_at":"2026-01-01T12:01:00Z","message":{"id":"m2","role":"company","sender":"agent","text":"Yes."}}],"cursor":"e2","has_more":false,"status":"idle","responder":"agent"}
```

Before any further event, two reads after `e1` return this identical page:

```json
{"conversation_id":"c1","events":[{"id":"e2","type":"message","created_at":"2026-01-01T12:01:00Z","message":{"id":"m2","role":"company","sender":"agent","text":"Yes."}}],"cursor":"e2","has_more":false,"status":"idle","responder":"agent"}
```

A read after `e2` at that point returns:

```json
{"conversation_id":"c1","events":[],"cursor":"e2","has_more":false,"status":"idle","responder":"agent"}
```

If a person then takes over without speaking, a read after the same `e2` instead returns:

```json
{"conversation_id":"c1","events":[{"id":"e3","type":"state","created_at":"2026-01-01T12:02:00Z","status":"idle","responder":"human"}],"cursor":"e3","has_more":false,"status":"idle","responder":"human"}
```

For this plaintext pair, history supplies the text, timestamps, row order, peer/context grouping and inbound message ID. Direction and role identify the two sides given this provider orientation. The ordinary reply history row omits the reply message ID, although the task separately stores its message. Neither row records who composed the words. Task state does not determine conversation status or the current responder.

The example assigns the public conversation and event IDs, reply ID, authorship, status and responder. The responder-only transition, including its time, has no corresponding history row. A row sequence can order the two message candidates, but cannot resume after a missing transition. Cursor and pagination values here describe the complete synthetic event list. A native bridge would need additional facts to produce that list from actual traffic.
