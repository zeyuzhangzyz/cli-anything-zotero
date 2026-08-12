# Project-specific agent notes

This repository is a security-focused fork prototype of
`PiaoyangGuohai1/cli-anything-zotero`, pinned initially to upstream commit
`e42a930e9374422c9966a38e477adec71436a61e` (v1.2.1).

## Safety invariants

- Do not install the plugin into or mutate a live Zotero profile without the
  user's explicit approval after presenting a dry-run report.
- Keep SQLite access read-only. Public CLI paths must never call the direct
  SQLite write helpers.
- Do not expose arbitrary JavaScript as a CLI command.
- Item deletion must move the item to Zotero Trash, not call `eraseTx()`.
- Collection deletion must retain the collection's items.
- Duplicate detection and merge must default to report/dry-run and require
  explicit confirmation for every mutating phase.

## Local development

- Windows checkout: `C:/Users/lingxueyi/Documents/github/cli-anything-zotero-safe`
- Development branch: `codex/safe-bridge`
- Use the bundled Python 3.12 runtime through `uv`; set `PYTHONUTF8=1` and
  `PYTHONIOENCODING=utf-8` on Windows to keep subprocess tests UTF-8 clean.
- Unit tests use temporary Zotero profiles and the fake HTTP server. Live write
  E2E remains disabled unless separately and explicitly authorized.

Project status is tracked in `docs/ROADMAP.md`, `docs/TODO.md`, `PROGRESS.md`,
and `RUNS.md`.
