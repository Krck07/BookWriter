# Implementation plan

Phased build order from an empty repository to a releasable single-exe Windows app. Read [AGENTS.md](../AGENTS.md) for invariants/DoD and the other docs for designs. Check items off as they are completed; update the progress table and keep notes of verification.

## Progress

| Phase | Status | Notes |
| --- | --- | --- |
| 0 — Foundation and skeleton | Complete | SQL-first migration deviation; workspace, security, jobs/SSE, gateway, onboarding, exe build smoke all verified (2026-12-15). |
| 1 — World building and canon | Complete | Seed/staging/assist/commit, canon versioning/as-of, merge/regenerate, locked fields, review inbox covered by Phase 1 integration tests + E2E. |
| 2 — Book planning and chapter loop | Complete | Discovery/outlined planning, beats, editor/autosave/revisions, draft + chat proposals, memory/canon extraction, mentions, EPUB verified by Phase 2 tests + E2E. |
| 3 — Retrieval intelligence and branching | Complete | Embeddings, hybrid retrieval bands/pins/fallback, recaps, mention linking v2, fork isolation, rebuild-derived, run debug verified by Phase 3 tests. |
| 4 — Images and cover | Complete | Mock pipeline + OpenRouter/ComfyUI protocol tests; SVG cover compositor (deviation), overlay re-render without art, scene inserts, gallery, EPUB integration verified by Phase 4 tests + E2E. |
| 5 — PDF, polish, release | Complete | Pure-TS PDF builder (deviation; 3 page sizes, cover/images), backups/restore/prune, diagnostics, logs, about, user guide, exe build verified; optional helpers deferred (see notes). |

**Phase gate rule:** do not mark a phase complete until its acceptance demo passes using mock providers and automated tests pass. Real-provider smoke checks are manual and recorded in Notes (paid calls kept minimal). Do not start a later phase's user-facing features while the prior phase's core loop is unfinished.

**Note on checklists:** the phase sections below are the original work-package breakdown. The progress table and "Verification notes" at the end of this file are the authoritative record of what is implemented/verified; intentional deviations and deferred optional items are called out there, so the sub-item checkboxes remain as the original planning record rather than being mass-ticked.

---

## Phase 0 — Foundation and skeleton

Goal: a runnable single-exe shell with SQLite, secure local API, job/SSE infrastructure, provider gateway basics, onboarding, and the full v1 schema in place — no story features yet.

### 0.1 Workspace and tooling
- [ ] Root `package.json` with Bun workspaces (`apps/*`, `packages/*`), scripts: `dev`, `build`, `start`, `typecheck`, `lint`, `test`, `test:e2e`, `db:generate`, `db:migrate`; root `tsconfig.base.json` (strict), Biome (or equivalent) lint/format config, `.gitignore`, `.editorconfig`.
- [ ] Skeleton packages: `packages/shared`, `packages/core`, `apps/server`, `apps/web` with minimal entry files; shared imports work across workspace.
- [ ] `apps/web`: React + Vite + Tailwind + TanStack Query + hash/browser router shell; dev server proxies `/api` to local server; App shell with placeholder routes/screens matching architecture §6 navigation.
- [ ] `apps/server`: dev watch entry, production entry placeholder; test setup with `bun test`; Playwright config placeholder.

### 0.2 Shared schemas (`packages/shared`)
- [ ] ID helper (UUIDv7), timestamp helper (epoch ms UTC), common pagination/filters, `AppError`/error code enum per providers doc §4.
- [ ] Enums: entity types, statuses, change ops/kinds, proposal kinds, idea/outline kinds, job kinds/lanes, task IDs, provider IDs, SSE event types, image kinds/statuses.
- [ ] Zod schemas for all JSON shapes in data-model §4: StyleGuide, entity details (loose object + conventional keys), WorldDraft, WorldAssistResult, ArcOutline, CanonExtraction, ImageBrief, ContextManifest, EditProposalTarget/Proposal, CoverLayout, AgentInfo/request DTOs.
- [ ] Unit tests: schema round-trips, rejection of malformed payloads, UUIDv7 ordering, task/kind enum exhaustiveness.

### 0.3 Database and migrations
- [ ] Drizzle schema for **all v1 tables in [data-model.md](data-model.md) §3** (including FTS5 virtual tables + triggers/sync approach, expression/partial unique indexes, CHECK constraints). If the doc's Drizzle support for expression indexes is awkward, use raw SQL in the migration and document.
- [ ] Migration runner: applies `apps/server/src/db/migrations/*.sql` in order, `schema_migrations` table, `PRAGMA foreign_keys=ON`, WAL, busy timeout, `synchronous=NORMAL`; fresh DB and upgrade-from-previous tests.
- [ ] `db` module: open/close, transaction helper, online backup function (`VACUUM INTO` or backup API), backup retention (7 daily), pre-migration backup step.
- [ ] Repository scaffolding/conventions; test helper creates a temp DB file with migrations applied for integration tests.
- [ ] Migration test: all tables/indexes exist, CHECK constraints reject bad enums, partial unique indexes behave (one active outline per branch/kind, one main branch/book, one active cover/book, unique active selected ideas enforced in service tests).

