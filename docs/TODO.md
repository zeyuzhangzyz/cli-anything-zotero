# Active TODO

Source of truth for **in-progress** work. Roadmap overview: [ROADMAP.md](./ROADMAP.md).

Legend: `[ ]` todo · `[~]` in progress · `[x]` done

---

## Now — post-1.2 polish

- [x] Safe-fork tests and documentation on `codex/safe-bridge`
- [x] Per-profile Bridge token and explicit Origin rejection
- [x] Remove public arbitrary-JS CLI command
- [x] Disable direct-SQLite CLI mutations
- [x] Make item deletion recoverable through Zotero Trash
- [x] Replace dynamic-code transport with versioned, allow-listed RPC
- [x] Require expiring plan IDs for trash, collection deletion, and merge
- [x] Add request schema validation, mutation replay protection, and token rotation
- [x] Add Node protocol tests for auth, origin, unknown op/fields, and replay
- [ ] Isolated-profile smoke test; no live-library mutation before user approval
- [ ] Add verified metadata + attachment-storage backup command before live merge

- [x] merge preview SQLite fallback
- [x] audit log (`audit path` / `audit tail`)
- [x] Live smoke: audit after write + merge preview
- [x] Skill mention audit

## Done — v1.5 DOCX + merge polish

- [x] `item merge` rich dry-run preview (attachments/tags/collections)
- [x] `docx cite` one-shot pipeline (`auto|static|dynamic`)
- [x] Live smoke: merge preview + docx cite static
- [x] Skill/docs for docx cite

## Done — v1.4 hygiene + 1.3 tail

- [x] `add url`
- [x] CSL-JSON / Crossref auto-import in `import json` / `add file`
- [x] `item duplicates --by doi|title|zotero`
- [x] `item merge --dry-run/--confirm`
- [x] `collection fetch-pdfs --resume`
- [x] Live smoke: add url + duplicates

## Done — v1.3.0 Ingest & PDF

- [x] `add doi|arxiv|file|bibtex|url`
- [x] `item fetch-pdf` OA cascade
- [x] `collection fetch-pdfs` + `--jsonl-progress` + `--resume`
- [x] attach/find-pdf result schema
- [x] Live smoke: add arxiv + fetch-pdf

## Done — v1.2.0 Agent contract

### Doctor & health
- [x] `zotero-cli app doctor [--json]` aggregates connector / local API / plugin / bridge
- [x] Write commands warn when plugin `<` bundled required version (`import doi` includes `plugin_warning`)

### Result contract
- [x] Shared helper module for success/error/partial payloads (`core/results.py`)
- [~] Import / attach / find-pdf use shared schema (import doi done; others next)
- [x] Exit codes: success=0, partial/error=1 (`exit_code_for`)

### Idempotency
- [x] Document and expose `--if-exists file|skip|duplicate` on DOI
- [x] Dedupe hit still applies tags/collection when `if-exists=file`

### Query fields for agents
- [x] Enrich collection/item listings with `DOI` + `hasPdf` (+ `date`) via SQLite
- [x] Prefer zero extra round-trips when SQLite can supply fields

### Docs / skill
- [x] README points to ROADMAP/TODO
- [x] SKILL.md: doctor first; import fallback chain
- [x] Delete outdated `ZOTERO.md`; slim package README

### Verification
- [x] Unit tests for doctor payload shape + result helpers
- [x] Live smoke: `app doctor` ready; collection items returns DOI/hasPdf

---

## Later

- [x] Package release v1.2.0
- [ ] Skill refresh (retry chains / command preference matrix)

## Cancelled / rejected

| Idea | Reason |
|------|--------|
| Degraded read-only mode when Zotero is closed | Product decision: **desktop Zotero running is a hard prerequisite**; no cloud/Web-API-only fallback as primary path |

---

## Retired / deleted plans

| Artifact | Action | Reason |
|----------|--------|--------|
| `ZOTERO.md` (repo root) | **Deleted 2026-07-22** | Pre-bridge operator doc; claimed JS privileged exec out of scope; Windows-only paths; contradicted current architecture |
| `cli_anything/zotero/README.md` (old 550-line harness guide) | **Replaced** with short pointer | Duplicated root README; outdated install paths (`zotero/agent-harness`) |
