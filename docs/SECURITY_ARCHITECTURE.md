# Security architecture

## Boundary

The Python CLI may perform local read-only inspection, but every operation that
touches Zotero's privileged JavaScript APIs must cross one authenticated,
versioned RPC endpoint. No request field is ever interpreted as JavaScript.

```json
{
  "apiVersion": 1,
  "requestId": "4f8c1d65-2ea9-4f2a-a56e-20d63685ec14",
  "op": "v1.item.updateTags",
  "params": {
    "libraryID": 1,
    "itemKey": "ABCD1234",
    "add": ["reviewed"],
    "remove": []
  }
}
```

The plugin dispatches `op` through a static table. It rejects unknown request
or parameter fields, invalid types, oversized bodies, unsupported versions,
missing authentication, and duplicate request IDs with conflicting payloads.

## Operation levels

| Level | Meaning | Policy |
|---|---|---|
| `R` | Read-only | Authenticated; bounded result size |
| `M` | Reversible or additive mutation | Authenticated; request-ID idempotency; audit metadata |
| `M+` | Destructive or structurally risky mutation | Separate expiring plan and execute calls; stale plans fail closed |

`M+` initially includes moving an item or collection to Trash and merging
items. Trashing a collection always retains its items. Permanent item or
collection erasure is not exposed.

## Plan protocol

1. `*.plan` returns the current item/collection summaries, exact effects,
   `planId`, and expiry time.
2. The user or calling agent presents that result for approval.
3. `*.execute` accepts only `planId`. The plugin recomputes the snapshot and
   refuses a changed or expired plan.
4. A successful execute consumes the plan. Replaying the same RPC `requestId`
   returns the cached response and does not repeat the mutation.

Plans live only in the active Zotero process. Restarting Zotero invalidates all
plans, which is safer than silently persisting stale authority.

## Token model

Installing or rebuilding the XPI rotates a high-entropy profile token. The
Python client reads it from the selected Zotero profile and sends it only in an
HTTP header. It is never accepted from a CLI argument and must never be logged.
The token protects against anonymous local callers; it is not a sandbox against
malicious software running as the same OS user.

## Installation gate

The plugin must not be installed into the user's live profile until all of the
following are true:

- repository scans find no `eval`, `new Function`, dynamic script execution, or
  public arbitrary-code command;
- every privileged command maps to a documented static RPC operation;
- unit and fake-server tests pass;
- isolated-profile write E2E covers all `M` and `M+` operations, including
  idempotent replay, stale plans, audit records, and recovery;
- any realistic-library test uses a fully isolated copy with sync disabled and
  credentials removed; Zotero is closed while copying `zotero.sqlite` and
  `storage/`;
- a verified backup covers both metadata and attachment storage.
