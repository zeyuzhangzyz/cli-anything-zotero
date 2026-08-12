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