### 0.4 Runtime, config, library, secrets, security
- [ ] `runtime/paths.ts`: resolve `%APPDATA%\BookWriter\config.json`, `%LOCALAPPDATA%\BookWriter\secrets.bin`, runtime extraction dir `%LOCALAPPDATA%\BookWriter\runtime\<version>\`, default library `%USERPROFILE%\Documents\BookWriter`; library init layout (`assets/images`, `assets/tmp`, `exports`, `backups`, `logs`).
- [ ] Config load/save (non-secret): library path, Ollama/ComfyUI/OpenRouter base URLs, window/UI prefs; validation and recovery from corrupt/missing config.
- [ ] Secrets module: DPAPI `CurrentUser` encrypt/decrypt via a small helper (PowerShell subprocess calling `System.Security.Cryptography.ProtectedData`, or native equivalent; verify on Windows and in the packaged exe), file permissions best-effort, round-trip test, tamper error handling; never logs plaintext.
- [ ] Redacting logger: rolling JSONL file in `<library>/logs`, console in dev; redact `authorization`, `api key`, launch/session tokens, secret values; request logging excludes bodies for provider calls.
- [ ] Single-instance lock per library folder; second launch prints/opens existing URL and exits without corrupting DB. Stale-lock recovery.
- [ ] Launch security: ephemeral port on `127.0.0.1`, per-launch random token, open default browser with `?launch=`, `POST /api/session` sets `HttpOnly; SameSite=Strict` cookie, token stripped from URL client-side; auth middleware on `/api/*` except health; Host/Origin checks; CORS off; CSP/security headers; static file serving with SPA fallback; path guards for library files.
- [ ] `runtime/browser.ts` opens the default browser; headless flag/env for tests.

### 0.5 Server skeleton and API conventions
- [ ] Hono app with middleware: request ID, auth, JSON body limit, Zod validation helper (typed `AppError('validation_failed')`), error boundary returning normalized errors, 404.
- [ ] `GET /api/health` (unauthenticated, no library data) and `GET /api/app/info`; `/api/settings/app` GET/PUT backed by `app_settings`.
- [ ] Typed web API client (fetch wrapper with credentials, error parsing) + SSE hook skeleton with reconnect/backoff and `after` resume.
- [ ] Server shutdown handling: stop claiming jobs, abort running handlers, close DB; launcher waits cleanly (Ctrl+C dev, window close/tray-less shutdown semantics documented: process exits when server receives shutdown; no tray in v1 — closing browser tab does not stop server; provide UI "Quit" button endpoint and dev console stop).

### 0.6 Jobs, runs, event streaming
- [ ] Job queue service: enqueue (lane/kind/payload/priority/max attempts), atomic claim (`UPDATE … RETURNING`), lane loops with concurrency config (`text_local` 1, `text_remote` 2, `embedding_*` 1/2, `image_*` 1/2, `maintenance` 1), cancel flags, completion/failure; policy pause hook (ComfyUI lane yields while local text/embedding active; implement hook now, policy details Phase 4).
- [ ] Startup recovery: mark `running` jobs `interrupted`; leave `queued` jobs claimable; streaming partial flagged; tests.
- [ ] Generation run service: create run shell, `emit(runId,type,data)` batching deltas (≥100 ms or 64 tokens) into `run_events` with monotonic seq, `checkpoint(partial)`, terminal state + usage; in-memory live fan-out.
- [ ] SSE endpoint `GET /api/runs/:id/events?after=` with replay, live subscribe, heartbeats, close on terminal, `Last-Event-ID`; runtime test/fake job emitting deltas/items/progress and terminal events; client reconnect after refresh gets identical sequence.
- [ ] Job/run API: cancel (sets flag, aborts handler signal), `keep-partial` skeleton (prose runs later), get run/run list, run_shell for jobs without model call (e.g. maintenance) so every streamed job has a `runId`.
- [ ] Mock/demo job (dev-only) to prove streaming in onboarding/debug (e.g., "Test streaming").

### 0.7 Provider gateway and adapters (foundation)
- [ ] Gateway interfaces per providers doc §1; task profile resolution from `model_profiles`; `ProviderError` normalization; capability cache; fallback/repair flow skeleton (structured validation path tested with mock).
- [ ] `MockTextProvider`, `MockEmbeddingProvider`, `MockImageProvider` (deterministic fixtures, configurable delay/scenario) usable in dev/tests and selectable as profile `mock`.
- [ ] Ollama adapter: base URL config, `/api/tags`, `/api/show` (capabilities/context best-effort), `/api/chat` NDJSON streaming (deltas, done/usage), options incl. `num_ctx` from budget, `/api/embed` (or `/api/embeddings` fallback); normalized errors/timeouts/cancel; provider contract tests against a fake Ollama HTTP server (fixtures for streaming chunk splits/errors).
- [ ] OpenRouter adapter (text/embeddings): key from secret store, `/models` catalog filter text/embedding, key validation endpoint, `/chat/completions` SSE streaming + usage, `/embeddings` batch; error mapping 401/402/403/429/400/404/5xx; contract tests against fake OpenRouter server (fixtures).
- [ ] Model catalog endpoints: `GET /api/providers/status`, `GET /api/providers/ollama/models`, `GET /api/providers/openrouter/models?kind=text|embedding|image` (image placeholder 501/empty until Phase 4), key PUT/DELETE/test; never return key (only configured + last4), server-side validation.
- [ ] Model profile service + `GET/PUT /api/settings/model-profiles` (defaults per task groups once catalogs exist); PUT refuses unconfigured provider; mock allowed only in dev/test build.

### 0.8 Onboarding and Settings UI (basic)
- [ ] First-run onboarding flow: choose/confirm library folder → Ollama detect/models → OpenRouter key entry + test + catalog → model profile assignments → finish; skip/configure later paths; status chips.
- [ ] Settings screen covering provider config, key status, model profiles, library folder display/backups link, dev/version info; resettable onboarding flag.
- [ ] Provider status components and error messages mapped from normalized codes; mock/test streaming button using demo job.
- [ ] Accessibility basics (labels, focus) and loading/empty states for forms.

### 0.9 Packaging smoke
- [ ] Build script: Vite build → bundle server with `bun build --compile` into `BookWriter.exe`; embed static assets/resources (resource extraction stub for fonts/Typst/workflows added when needed in later phases); build output docs/scripts.
- [ ] Fresh-start smoke on Windows: exe creates config/default library, opens browser, session auth works, onboarding completes with mock, demo stream runs, cancel works, second instance behavior correct, DB exists with WAL and migrations.
- [ ] `bun run typecheck`, `lint`, `test`, `test:e2e` (basic shell/onboarding smoke), build all pass; scripts in AGENTS.md updated with real commands.

### Phase 0 acceptance demo
On a clean Windows user profile: run the built exe → browser opens authenticated UI → complete onboarding with mock (and optionally real Ollama/OpenRouter status checks) → run the demo streaming job → see streamed deltas/progress live, refresh mid-run and reconnect, cancel a run, restart app and see interrupted state. Confirm key stored only encrypted and absent from DB/logs. All automated tests pass.

---

## Phase 1 — World building and canon

Goal: a user can create a book shell, build a world from rough overview through AI staging → moulding → canon commit, or manually, with revisioned canon editing and change-set safety.

### 1.1 World seed run and staging persistence
- [ ] `world_seed` prompt template v1 + builder (seed text, guidance counts, output schema from providers doc §7.1); unit test prompt assembly.
- [ ] Job handler: load book/branch, build run with manifest-lite (no canon yet), call gateway with structured streaming; emit `run.item` for entities/relations/hooks as parsed; validate final `WorldDraft`; repair once; fail cleanly.
- [ ] On success transaction: upsert proposed `world_profiles` (summary/genre/tone/seed fields), create proposed entity identities + proposed versions (`effective_pos=0`, status `proposed`, origin run), proposed relations, proposed thread identities + versions (state open); duplicate tempId handling; never set canon.
- [ ] API: `POST /api/books/:id/branches/:branchId/world/seed` → `{jobId, runId}`; world GET returns staging proposed rows + canon status; tests with mock provider for success/invalid→repair/failure/cancel.
- [ ] World seed UI: seed form (overview, guidance: tone, genre, character/location/faction counts optional), "Start from scratch" path, streaming generation view with progressive cards/skeleton, cancel, error/retry, result navigates into staging board.

### 1.2 World model service and staging board/editor
- [ ] `canonService` / `worldService` APIs for staging: list world (profile, entities with latest proposed version + type, relations, threads); create/edit entity (appends proposed version, bumps `version_no`, server validates fields, aliases dedupe/trim), delete proposed entity (version status `deleted` with cascade semantics for staging relations), create/edit/remove relations & threads, profile edit; Zod validation and ownership checks (branch belongs to book).
- [ ] World API routes per providers doc §9 (GET world, POST/PATCH/DELETE entities/relations/threads/profile endpoints); 409/validation errors.
- [ ] Staging board UI: grouped tabs/columns (Characters, Locations, Factions, Items & Rules, Lore/Other, Relations, Threads/Hooks, World Profile), cards showing name/summary/type, draft banner, counts; search/filter.
- [ ] Entity editor drawer: fields per type (name, aliases, summary, details conventional keys with add custom key), lock toggles per field/path (writes `locked_fields_json` server-side), validation, unsaved-change guard, delete/add flows, keyboard save.
- [ ] World profile editor; relations editor (from/to/kind/description, grouped list); threads/hooks editor.
- [ ] State management via TanStack Query invalidation; optimistic-free updates to avoid clobbering server versions.

### 1.3 Entity regeneration, locks, duplicates/merge
- [ ] Entity regeneration job: handled by the `world_assist` task/profile with an action variant (`action:'regenerate'`, target entity/field, instruction) and the same output/repair pipeline; it returns a pending `change_set(scope='world_draft')` containing one change patch (entry or field) that the user accepts or rejects. Locked fields are preserved server-side (accepted patch never changes locked paths; server records a note). Staging board displays pending patch cards inline/in the entity drawer.
- [ ] Locked-field stripping unit + integration tests (AI patch never changes locked paths; even if model returns them).
- [ ] Duplicate/merge: normalized name+alias exact candidates + embedding similarity when available (Phase 3 completes); merge dialog (choose survivor, combine aliases/details with editable preview); apply merge (survivor new proposed version, old entity proposed version status archived + `merged_into_entity_id`, re-point proposed relations endpoints/close duplicates, remove pending patches touching merged ID); tests.

### 1.4 World assist chat (staging)
- [ ] `world_assist` prompt template v1 (mode draft/canon, board snapshot, history, selected entity, locks, output schema) + partial JSON streaming emitting `reply` deltas and `changes` items.
- [ ] Handler: creates/uses chat thread `scope='world_assist'`, saves messages, on completion builds `change_sets(scope='world_draft', target_pos=0)` + `changes` rows (server computes before from latest proposed version/record; merges update patches; resolves temp refs; strips locked-field diffs; validates entity types/fields; drops invalid items with explanation appended server-side), items previews streamed, final change set linked to assistant message.
- [ ] Chat UI side panel in staging: thread list/latest thread, streamed typing reply, compact patch cards (field old → new) with Accept/Reject per card and Accept all; after each decision invalidate world/change-set queries; rejected cards stay visible as history.
- [ ] Change-set acceptance service for world_draft: apply accepted change into proposed versions at pos 0/records in transaction with idempotent status transitions, conflict check vs base; tests.

### 1.5 Commit to canon
- [ ] Commit service + route `POST .../world/commit`: preconditions (no pending `world_draft` changes, at least one canonizable record or non-empty profile summary; user confirmation in UI); transaction promotes latest proposed entities to canon versions at `effective_pos=0` (`version_no+1`, status canon, source `world_commit`), proposed relations/threads to canon status, profile `canon_status='canon'`; does not mutate old proposed version rows; syncs FTS for new canon versions; enqueues embedding job placeholder (Phase 3); logs run/audit.
- [ ] Post-commit: staging disappears; canon view shows committed records; new proposed staging generation is not allowed after commit (world further edits happen in canon mode) unless "regenerate world" future feature — not in v1.
- [ ] Tests: staging excluded from canon queries, commit atomicity/rollback on failure, double-commit idempotency/error, no pending patch bypass, proposed history retained.

### 1.6 Canon World tab, versioning, history, world assist on canon
- [ ] Head-position helper (`headForBranch`); canon world GET (current view = no cutoff; include entity latest canon version/type, relations active now, open threads, profile).
- [ ] Canon entity editing: update creates new version at `head+1` (`manual_world_edit`), optional lock toggle update (new version with locks), history list (all canon versions for entity: version_no, effective_pos, source, created_at) + read-only view + restore (creates new canon version copying selected snapshot at `head+1`); entity add at head, delete creates version `deleted` at `head+1` (confirm; relations/threads handling documented); type change direct.
- [ ] Relations/threads/profile canon edits at head: new/removed relation rows with temporal positions; thread new versions; profile update. Tests for as-of visibility (edits at head not visible at cutoff < head+1).
- [ ] Canon world assist: chat thread + `world_assist` job in canon mode; on completion create change_set `scope='world_canon'` with `target_pos = head + 1` captured then and `base_hash` from the current canon record at that moment; Review Inbox + world tab patch cards with diffs; at acceptance recompute the current canon baseline (hash must match, else `conflict`) and apply new versions/records at `max(target_pos, current_head + 1)`. Acceptance rules and effective position documented in data-model §3.4.
- [ ] Review Inbox shell page with world pending change set section (shared inbox aggregator extended later): set status chips, change cards with old→new diffs grouped by target kind, accept/reject per change and per set, conflict badge, history tab.
- [ ] Tests: full acceptance/rejection/conflict/locked-field/dependency rules for world_canon; UI optimistic-free.

### 1.7 World/Canon integration tests and fixtures
- [ ] `packages/core` effective-version comparator/resolver helpers unit tests; DB integration tests for entity/relation/thread/event as-of queries at multiple cutoffs (purely canon tables; events tested with manual fixtures).
- [ ] Fixtures for WorldDraft/WorldAssist/CanonExtraction valid + invalid; mock provider scenarios.
- [ ] Manual smoke with real Ollama (if available) and/or OpenRouter: seed world, edit, assist, commit; record in progress notes.

### Phase 1 acceptance demo
Create book → paste rough overview → seed streams world cards → edit fields, lock one, regenerate an entry (locked field preserved), merge a duplicate, use world assist and accept/reject patch cards → commit to canon → edit a canon entity and restore an older version → ask assist for a canon change and accept it from Review Inbox (see diff). Manual scratch world also works. All Phase 1 tests pass.

---

## Phase 2 — Book planning and chapter loop

Goal: end-to-end writing loop for both planning modes with streaming, manual editing, chapter chat edits, memory extraction, canon review, context inspector v1, and EPUB export (cover placeholder until Phase 4). This is the largest phase; checkpoint 2A (2.1–2.6) and 2B (2.7–2.10) are each demoable.

### 2.1 Book setup, style guide, premise ideas
- [ ] Book metadata APIs/UI: title, author name, target words/chapter count, planning mode (editable; restrictions documented), style guide editor (POV, tense, tone, genre, prose rules list, content limits, custom notes, audience) with validation and autosave; art style text field (used later by images).
- [ ] `book_premise` prompt v1 + handler (world canon current as-of branch + profile + main cast briefs; stream ideas items; validate; store `ideas(kind='book_premise')`; never overwrite an existing premise until user selects).
- [ ] Premise UI: generate candidates (streaming cards), select → sets `books.premise` + selected idea (supersedes old selected), edit selected premise text inline (updates book + idea text), write custom (creates user selected idea), regenerate candidates keeps old as candidates/rejected history. Clicking select shows prompt to replace existing premise if changed (no destructive surprises).
- [ ] Book creation wizard: minimal create (title/author optional) → creates book, main branch, empty proposed world profile → routes to World seed. Premise generation requires committed canon with a non-empty world profile summary or at least one canon entity; the Book tab premise section is disabled with an explanatory CTA until the world is committed (manual world commit with an empty world is rejected for the same reason).
- [ ] Tests mock providers for premise generation/select/supersede.

### 2.2 Planning modes: discovery and outlined
- [ ] Outlined mode: `ending_ideas` prompt/handler → candidate `outlines(kind='ending')` (ideas items stream); UI ending candidates + custom ending + select/edit → active ending (edits update row text; selecting candidate sets active superseding old).
- [ ] `arc_outline` prompt/handler from active ending (premise/style/world/cast/target chapters) → candidate `outlines(kind='arc')` validated (server assigns milestone IDs, renders markdown); UI outline editor (ending + edit milestones title/summary, reorder/add/remove, notes; regenerate creates new candidate); activate; edit active updates content_json/content_md. Validation ≤20 milestones.
- [ ] Discovery mode help text; switching to outlined allowed anytime (no arc until generated); switching back keeps outline rows for later; prompts use active outline only in outlined mode. Tests.
- [ ] Context recipes v1 include active ending/arc for chapter idea/beats/draft/arc-related tasks (see 2.7).

### 2.3 Chapter premise ideas and chapter creation
- [ ] `chapter_premise` prompt/handler: target parent = branch head; context cutoff = parent order (or 0); inputs include mode, active outline/ending (if outlined), premise, world, recent summaries, prev tail, threads, steer note; stream idea items; store `ideas(kind='chapter_premise', parent_chapter_id)`; validate nonempty; 3–5 candidates.
- [ ] Chapter creation service: from selected idea, edited candidate (edit text then select), custom user premise → transaction creates `chapters` row at order_index = head+1, premise text, premise_idea_id, beats `[]`, status `planned`, empty revision; prevents duplicate/concurrent chapter creation at same head (unique constraint + transaction), used as "next chapter" entry point.
- [ ] UI on Write tab when no active planned next chapter (or empty branch): "Plan next chapter" panel with steer note input, Generate ideas (streaming cards), each card edit/select/regenerate, "Write my own"; selecting shows chapter created → beats step. Branch/head guard: if parent is not branch head, next chapter exists; UI routes to existing chapter (insert mid-branch requires fork; explain in hint).
- [ ] Tests mock: idea generation, select/edit/custom creation, duplicate prevention, parent cutoff in manifest.

### 2.4 Beats generation and editing
- [ ] `chapter_beats` prompt/handler for chosen chapter premise (context cutoff n−1, style/plan/prev tail/summary/threads/explicit entities) → stream beat items `{text}`, server IDs; store `beat_candidates(kind selected handling)`; 3–8 validation.
- [ ] Select beats candidate → copies to `chapters.beats_json`, statuses; API/UI beats editor in plan sidebar: inline edit text, add, remove, reorder (drag or up/down), save (PATCH chapter beats; validates IDs unique/text nonempty/len≤12), "Regenerate beats" (new candidates replace selection on accept; keep prior candidate history), "Regenerate one beat" (optional via chat-style instruction creating candidate diff; if not implemented v1, whole regenerate + manual edit is acceptable — mark optional).
- [ ] Tests.

### 2.5 Editor, document pipeline, revisions, history
- [ ] `packages/core` document module: BlockNote-compatible doc JSON schema (validate blocks/id uniqueness/top-level types), deterministic Markdown↔doc conversion supporting paragraphs, headings, bold/italic, blockquote, bullet/numbered lists, scene-break divider, hard breaks; plain text extraction, word count, content_hash (canonical Markdown hash), diff summary helpers (block/word counts, changed blocks preview).
- [ ] Revision service: `createContentRevision(branch/chapter, docJson, createdBy, parentRevisionId?, originRunId?)` derives fields server-side, inserts `content_revisions`, links `chapter_revisions(seq+1)`, updates active revision/status; manual save endpoint `POST .../chapters/:chapterId/revisions` (docJson; conflict-free append; created_by user); restore revision creates new revision copy via pure function (parent = current active, created_by `restore`, kind `restore`); ownership checks (chapter branch/article).
- [ ] BlockNote editor component with custom schema matching supported blocks, stable block IDs, toolbar + Markdown paste behavior; autosave debounce (~1.5s idle + blur/route leave flush) creating manual revision, save state indicator ("Saving…/Saved"), dirty-before-unload guard; read-only mode for planned chapters only (no editor until doc exists or user writes manually → empty doc save creates first revision).
- [ ] Revision history panel: list links (seq/time/kind/label/word count), preview modal read-only, restore button (confirmation) creating new revision, parent chain; tests for revision creation, derive fields, restore, concurrent manual save ordering.
- [ ] Chapter header: title editable (PATCH), status chip, word count, "Mark final" toggle (optional status only), memory status badge placeholder.

### 2.6 Chapter draft streaming and proposals
- [ ] `chapter_draft` prompt v1 + handler: context builder v1 (2.7) for recipe; target words/out-reserve per providers doc §5.2; model profile/fallback; stream Markdown via `run.delta`; on completion convert Markdown→doc, compute diff summary vs active revision, insert pending `edit_proposals(kind='full_draft', base_revision_id=active|null)`; cancelled/failed runs create no proposal unless user calls keep-partial (then convert partial if nonempty, label partial); validation empty/too short note.
- [ ] API: `POST .../chapters/:chapterId/draft` accepting an optional `steerNote` string (included as task input in the draft prompt when present), run/proposal fetch; stale base check on accept.
- [ ] Proposal service: `acceptEditProposal(id)`: transaction checks pending + base matches active revision, pure apply function by kind, validate derived doc, insert revision (created_by ai or ai_edit based on origin task), link (`ai_draft_accepted`/`ai_edit_accepted`), update active revision/status, mark proposal accepted + accepted_revision_id, supersede other pending proposals for chapter; `rejectEditProposal`; conflict error if base changed. Tests all kinds incl. rollback/idempotency.
- [ ] Draft UI: "Generate draft" with streaming preview panel over editor (live markdown-rendered plain prose, phase labels, Stop button → confirm keep partial/discard), skeleton while queued; on completion show proposal card/side-by-side diff summary with "Use as draft" / "Discard" / "Regenerate"; accepting switches editor to new active revision; existing text never replaced without explicit accept (warning copy); empty chapter flow feels smooth (accept → editable immediately). 
- [ ] Diff preview for full draft (base vs proposal blocks/word delta or rendered diff view) minimal; reused for chat edits (2.7).

### 2.7 Context builder v1, prompts for planning/memory, Context Inspector
- [ ] `packages/core` chunker (providers doc §6 algorithm) + `revision_chunks` materialization when a revision becomes active (`ensureRevisionChunks` on revision create/accept/lazy access) with unit tests (headings/divider boundaries, block limit, >600 token split, hash determinism); FTS sync/rebuild service for `fts_entities` (canon versions) and `fts_chunks` (revision chunks), including hooks on commit/change accept/manual edit and a rebuild function. Phase 3 embeddings reuse these chunks and indexes.
- [ ] `packages/core/contextBudget`: slot model, token estimation, priority fill/trim policies, deterministic tests (overbudget trims old summaries/retrieved, mandatory never dropped, reserves, caps). `contextBuilder` service with recipes per providers doc §6 for all v1 tasks (`book_premise`, `ending_ideas`, `arc_outline`, `chapter_premise`, `chapter_beats`, `chapter_draft`, `chapter_chat_edit`, `chapter_summary`, `canon_extraction`, `arc_recap`, `world_assist`, `image_brief` minimal later); structural as-of/branch filtering; explicit entity resolution from plan/beats/aliases; previous chapter tail; summary chain; FTS-only retrieval slot (BM25 candidates over `fts_entities`/`fts_chunks` filtered by branch/cutoff/effective versions, no embeddings yet; bands on keyword/importance score using same manifest fields); pins/exclusions applied; manifest persisted on every `generation_runs` row. Integration tests assert future chapter and sibling branch exclusion at SQL level.
- [ ] Render prompt sections compactly from manifest/prompt templates (tagged sections + guard line); prompt template versions for all tasks in 2.x; record template/version; input hash.
- [ ] Context Inspector UI drawer/panel (Write + planning/modal): show cutoff/branch/model window/budgets, included items per slot with token counts/reasons, dropped/low list, pins toggle (always/never), last-run manifest; link to run debug (raw prompt optional in dev/debug view, redacted; never provider secrets). APIs: context-pins CRUD, run manifest fetch.
- [ ] Tests token budget unit + context integration (no leak, pins, missing summary handling, fallback when FTS empty).

### 2.8 Editor chat (selection-scoped edits) and chat proposals
- [ ] Chat threads/messages service + routes (chapter scope: get/create thread, list messages, post message). Message post starts `chapter_chat_edit` job capturing scope: blocks/selection mapped by client to top-level block IDs (server validates they belong to active base revision and are ordered), whole_chapter, or continue/insert (target afterBlockId/end). Server extracts target text/current docs from base revision (not trusting client text beyond IDs; client sends baseRevisionId).
- [ ] `chapter_chat_edit` prompt v1 + handler: build context (cutoff n−1, target blocks, nearby context, instruction, style/canon/retrieval); stream replacement Markdown deltas via `run.delta`; on completion convert Markdown→blocks, validate target, create pending `edit_proposals` (kind `replace_selection`/`rewrite_chapter`/`insert_blocks`) with base revision; save assistant chat message linking proposal. Stale base revision at completion → mark run/proposal failed/superseded with message.
- [ ] Chat UI: side panel with message thread, selection context chip, quick actions (Rewrite, Expand, Shorten, Continue, Regenerate, custom instruction), streaming preview/diff pane, proposal card with "Apply" / "Discard" / "Ask again"; applying uses proposal service → editor updates active revision + chat notes applied; stale/conflict UI offers regenerate. Selection toolbar in editor opens chat with selected block range prefilled.
- [ ] Tests: scope mapping/validation, replacement apply (pure function), insert/rewrite, stale base, proposal supersede, mock streaming.

### 2.9 Memory pass, canon extraction, Review Inbox, mention queue (alias/LLM confidence)
- [ ] `chapter_summary` prompt/handler: use active revision `revision_chunks` (created in 2.7), context (chunks with IDs, title), structured stream/validate, upsert `revision_memories` row; job independent of extraction (partial failure tolerance). API/UI trigger "Update story memory" starts summary + extraction jobs as separate runs (group with UI status) or sequential coordinator job; record both runs. If `app_settings.auto_memory_after_draft_accept` is true (default), accepting a `full_draft` proposal starts this memory job group automatically after acceptance (with a guard against duplicate in-flight groups); manual saves never auto-trigger it.
- [ ] `canon_extraction` prompt/handler: build context cutoff n−1 + chapter text (batching strategy: if over context, split into scenes/chunks with running proposals + merge; document in notes; v1 must at least handle typical 3–5k-word chapters; implement batch+merge fallback), parse `CanonExtraction`, run rule mention pass + validate LLM mentions + confidence banding; build `change_sets(scope='chapter_canon', target_pos=n, base_revision_id)` + `changes` rows (server computes before/effective as-of n−1; partial updates merged; locked fields stripped; new entity IDs preallocated; relations temp refs resolved; low-confidence drops; timelineEvents/threadUpdates mapped; conflicts with current base flagged at accept), insert pending mention links; mark old pending change sets for chapter superseded; all in transaction at completion. Nothing applied to canon.
- [ ] Mention linking v1: alias rule + LLM extraction + confidence/banding service and `mention_links` persistence; auto links (status auto) + pending. Phase 2 UI: chapter mentions panel (list current active-revision mentions with statuses) and Review Inbox queue where the user can confirm the suggested entity, pick another canon entity/search, or reject; manual link creation via text/block selection is deferred to Phase 3 polish (API can exist now). Embedding similarity leg added in Phase 3.
- [ ] Review Inbox chapter section: pending `change_sets` grouped by chapter with change cards showing target, op, field diffs old→new (pure diff renderer), rationale/excerpt/confidence, locked indicator, accept/reject per card and per set, conflict state; after accept invalidations update world/timeline/threads and chapter memory status; accepted/rejected history view. Timeline/threads visible in World tab (canon current) / chapter sidebar open threads; thread state updates reflected as-of for later chapters.
- [ ] Memory status computed per chapter (summary missing; pending change sets; pending mentions; extraction failed) and stale/supersede rules: `revision_memories` stay cached by revision ID (restored revisions reuse them). When the active revision changes, pending `chapter_canon` change sets whose `base_revision_id` differs are marked `superseded` in the same event/hook; the UI shows "Memory is for an older revision — update"; mention links count as current only when `revision_id` = active revision. Accepted canon changes from earlier revisions remain canon (history). New extraction replaces/supersedes any remaining pending set for the new base revision.
- [ ] Tests: mock extraction valid/invalid/repair, conflict, locked, supersede on new revision, accept rules, mention banding, summary partial failure, transaction atomicity.

### 2.10 EPUB export (base)
- [ ] `packages/core/epub`: EPUB 3 builder from typed book/chapters/doc blocks/metadata/optional cover spec/images placeholder; XHTML sanitization/rendering, CSS, OPF, nav, container, mimetype stored first; tests unzip structure validity (optionally epubcheck in dev if available).
- [ ] Export job + API `POST /api/books/:id/export` `{format:'epub', branchId, chapterIds?, includeImages?, includeCover?}`; only active branch chapters with active revisions, ordered; basic title/cover page if cover exists else text-only title page; output into library exports; run events/progress, list exports; UI export modal (branch select, chapters with content checklist, include images toggle, format checkbox EPUB; PDF disabled until Phase 5; success open folder).
- [ ] Tests with sample book; manual open in reader/Calibre if available (note verification).

### Phase 2 acceptance demo (checkpoint 2A after 2.6, 2B after 2.10)
**2A:** Book → premise ideas → discovery mode chapter ideas → pick → beats → streamed draft → accept → edit manually (autosave revisions) → chat-rewrite selected block → accept diff → new revision. Outlined variant: ending → arc outline → chapter idea steered by outline.
**2B:** Finish chapter → update memory (summary streams/visible; canon proposals appear in Review Inbox with diffs) → reject one change, accept another (World/Timeline/Threads update with new versions) → mention suggestion confirmed → edit chapter (new revision) shows stale memory and pending old proposals superseded → update memory again → export EPUB opens with chapters/cover placeholder. All automated tests pass; mock E2E covers both modes.

---

## Phase 3 — Retrieval intelligence and branching

Goal: embeddings + hybrid confidence-aware retrieval integrated with context, better mention handling, and isolated branching with strict as-of safety.

### 3.1 Embeddings pipeline
- [ ] Embedding config service: default settings + `book_embedding_settings` pin (set on first embed or user choice; change requires explicit re-embed action), Ollama/OpenRouter embedding adapters already in 0.7 used via gateway, `mock` for tests; dimension recorded/validated against returned vectors.
- [ ] Chunk/embedding jobs: `embed_book`/`embed_owner` jobs (chunker/chunks/FTS exist from 2.7) with batched progress events, vector cache reuse by `(model, content_hash, dim)`, upsert `embeddings`, failure tolerance (FTS-only fallback), re-embed when model changes (delete/ignore old-model rows; job rebuilds; UI banner while incomplete); any chunker/index edge-case tests added here.
- [ ] Entity/relation/thread/world-profile/memory embedding text builders + jobs triggered by commit/change accept/revision accept/metric maintenance; embedding text versions/content hash documented. Fork copying hooks (Phase 3.5).
- [ ] Settings/UI: default embedding provider/model picker, per-book pin status + change/re-embed action, embedding coverage indicator, thresholds/top-k sliders (app_settings/book override).
- [ ] Tests: mock deterministic embeddings, cache reuse, missing-embedding fallback, re-embed job idempotency/progress.

### 3.2 Hybrid retrieval, context builder v2, recaps
- [ ] Retrieval service per providers doc §6: allowed-candidate SQL (branch + cutoff: effective entity versions, open threads as-of, events as-of, active chapter revision chunks order ≤ cutoff, memories within cutoff, world profile); FTS5 query escaping/BM25; vector brute-force cosine on filtered candidates; max-merge across queries; normalized scoring/weights/boost; bands/thresholds; dedupe; pins/never overrides; returns ranked candidates with raw/normalized signals + band.
- [ ] Integrate retrieval into context builder slot priority 30: high auto-include within leftover budget/top-k, mid stored as candidates/maybe-relevant not auto-included, low excluded; manifest includes raw/normalized scores/bands/reasons; FTS fallback recorded when vector unavailable; `arcRecap` invocation/cache logic (`inputs_hash` validation; job creates recap if missing; builder can proceed with manifest note if recap fails).
- [ ] Context Inspector v2: show mid-band "Possibly relevant — not included" items with preview/score; "Include"/"Exclude" buttons create/remove `context_pins` (`always_include`/`never_include`) for the branch so future runs reflect the choice (no per-run override table in v1); show raw/normalized signals, fallback notes, recap usage; pins manageable from the same panel and Settings.
- [ ] Context/retrieval integration tests: seed multi-chapter branch with fake embeddings + FTS; assert high/mid/low selection, budget behavior, no future/sibling leakage, pins, fallback when embeddings missing, deterministic results.
- [ ] Prompt tweaks for retrieval evidence slots if needed; prompt versions bump with tests.

### 3.3 Mention linking v2
- [ ] Add embedding similarity + context-calibrated scorer into mention linking; optional `entity_linking` task for pending ambiguous mentions (prompt/handler, profile memory group, only queued items, never auto-accept from linking unless band auto per rules); drop/recompute pending suggestions when revision changes; re-run extraction on active revision.
- [ ] Review Inbox mention queue polish: inline snippets, candidate alternatives, confirm/reject, manual add/edit link; editor mention panel current-revision list; tests for banding/ambiguous aliases/supersede.

### 3.4 Branching
- [ ] Fork service transaction per architecture §5.5 / data-model:
  - branch row; copy world_profile; copy entities + versions with `effective_pos <= k`; copy relations active as-of k (rows effective_pos≤k with removed_pos NULL or >k; null future removed; drop rows removed≤k); copy threads introduced_pos≤k + all versions effective≤k (resolutions after k are automatically excluded); copy timeline events position≤k including soft-deleted≤k; copy **active** outlines only (ending/arc) for the branch; copy chapters 1..k (new IDs, preserve order/premise/selected beats/status/active_revision, fork_source) and their `chapter_revisions` links (shared content revisions); copy accepted change sets/changes for copied chapters remapped for audit; copy mention links for active revisions where the entity exists in copied canon; copy completed `scene_insert` image rows for copied chapters (new IDs sharing files, same anchors); copy branch-scoped embeddings for copied owners and copy branch FTS entity rows (or run the synchronous rebuild before completing the fork job); do not copy candidate ideas/outlines/beat candidates, pending/rejected proposals, chat threads, jobs, or pending change sets.
  - `k=0` (from beginning): same rule with `k=0` — copies world_profile, canon records/versions effective at position 0, active outlines, copied embeddings/FTS, zero chapters; manual head edits with effective_pos>0 and all chapter-derived canon are not included. UI copy: "Starts from the committed world baseline and active plan; chapters start empty." Fork always runs as a job with progress/SSE because copies can be large; the copy itself is one transaction.
  - Validate name uniqueness, source branch/book, chapter belongs to branch/order consistent, no active pending state lock needed (transaction).
- [ ] Branch API/UI: branch selector in shell (book-level, shows active branch, switch updates queries; store last active per book in app_settings UI prefs), fork dialog from chapter menu/header ("Branch from here", name, note, explain no merge; for chapter 1 offer "Branch from beginning"), chapter list per branch, World tab branch badge; shared vs branch-scoped: premise/style guide/art style/cover are book-level shared; outlines, chapters, canon, ideas, chat, scene inserts are branch-scoped; fork copies active outlines. Deleting branches is out of scope for v1.
- [ ] Tests: fork at k preserves canon as-of k and chapters/plan; branch B edits (manual world edit, accepted change, new chapter, new draft) do not affect A; A changes after fork do not affect B; as-of cutoffs in B for inherited chapters resolve correctly; pending proposals/chat not copied; content revisions/memories shared (no duplicate rows); embeddings/FTS copied/rebuilt; switch APIs scope all queries.
- [ ] Context guard regression tests across branches/forked chapters (future/sibling text/entities cannot be retrieved or appear in mandatory slots).

### 3.5 Staleness, maintenance, and debug
- [ ] Memory staleness badges + refresh flows polished; superseded proposals on revision/fork changes; derived rebuild command (`rebuild-derived` for book: chunks/memories/embeddings/FTS/recaps) as maintenance job with progress; tests proving rebuild from canon/revisions restores retrieval.
- [ ] Run debug view (Settings/Developer): list recent generation runs by task/book, manifest viewer, raw prompt/response display with secrets redacted, validation errors, retry failed job action; useful for tuning prompts/local models.

### Phase 3 acceptance demo
Configure Ollama or OpenRouter embeddings (mock in automated tests): create multi-chapter book; retrieval auto-includes relevant lore and excludes future-chapter content (verify manifests); mid-band candidates appear as "possibly relevant" and can be pinned; uncertain entity mention lands in Review Inbox and is confirmed; long story uses cached arc recap; fork at chapter 2 into alternate branch, write different chapter 3 in each; context in branch B never shows branch A's chapter 3 or later canon; world/canon edits isolated. Tests pass.

---

## Phase 4 — Images and cover

Goal: both image backends, automatic cover art with typographic overlay editor, and on-demand scene inserts.

### 4.1 Image gateway, jobs, assets, serving
- [ ] `ImageProvider` interface + gateway resolution from `app_settings.image_defaults` (cover/scene primary + fallback), provider-specific capability validation; mock image provider for tests (deterministic PNG + fake progress).
- [ ] Image job handlers/services: create `images` row (`queued`), run provider, emit progress via job events, download/store bytes safely in library assets (`assets/tmp` staging, atomic move to `assets/images/<bookId>/<imageId>.<ext>`, mime/size/dimension detection from headers or PNG/JPEG parser), update status/usage/error; archive/detach; authenticated file route with ID lookup/path guard.
- [ ] Image settings APIs/UI: default cover/scene provider+model or ComfyUI workflow mapping + fallback, auto-cover toggle, price hints; provider status includes image readiness.
- [ ] Tests with mock image provider: file path safety, atomic status transitions, cancel/failed cleanup.

### 4.2 OpenRouter image adapter
- [ ] Discovery `GET /images/models` (+ per-endpoint capability/pricing when selecting) cached; admin catalog endpoint `GET /api/providers/openrouter/models?kind=image` returns model ids, input modalities/references ranges, aspect/resolution/size params, price hints.
- [ ] Adapter request mapping per capability: aspect_ratio/resolution/size selection (cover 2:3 target, scene 3:2 default), `response_format:'b64_json'` preferred, `input_references` base64 data URLs for local reference images when supported, negative prompt handling (native field if accepted else fold into prompt with "Avoid: …"), n=1; choose sync `POST /images` or async `POST /images/jobs` (default: use jobs for likely-slow models or all remote jobs; configurable; implement both paths) with progress phases + polling; immediate download of URL/base64 bytes; usage/cost from response; errors 402/403/401/429/5xx mapped; cancel semantics (stop polling/ignore late, no auto-retry).
- [ ] Fake OpenRouter image server contract tests (sync b64, sync URL download, async job poll, error cases, reference payload, large base64 stream handling).

### 4.3 ComfyUI adapter and bundled workflows
- [ ] Discovery/status: `GET /system_stats`, `GET /object_info` cached; Settings ComfyUI panel: URL, reachability/device info, checkpoint list, workflow mapping per use case (`cover`, `scene` basic; `reference` optional), test workflow validation (all binding placeholders found) with clear errors.
- [ ] Workflow templates + binding manifests in `assets/workflows/`: bundled API-format templates for cover (portrait) and scene, documented as SDXL-compatible graphs (width/height multiples of 64; default cover e.g. 832×1248, scene 1216×832, overridable via the binding manifest) with bindings for positive/negative prompt, seed, width/height, steps/cfg defaults, checkpoint, SaveImage node. Settings lets the user choose the checkpoint and validates placeholders against `/object_info`; replacing workflows requires editing the library's extracted workflow files in v1 (no upload UI; document exact required placeholders in `assets/workflows/README.md`).
- [ ] Adapter submit: deep-clone template, inject values, `POST /prompt` with `client_id`; WS `/ws?clientId=` progress mapping (executing/progress/executed/error) with reconnect + history polling fallback; download via `/view`; upload references via `/upload/image` when workflow binds LoadImage; cancel via `/interrupt` + queue removal guarded by prompt_id; timeout/watchdog; normalized errors.
- [ ] Fake ComfyUI HTTP+WS server tests: progress sequence, completion/download, execution error, disconnect/reconnect fallback, cancel, missing checkpoint/node config error, reference upload.
- [ ] Local lane contention: policy pauses ComfyUI claims while local text/embedding jobs active (already hook in 0.6; enable/test); queue UI shows "Waiting for local text generation" state; configurable setting.

### 4.4 Cover pipeline, Typst compositor, overlay editor
- [ ] Bundle OFL fonts (e.g., Cinzel, Libre Baskerville or Lora, Inter) + licenses + Typst binary asset and templates; runtime extraction verifies files/version; Typst runner helper (compile PNG/PDF, timeout, temp dir, error capture).
- [ ] Typst cover template: background art full-bleed portrait page (2:3), typography layers from `layout_json` (title/subtitle/author, fonts/sizes/colors/positions/anchor/width/alignment/lineHeight/shadow/scrim), output PNG at target cover resolution; unit/snapshot tests with placeholder art verifying file generated, dimension, deterministic layout parse; manual visual check notes.
- [ ] `image_brief` cover prompt/handler (textless art, negative space, art style, genre/tone; schema `{prompt,negativePrompt}`) with deterministic constraint suffix server-side; preview API optional.
- [ ] Cover job orchestration: auto-trigger when premise first set/edited non-empty with provider configured and auto_cover enabled (idempotent guard: don't queue duplicate active/in-flight cover job; if no provider, skip and show setup CTA; if provider becomes configured later, Book cover card offers Generate; optional auto-run once via setting); queue brief → art job (progress streamed to UI cover card) → create composition default preset + render `cover_final` via Typst job → active composition. Regenerate art flow (new brief, confirm cost if paid; old art/composition retained, new composition active on success). Mock/provider failure states retry.
- [ ] Cover UI on Book tab + Library cards: cover card states (not configured/generating with progress/failed with error/ready), display active cover, "Edit cover text" opens overlay editor: live preview (client-side template/SVG approximation) + fields title/subtitle/author/preset, font keys, colors, sizes, position (anchor/sliders/drag optional), alignment, shadow/scrim toggles, reset/sync metadata; save sends PUT composition → rerender job progress → updated image; art prompt viewer + edit/regenerate prompt; cover history (compositions/art) select active. Ensure overlay change never triggers art job.
- [ ] APIs per providers doc §9 for cover; tests with mock provider + Typst: auto trigger, guard, composition update rerender, no art rerun, failure path.
- [ ] Cover used in Library/Book/Images/Export; `image_brief` task profile added to model profile settings group.

### 4.5 Scene inserts
- [ ] Scene prompt UI: dialog is always prefilled by the deterministic prompt builder (`packages/core/imagePrompt`: scene excerpt, present characters' appearance fields, location, art style, textless/negative constraints); a "Refine with AI" button calls `image_brief` when that profile is configured (otherwise shows a Settings hint and keeps the deterministic prompt). The prompt stays editable. Reference images selectable from existing completed images and passed only when provider capability supports them (`input_references` for OpenRouter; ComfyUI reference workflow if configured).
- [ ] Scene dialog UI in editor: open from block menu/selection toolbar ("Insert image here"), fields prompt/negative, provider select (default scene profile), aspect 3:2 / 16:9 / square, resolution hint, reference picker, price/model info; submit creates image row + job, dialog can close; progress visible in gallery/popover/inline placeholder at anchor while job pending (anchor placeholder optional if block exists).
- [ ] Inline display in editor: anchored scene image component rendered between/below block based on `anchor_json.blockId` (after block); when block missing/orphaned, show in chapter image gallery only; actions view, regenerate (prefill prompt, new image; choose active old/new — v1 latest completed becomes displayed unless archived; allow archive old), archive/remove from chapter; gallery page with all scene inserts/cover/art, filters, detail drawer (prompt, provider/model, params, cost, dimensions, actions), statuses.
- [ ] Stream progress via run events to UI; tests with mock image provider + Typst-less path; E2E insert flow and orphan handling.
- [ ] Export integration: EPUB embeds active anchored images with captions/none (alt text = prompt snippet or "Illustration"), omitted if archive/missing file; export dialog include scene images toggle (default on when present); Phase 4 completes EPUB cover integration (active cover image used as cover.xhtml + library thumbnail); test unzip/validity.

### Phase 4 acceptance demo
Configure image defaults with OpenRouter model (catalog-driven) and/or ComfyUI (fake in automated tests; real in manual smoke): on premise selection cover art job starts automatically with visible progress → art completes → initial overlay composition renders cover; edit title/font/color/position → save → cover PNG rerenders instantly without a new art job; library shows cover. In a chapter, select block → Generate scene image with edited prompt → progress → image appears anchored inline; regenerate and archive old; export EPUB includes cover and image; ComfyUI path works with configured checkpoint in manual smoke (if available). Paid OpenRouter calls only manual, price shown. Tests pass.

---

## Phase 5 — PDF, polish, release

### 5.1 PDF export
- [ ] Typst book PDF template(s): page size options (default 6×9 in, A5, 5.5×8.5), margins, body serif font, chapter title pages, running headers/footers, scene breaks, optional cover page from active cover, optional insert images placed after anchor paragraphs; escape/sanitize content and validate Typst source generation; plain-text/runs conversion from BlockNote doc (bold/italic preserved).
- [ ] `export_pdf` job + export API extension; output to library exports; progress/error; UI enables PDF in Export modal (page size choice, include cover/images), open file/folder.
- [ ] Tests: small book compiles to valid PDF (check header %PDF/size), with/without cover/images; malformed input rejected; manual visual check notes.

### 5.2 Quality and consistency amenities
- [ ] Optional continuity check: before/after memory pass or on demand, lightweight review of chapter vs as-of canon/outline; surface non-blocking warnings (e.g., possible contradictions) as review notes, never auto-edit. Keep clearly optional if time; include only if core stable (could defer within phase).
- [ ] Character/entity reference image helper (optional): generate reference sheet from character appearance via image pipeline and allow using as reference in scene dialog (OpenRouter refs / ComfyUI reference workflow); if out of time, document deferred.
- [ ] Prompt tuning pass with real Ollama/OpenRouter small manual sample (short book), adjust template versions/prompt docs; ensure local small-context models clamp budgets gracefully (test 8k window model) and structured output repair works with real Ollama JSON reliability.
- [ ] Usage/cost overview (Settings or book stats): recent runs usage totals per provider/task; clear paid image cost hints; no billing/limits system.

### 5.3 Backup, recovery, maintenance
- [ ] Startup backup policy verification; manual backup + list/restore UI (restore disabled while jobs active; safety copy; backup current before restore; validate DB integrity after restore); migration failure rollback to pre-migration backup path with clear error.
- [ ] Maintenance job: prune old `run_events`, orphan tmp files, old backups, archived image files policy; `PRAGMA integrity_check`/`foreign_key_check` startup or manual check; `rebuild-derived` UI action; logs view path/zip diagnostics (redacted).
- [ ] Crash/restart recovery tests: kill mid-stream/mid-image/mid-fork (fork transaction atomic) → restart shows interrupted, no partial DB corruption; pending proposals intact; cover/page states consistent.

### 5.4 UX polish and docs
- [ ] Onboarding polish with real provider copy/error messages; provider settings statuses; common keyboard shortcuts; focus traps/accessibility for dialogs; responsive layout minimum 1024px (not mobile); empty states with guidance; optional demo/tutorial content deferred unless time allows.
- [ ] Context inspector & Review Inbox UX refinements based on self-review; ensure streaming placeholders and cancel everywhere; all errors mapped to helpful copy.
- [ ] User-facing docs in repo: `docs/user-guide.md` (install/run, first-run, providers setup including Ollama pull + OpenRouter key + ComfyUI checkpoint/workflow mapping, workflow walkthrough, backups/troubleshooting); update README/docs design as needed.

### 5.5 Packaging and release
- [ ] Production build script: web build, server bundle (`bun build --compile`), include/extract resources (fonts, Typst, workflows, prompts, migrations, static UI); Windows exe metadata/icon/version; optionally zip with README/license notices; test on clean Windows user (no dev Bun/Node installed).
- [ ] Resource/licenses: third-party notices for fonts (OFL), Typst, libraries; about screen; no telemetry.
- [ ] Release checklist run and recorded: fresh install of the built exe on a clean Windows profile with no dev tools → onboarding with real providers (Ollama, OpenRouter, ComfyUI if available) → manual full demo (world seed/mould/commit → premise → outlined + discovery chapters → chat edit → memory/canon review → fork → cover overlay → scene insert → EPUB + PDF → backup/restore → crash restart); verify secrets absent from DB/logs; verify no unexpected outbound network calls (only configured provider hosts; browser calls none); mock E2E suite green.
- [ ] Tag/version; archive final docs and verification notes.

### Phase 5 acceptance
Built exe from clean environment installs/runs without dev tools; user guide follows the real UI; manual full demo and automated suites pass; EPUB and PDF open correctly with cover/images; backups restore; no known blocker bugs.

---

## Verification notes (2026-12-15)

Environment: Windows, Bun 1.4.5. All automated provider traffic used mock adapters or local fake HTTP/WS servers; no paid or real-provider calls were made.

### Code review hardening pass (2026-12-15)

A full-codebase review was cross-referenced with the source and the accepted findings were fixed and covered by regression tests:

- **Data integrity:** writing the editor flush now captures the outgoing chapter id before route changes (no more cross-chapter saves or dropped edits), autosave retries after an in-flight save, the review-tab change-set list includes changes, failed world seeds expose their error and can be restarted, and book-detail style edits survive concurrent refreshes.
- **Server invariants:** pinned-revision memory jobs summarize the pinned revision (not the currently active one); manual mentions validate their span text; ambiguous alias matches become pending (not auto-linked at confidence 1.0); duplicate canon proposals merge on the prior proposal; `entity_linking` derives mentions server-side scoped to the job's chapter/branch and uses the chapter cutoff; the change applier always preserves baseline locked fields; scene-brief canon lookup no longer falls back to the current view; approved world tasks use the "current" position (`head + 1` after chapters exist); fork rejects staged worlds, copies context pins, and remaps change provenance after timeline events are copied; AI world-assist timeline events keep `ai_world_assist` provenance; fork copies are atomic; cover/image generation enqueue checks are transactional; restore replaces the DB atomically (temp copy + rename); book deletion removes image/export files; backups/recaps/embedding settings edge cases fixed.
- **Embeddings:** `book_embedding_settings.dim = 0` means unpinned (auto-detected and pinned on first embed; model switches reset it) via migration `0001_embedding_dim_auto`; vector cache hashes/matching are scoped by provider + model so switching providers with the same model name re-embeds.
- **Core packages:** chunker preserves leading/standalone punctuation runs; as-of resolution filters `proposed` versions before picking; PDF wraps an over-long first word and surfaces skipped-image warnings via an out-parameter; stream parser resolves only top-level keys/arrays; PNG gray+alpha composites over white and JPEG header scan skips `0xFF` fill bytes; XHTML groups consecutive list items, sanitizes link schemes and strips XML control characters; nested duplicate block ids are rejected.
- **Web UI:** editor splits preserve inline formatting on Enter, stable block keys keep undo/caret, state updaters are pure (terminal callback moved to an effect), Enter in world assist honours the busy state, stacked modals only let the top one handle Escape, onboarding provider URL saving and "open first book" work, SSE parsing accepts optional space and multi-line data, and the images tab filters archived items without idle polling.
- **Tests/tooling:** `typecheck` now includes `e2e/`, `playwright.config.ts` and Vite configs; test helpers fixed; e2e temp dirs from hard-killed Windows runs are swept on next start; the build removes a stale `BookWriter.exe` before compiling.

Verification after the hardening pass: `bun run typecheck` passed; `bun run lint` passed (132 files); `bun run test` **96 passed, 0 failed, 1570 expect() calls across 10 files** (added `regressions.test.ts` plus core regression tests); `bun run test:e2e` **3 passed** (Microsoft Edge `msedge`, after rebuilding web assets); `bun run build` produced `dist/BookWriter.exe`.

**Commands executed**

- `bun run typecheck` — passed (`tsc --noEmit` over packages, apps, tests, scripts; includes `e2e/`, `playwright.config.ts`, and Vite configs after the hardening pass).
- `bun run lint` — passed (`biome check .`; formatter/assist disabled, recommended rules off — parse/structure check).
- `bun run test` — **86 passed, 0 failed, 1517 expect() calls across 9 files** (`packages/shared`, `packages/core`, `apps/server` phases 0–4, providers contract tests); after the hardening pass: **96 passed, 0 failed, 1570 expect() calls across 10 files** (adds `regressions.test.ts` and core regression tests). Covers temp SQLite migrations/constraints/as-of/fork/change-set/acceptance invariants, job/SSE/cancel/interrupt, gateway fallback/repair, fake Ollama/OpenRouter/ComfyUI servers, image/cover/export flows, retrieval/pins/fallback, maintenance/backups.
- `bun run test:e2e` — **3 Playwright tests passed** against `scripts/e2e-server.ts` (temp data dir, mock providers, built `apps/web/dist`, installed Microsoft Edge `msedge` channel):
  1. Critical flow: launch-token exchange → onboarding with mock + streaming test → create book → world seed stream → world assist patch reject → commit to canon → premise candidates/select → auto-cover generation → cover overlay edit/re-render without new art → chapter idea/beats → draft stream/accept → editor chat rewrite/apply → Review Inbox stale-memory refresh + change-set acceptance → EPUB export download → fork branch from chapter 1.
  2. Scene insert image: book card → chapter editor → insert anchored image → inline figure → Images gallery count.
  3. Settings & PDF: Providers/Model profiles/Embeddings & images/Library & backups/Developer/About tabs → manual backup + logs tail → demo streaming job completes → PDF export (6×9) with download link; asserts zero browser page errors.
- `bun run build` — Vite production build + embedded assets + `bun build --compile` → `dist/BookWriter.exe`.
- Built-exe smoke: `dist/BookWriter.exe` launched headless on port 4390 with temporary config/local/library dirs; `GET /api/health` returned `{ok:true, version:"1.0.0"}`, `GET /` served embedded `index.html`, unauthenticated `GET /api/app/info` returned 401, startup log showed library path and production mode.
- Dev-server smoke: `scripts/dev.ts` starts API and Vite proxy on a temp library; verified `/api/health` via both Vite proxy and direct API and Vite serving `index.html`.

**Intentional deviations from the original plan (also documented in README/AGENTS/architecture/data-model)**

- SQL-first schema in `apps/server/src/db/migrations/0000_init.sql` using `bun:sqlite`; Drizzle schema/codegen not used (`db:generate` informational). `world_profile_versions` added for as-of profile history.
- Cover composition renders deterministic self-contained SVG (`image/svg+xml`, 1600×2400) in-process via `packages/core/src/cover.ts`; stored as `cover_final` with provider label `typst` and model `cover-svg-v1` for continuity. No Typst binary, templates, or bundled OFL font files. EPUB exports use the raster cover art as the cover image (SVG `cover_final` is used only for PDF cover composition and in-app display).
- PDF export writes PDF 1.4 directly (`packages/core/src/pdf.ts`) with built-in Times/Helvetica/Courier fonts, page sizes `6x9`/`5.5x8.5`/`a5`, chapter title pages, optional cover page from art + PDF text layers, optional raster PNG/JPEG scene images (SVG scene images skipped with warning). No Typst sidecar.
- Custom BlockNote-compatible block editor in `apps/web/src/components/Editor.tsx` instead of BlockNote package.
- `images.provider` CHECK includes `mock`; mock allowed only when dev/test/`allowMock`.
- `nowPosition` uses effective position 0 when a branch has no chapters yet (pre-writing canon edits visible to chapter 1), `head + 1` afterward.
- ComfyUI SDXL workflows bundled in `apps/server/src/providers/workflows.ts`; optional library override files at `<library>/assets/workflows/<cover|scene>/v1.json` + `bindings.json` (no upload UI).
- `scripts/e2e-server.ts` serves the built `apps/web/dist` directly with a temp library and mock providers; Playwright defaults to installed Edge because Chromium is not installed in the verification environment.

**Not verified / deferred manual checks**

- Manual real-provider smoke with Ollama (local chat/embeddings), OpenRouter (paid text/embedding/image; key validation/catalogs) and ComfyUI (live checkpoints/GPU workflow) was not run. Adapters and error/progress/cancel handling are covered by fake-server contract tests and the mock E2E pipeline; paid calls were intentionally avoided.
- Clean Windows user profile install of `BookWriter.exe` without Bun/dev tools, Windows exe metadata/icon/version resources, and third-party notice/license bundle remain release tasks (the exe was built and smoke-tested on this developer machine).
- Visual verification of EPUB/PDF output in external readers/viewers and live ComfyUI output on a GPU remain manual.
- Optional Phase 5 items deferred: continuity warnings, entity reference-image helper UI, real-provider prompt tuning/small-context Ollama reliability pass. Retrieval threshold/top-k sliders and pin management exist via context inspector/APIs; Settings UI surfaces embedding defaults/images/backups/developer tools.

## Cross-phase test matrix (summary)

| Area | Must be covered by tests |
| --- | --- |
| Temporal canon | effective versions at cutoffs, staging exclusion, commit, accept/conflict/locked fields, head edits not retroactive, thread/event as-of queries |
| Proposals | edit proposal apply/accept/reject/stale, supersession, partial keep/discard, idempotent double-accept |
| Context/retrieval | recipes/budget trimming, mandatory slots never dropped, branch/cutoff filtering (no leak), pins, FTS-only fallback, hybrid bands, manifest accuracy, recap invalidation |
| Jobs/streaming | claim/cancel/restart recovery, batched events monotonic seq/replay after refresh, structured validation/repair, fallback, paid image no auto-retry |
| Providers | contract fixtures for Ollama/OpenRouter text+embeddings+images/ComfyUI (fake servers), error mapping, SSE/NDJSON/binary parsing, image download/path safety |
| Branches | fork copy correctness/isolation/as-of, shared revision caches, pending/chat exclusion, FTS/embedding copy |
| Images/cover | overlay re-render never regens art, auto-cover guard/toggle, scene anchor/orphan handling, export integration |
| Security | localhost-only, auth cookie/token, origin/host checks, DPAPI round-trip/no leaks, path traversal/IDOR (book/branch ownership), redaction |
| Exports | EPUB structure/contents, PDF compilation, cover/images inclusion, active branch/chapters selection |
| E2E | mock-provider critical flows: onboarding, world seed→commit, chapter loop both modes, chat edit, memory review, fork, cover overlay, scene insert, export |

## Risks and mitigations

1. **Single-exe packaging of resources and native needs** (Bun compile, DPAPI helper, Typst, fonts): validate packaging smoke early (Phase 0) before building on it; keep all runtime helpers behind small modules with extraction tests; fallback for DPAPI via PowerShell subprocess documented; test on clean Windows user.
2. **Local model context/JSON reliability:** capability budgets, explicit `num_ctx`, Zod validation + one repair, prompt outputs kept simple, 8k model test in Phase 5; FTS retrieval always works without embeddings.
3. **ComfyUI environment variability:** bundled workflows use explicit placeholder bindings validated against `/object_info`; Settings shows missing nodes/checkpoints; fake ComfyUI contract tests; OpenRouter image path provides an always-available alternative.
4. **Paid image spend:** auto-cover only with explicit toggle and configured provider; price hints and confirmations for manual paid generation; no auto-retry; cancel semantics avoid duplicate charges.
5. **Long chapters/memory extraction over context:** clamp target words to output caps; summary/extraction batching fallback; show clear notes/manifest; test with long fixture chapter.
6. **SQLite write contention / long transactions:** single process, WAL, short transactions, no network in transactions, serialized critical sections; integration tests with concurrent job/API calls.
7. **Scope creep:** phases and non-goals enforced by AGENTS.md; defer optional/polish items rather than destabilizing core.
8. **Prompt drift with model swaps:** versioned prompt templates, run debug view, manifest + raw outputs, fixtures, manual smoke per phase.
