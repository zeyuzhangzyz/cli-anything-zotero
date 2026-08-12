# Progress

## 2026-08-12 - Safe Bridge prototype

Status: done
Branch: `codex/safe-bridge`
Base commit: `e42a930e9374422c9966a38e477adec71436a61e`
Machine: local Windows workstation

Summary:

- Audited upstream architecture and isolated the high-risk mutation surfaces.
- Established that modifying upstream is preferable to a rewrite because the
  CLI, import/export, DOCX, and test infrastructure are reusable while the
  dangerous boundary is concentrated in a small number of files.
- Added per-profile Bridge token embedding and authenticated requests.
- Removed the public arbitrary-JavaScript command and disabled CLI direct-SQLite
  writes.
- Changed item deletion to Zotero Trash and prevented collection deletion from
  deleting its items.
- Verified the current tree with `146 passed, 4 skipped`; the skipped tests are
  live/desktop write E2E paths that were not authorized for this prototype.
- Verified Python byte compilation, Bridge JavaScript syntax, and
  `git diff --check`.
- No plugin was installed into the live Zotero profile and no live library data
  was changed.

Next:

- Complete local tests with an isolated temporary profile.
- Replace eval transport with an allow-listed RPC protocol in a follow-up phase.
- Present the test result and proposed fork/publication path to the user before
  any live installation or library operation.

## 2026-08-12 - Allow-listed RPC migration

Status: done (isolated desktop E2E pending)
Branch: `codex/safe-bridge`
Machine: local Windows workstation

Summary:

- Replaced the privileged dynamic-code endpoint with `/cli-bridge/rpc`, a
  versioned, authenticated, static operation registry.
- Added strict request/parameter validation, response correlation, Origin
  rejection, a 1 MiB body limit, per-request mutation replay protection, and
  token rotation on each XPI build.
- Converted item trash, collection trash, and duplicate merge into expiring
  plan/execute operations. Stale snapshots fail closed; collection items are
  retained; item, collection, and merge removals go to Zotero Trash.
- Moved DOCX integration, notes, import, attachment, collection, search, and
  sync actions to typed RPC calls; removed production dynamic-code call sites.
- Made plugin installation an explicit Zotero UI action and stopped writing the
  generated XPI directly into the live profile's extensions directory.
- Hardened audit writes with flush/fsync and recorded plan/RPC identifiers for
  risky operations.
- Added a Node protocol harness covering authentication, Origin rejection,
  malformed/unknown requests, replay, and request-ID conflicts.
- Verification: `148 passed, 4 skipped` after the RPC migration; skipped tests
  remain live Zotero/desktop write E2E and were not authorized. JavaScript
  syntax, Python compilation, and production source scans also passed.
- No plugin was installed into the live Zotero profile and no live library data
  was changed.

Next:

- Publish the hardened branch to a user-owned GitHub fork.
- Before any real library operation, run a separate isolated-profile desktop
  E2E and add a verified metadata + attachment-storage backup command.
