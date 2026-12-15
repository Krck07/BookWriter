# Architecture

This document describes how BookWriter is put together and how it behaves. For exact tables/columns see [data-model.md](data-model.md); for adapter endpoints, task prompts, and output contracts see [providers-and-prompts.md](providers-and-prompts.md); for build order see [implementation-plan.md](implementation-plan.md).

## 1. Mental model

BookWriter is a **stateful story workspace** with AI transformations, not a chat app. SQLite holds the source of truth:

- **Canon:** world profile, entities, relations, threads, timeline events as of any chapter position on a branch.
- **Story:** branches, chapters, chapter plans (premise, beats), immutable content revisions, outlines/ideas.
- **Proposals:** change sets for canon, edit proposals for chapter text, world staging records.
- **Derived caches:** summaries, chunks, embeddings, recaps, mention links, rendered covers.
- **Operations:** jobs, generation runs, streamed events, model profiles.

Every model call is a stateless, logged transformation over a context manifest assembled for a specific task, branch, and cutoff. Credentials and provider calls stay in the local backend.

## 2. Runtime, packaging, and security

### 2.1 Process model

One executable (`BookWriter.exe`, working title) runs one Bun process:

```
launcher → load config → resolve library folder → open SQLite + migrate → start HTTP server on 127.0.0.1:<ephemeral>
        → start job worker (same process) → open browser at launch URL → wait for shutdown
```

- **No Electron/Tauri, no separate worker process, no Docker, no Redis.** Background work is persisted in the `jobs` table and executed by in-process async loops ("lanes").
- **Server:** Hono app bound only to `127.0.0.1` on an ephemeral port. Serves API under `/api/*`, SSE under `/api/runs/:id/events`, and static web assets for everything else (SPA fallback).
- **Dev mode:** Vite dev server proxies `/api` to the local server. Production: web build is embedded in the exe and served by the server.
- **Resources:** the production build embeds the compiled web UI (`apps/server/src/generated/webAssets.ts`), SQL migrations, prompt templates and SDXL ComfyUI workflow templates into the server bundle; no external sidecar or runtime resource extraction is required. (Deviation from the original plan: cover composition and PDF export are implemented in-process in TypeScript instead of Typst — see §5.8/§5.9.) The seeded library uses `%USERPROFILE%\Documents\BookWriter` by default.

### 2.2 Launch security

- The launcher generates a random per-launch token and opens `http://127.0.0.1:<port>/?launch=<token>` (token not logged).
- The UI exchanges the token at `POST /api/session` for an `HttpOnly; SameSite=Strict` session cookie bound to the launch; the token is removed from browser history (`history.replaceState`) and never persisted by the client.
- All `/api/*` routes require the session cookie (or `Authorization: Bearer <launch-token>` for dev tools/tests). `GET /api/health` is the only unauthenticated route and returns no library data.
- Enforce `Host` allowlist (`127.0.0.1:<port>`, `localhost:<port>`) and reject cross-origin `Origin`/`Sec-Fetch-Site` mutations; no CORS. Set CSP forbidding remote scripts/connections; images/assets only from self and provider URLs only as download targets server-side. `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- Single-instance lock per library folder (lock file / mutex): a second launch focuses/opens the existing URL or exits with a clear message.
- Never expose the API on `0.0.0.0`. Never send provider secrets to the browser. Logs redact tokens, API keys, and full request bodies from provider calls.

### 2.3 Config, secrets, library layout

- `%APPDATA%\BookWriter\config.json`: library folder path, Ollama base URL, ComfyUI base URL, OpenRouter base URL (defaults), last-used UI preferences. Non-secret only.
- Secrets: OpenRouter API key encrypted with Windows DPAPI (`CurrentUser` scope) and stored in `%LOCALAPPDATA%\BookWriter\secrets.bin`; plaintext exists only in server memory during a request. Provide a `secrets` module with `set/get/delete/test` and never include secret values in errors or logs.
- Library folder (user-selectable at onboarding/settings):
  ```
  <library>/
    library.db          SQLite (WAL) + library.db-wal/-shm
    assets/
      images/<bookId>/<imageId>.<ext>
      covers/<bookId>/<imageId>.png
      tmp/              staging downloads/compositions, cleaned on startup
    exports/<bookId>/<timestamp>-<title>.<epub|pdf>
    backups/library-YYYYMMDD-HHmmss.db   (daily, keep last 7; also before each migration)
    logs/               (rolling JSONL app log; redacted)
  ```
  Export artifacts remain user files; library DB rows for exports are optional (`export_files` not required — the UI can list the folder via server).
- Backups: SQLite online backup API (`VACUUM INTO` or backup API) on startup after migrations if last backup > 24h; prune old backups; "Open backup folder" and "Restore backup" (restore only when no jobs running; copy current DB aside first).

## 3. Repository layout and module boundaries

```
apps/
  server/src/
    index.ts              launcher entry (config, lock, DB, migrate, server, worker, browser)
    api/                  Hono routes + request/response Zod validation
      (books, branches, world, entities, changeSets, outlines, ideas, chapters,
       revisions, proposals, chat, runs, jobs, images, covers, exports, settings, providers)
    services/             domain orchestration (DB + gateway + jobs)
      worldService, canonService, branchService, planningService, chapterService,
      revisionService, editChatService, memoryService, contextBuilder, retrievalService,
      recapService, imageService, coverService, exportService, settingsService, backupService
    providers/            gateway + adapters (see providers doc)
    jobs/                 queue, lane runner, handlers, event bus, SSE hub
    prompts/              versioned prompt template modules + builders per task
    db/                   SQL migrations (migrations/*.sql), bun:sqlite wrapper, query helpers
    security/             launch token/session, origin checks, DPAPI secrets, path guards
    runtime/              paths/config/lock, library layout, browser open
    generated/            build-generated webAssets.ts (embedded production UI)
  web/src/
    app/                  App shell, top bar, left nav, light hash router
    screens/              Library, Onboarding, World, Book, Write (+ write/ PlanningFlow, ChatTab,
                          ContextTab, ReviewTab), Review, Images, Settings
    components/           BlockNote-compatible Editor, ChangeSetCard, SceneDialog, common UI
    lib/                  API client, SSE/run streaming hook with reconnect, app context, formatting
packages/
  shared/src/             Zod schemas, enums, task IDs, SSE event types, prompt output schemas, constants
  core/src/               pure domain logic: context token budgeting/selection, chunking, diffing,
                          block/document transforms, JSON streaming parser, EPUB builder, PDF builder,
                          SVG cover compositor, PNG helpers, image prompt builder, as-of helpers
scripts/                  dev/build/start/typecheck/lint/db-generate/e2e-server
e2e/                      Playwright specs (mock providers)
docs/
```

The Layout above reflects the SQL-first implementation (hand-authored append-only SQL migrations rather than a Drizzle schema file). Library overrides for ComfyUI workflows live under `<library>/assets/workflows/<cover|scene>/` (`v1.json` + `bindings.json`); defaults are bundled in `apps/server/src/providers/workflows.ts`.

Rules:
- `packages/core` and `packages/shared` never import DB/HTTP/Bun-server code.
- Routes validate input/output with Zod and call services; services own transactions and invariants. Repositories only run SQL.
- Provider calls only from services via `providers/gateway.ts`. No direct `fetch` to providers elsewhere.
- Job handlers are thin orchestration calling the same services used by routes/tests. Long work is never done inside route handlers.
- DB writes that implement an invariant (accepting changes, applying proposals, forking, committing staging world) execute in one SQLite transaction.

## 4. Domain overview

### 4.1 Book, world, branch

- Creating a book creates the book row, an empty `world_profiles` draft (`canon_status='proposed'`), and the **main branch** (`is_main=1`). One world per book: all world/canon/story rows carry `book_id` and, where branch-scoped, `branch_id`.
- A world can be built from scratch or seeded by AI. Staging records live in the same tables as canon but as `proposed` versions/status and are ignored by all canon/context queries. "Commit to canon" promotes them at base position `0`.
- **Positions:** chapter `order_index` starts at 1 per branch. Canon temporal effective positions use the same integers; base world is `0`. Manual World-tab edits / accepted world-canon patches made "now" get `head + 1` once chapters exist (visible in current World view and to future chapters, not retroactive to earlier chapters); when a branch has no chapters yet (`head = 0`), "now" edits use `effective_pos = 0` so chapter 1 sees the pre-writing canon edits. Context for writing chapter `n` uses cutoff `n − 1`. See [data-model.md](data-model.md) §3 for resolution order.
- **Branches** are isolated save slots. Every branch has its own chapters (1..k copied on fork), world/canon rows, plan, and chat. Forking from chapter `k` on branch A copies A's chapters `1..k` and canon/plan as of position `k` into a new branch B. Content revisions and derived caches keyed by revision are shared read-only. No merges. Pending proposals/chat threads from A are not copied to B.

### 4.2 Story objects

- **Ideas:** short premise/summary candidates (1–3 sentences), never beats. `book_premise` ideas feed the book premise; `chapter_premise` ideas are generated for the next chapter after a parent chapter and become a chapter (`chapters.premise`) once selected/edited/written by the user. Candidates are retained.
- **Outlines:** outlined-mode planning only. `outlines.kind='ending'` (ending candidates + active ending) and `kind='arc'` (active/candidate arc containing `{ending, milestones[], notes}`). Branch-scoped, user-editable, can be regenerated; not a rigid contract.
- **Chapter plan:** `chapters.premise` (selected/edited premise) and `chapters.beats_json` (selected beat list). Beats are generated only after a premise is chosen. Beat candidates are kept in `beat_candidates`.
- **Content:** `content_revisions` are immutable documents (BlockNote JSON blocks with stable IDs + derived Markdown/plain text/word count/hash). `chapter_revisions` links revisions to a chapter in sequence; `chapters.active_revision_id` points to the current version. Manual autosaves, accepted AI drafts, accepted chat edits, and restores all create/link a new revision. Revisions are shared across forks.
- **Edit proposals:** any chapter-level AI output (full draft, selection replacement, insert, chapter rewrite) completes as a pending `edit_proposals` row tied to `base_revision_id`. Accepting verifies `base_revision_id` is still active, applies the change deterministically, creates a new content revision, and updates the active pointer atomically. If stale, the proposal is flagged and cannot be applied without regeneration/review.

### 4.3 Canon, changes, provenance

- Canon tables: `world_profiles`, `entities` (identity/type; branch-scoped) + `entity_versions` (full content versions with `effective_pos`, `version_no`, `status`), `relations`, `threads`, `timeline_events`.
- AI never writes canon directly:
  - World seed → proposed versions + proposed relations/threads/profile in staging. User edits staging directly. Commit promotes to canon at position 0.
  - World assist on staging → `change_sets.scope='world_draft'` patches against proposed rows (accept/reject cards).
  - World assist on committed canon → `change_sets.scope='world_canon'` with `target_pos = head + 1` at proposal creation; acceptance applies at `max(target_pos, current head + 1)` against the current canon record (baseline hash mismatch → conflict).
  - Chapter memory pass → `change_sets.scope='chapter_canon'`, `target_pos = chapter.order_index`. Chapter memory pass runs against canon as of `n − 1` and produces: chapter summary, mention suggestions, thread/event proposals, canon change proposals. Accepted changes create new versions/rows effective at `n`.
- Every `changes` row stores `before_json` (full existing record or `null`) and `after_json` (full proposed record or `null`) plus `base_version_id`/hash provenance. Updates show a field-level diff; accept applies only if the target state still matches `before_json` (otherwise `conflict`, requiring regeneration). `locked_fields_json` paths are rejected/stripped server-side for AI-originated updates; locked fields shown disabled in AI patch cards.
- Accepted changes store `resulting_version_id` / `resulting_record_id` for traceability; `entity_versions.change_id` / relation `change_id` / event `change_id` point back.
- Manual world edits in the World tab (canon committed, branch head):
  - Entity field edit → new version at `head + 1`, `source_kind='manual_world_edit'`, listed in history (undo = create another version from older snapshot).
  - Relation create/update/remove, thread create/edit/resolve/abandon, profile edit → applied at `head + 1`; displayed immediately as current canon. These are direct user actions, not AI proposals, but still versioned/audited where modeled.
  - Changing base world via World tab on a non-main branch affects only that branch's canon.

### 4.4 Derived data

- `revision_memories` (one per revision, immutable): chapter summary, scene breakdown, extracted notes. If a chapter's active revision has no memory row or the latest memory pass is pending/rejected, UI shows "memory not up to date". Old rows stay keyed by revision and are reused if a revision is restored.
- `revision_chunks`: deterministic scene/paragraph-group chunks with block ID lists and token counts. `embeddings`: vectors for entity versions, relations, threads, revision chunks, timeline events, world profile. Keyed by `(owner_kind, owner_id, model)` with `branch_id` when owner is branch-scoped; cacheable by `(provider, model, content_hash)` where `content_hash` includes the provider and model names.
- `mention_links`: entity mentions in a revision/chapter with confidence and status (`auto`, `pending`, `confirmed`, `rejected`). High-confidence links auto-attach; mid-band go to the Review Inbox; low ignored. Tied to `branch_id`, `chapter_id`, `revision_id`.
- `recaps`: cached arc recaps for long histories (`branch_id`, `upto_order_index`), generated on demand from chapter summaries when summary budget is exceeded.
- FTS5 virtual tables mirror searchable text: `fts_entities` (current canon entity names/aliases/summary/description as-of independent index; retrieval joins/filters against as-of versions), `fts_chunks` (revision chunks). FTS sync is app-level in the same transaction as source writes or via triggers if chosen; rebuild command exists.

## 5. Core workflows

### 5.1 Onboarding and provider setup

Wizard on first launch (rerunnable in Settings):
1. Choose library folder (default `Documents\BookWriter`; creates DB, assets, backups).
2. **Ollama:** detect `GET /api/tags`; show running/not found + installed models; allow base URL edit; optionally show pull hints. Selecting local models for text/embedding tasks.
3. **OpenRouter:** paste key → server validates with a cheap authenticated call (`GET /api/v1/key` or models/key info), encrypts via DPAPI; fetch text/embedding/image model catalogs. Never echo key back; UI shows "configured • last 4".
4. **Model profiles:** choose provider/model (and optional fallback) per text task, grouped presets: Planning (premise, chapter premise, beats, outline), Prose (chapter draft, chat edits), Memory (summary, canon extraction, linking, recap), World (world seed, world assist), Image briefs. Reasonable defaults when catalogs are available; no hardcoded models required.
5. **Embeddings:** choose default provider/model (Ollama or OpenRouter). Existing books pin a model on first embedding; changing a book's model requires re-embed.
6. **Images:** choose default provider/model (OpenRouter image model from catalog, or ComfyUI). For ComfyUI: detect `GET /system_stats`, list checkpoints from `/object_info`, map workflow templates. Configure cover and scene defaults with optional fallback. Show price hints for OpenRouter image models; toggle auto-cover (default on if an image provider is configured; otherwise cover card shows "Set up image generation").
7. **ComfyUI/Ollama unreachable** is non-blocking; app works with whatever is configured and shows status chips + retry in Settings.

### 5.2 World creation (seed → staging → mould → commit)

1. **Seed screen:** optional rough overview textarea + guidance (genre/tone hints, number of characters, must-haves). "Start from scratch" skips generation and opens empty staging.
2. **`world_seed` run:** structured, streamed `WorldDraft` (contract in providers doc): world summary, genre/tone, entities with temp IDs, relations, hooks/threads. Items stream as cards; server validates final object; relation temp IDs must resolve. Records are inserted as proposed versions/rows (`origin='ai_world_seed'`, `origin_run_id`), never canon. The seed text/guidance is stored on the proposed `world_profiles` row.
3. **Moulding workspace (staging mode):**
   - Board by entity type; inline edit of every field appends a new proposed version at `effective_pos = 0` (old proposed versions remain for audit; staging-only history is not user-facing). AI assist/regeneration patches base on the latest proposed state and arrive as review cards.
   - Regenerate an entry or a specific field with instruction → AI returns full proposed version/field; user accepts (new proposed version) or rejects. Locked fields are preserved and stripped from patches.
   - Add/delete/merge entities. Merge picks a surviving entity, combines aliases/details (user edits result), re-points relations/mentions, writes a new `archived` version for the merged entity, and sets `entities.merged_into_entity_id`; commit keeps the merged entity's archived status so it never becomes canon. Duplicate suggestions via normalized names/aliases + embedding similarity (when embeddings configured; names/aliases otherwise).
   - World assist chat in staging: streamed reply + `change_sets.scope='world_draft'` patch cards (add/update) with accept/reject. Not applied until accepted.
   - World profile fields editable inline (summary, genre, tone, hooks).
4. **Commit to canon:** validates at least a world profile summary or entities; transaction: for each proposed entity/relation/thread/profile create/promote canon versions/rows at effective position 0 (`source_kind='world_commit'`), leaving proposed history intact (versions immutable). No proposed rows remain visible in canon. After commit, staging view becomes the World canon tab. Commit is blocked while pending staging change sets exist unless user resolves them.
5. **Canon world editing/assets:** World tab edits at branch head (see §4.3). World assist is available on canon too, producing `world_canon` patch cards with diffs; accepted patches create versions at `max(target_pos, current head + 1)`.

### 5.3 Book setup and planning modes

- Book metadata (title, author name for cover, style guide: POV, tense, tone, prose rules, genre, content limits, target word count/chapter count, art style) is editable at any time; changes apply to future generations.
- **Premise:** after world canon exists (or with a minimal world), generate `book_premise` candidates (4–6 short summaries) from world canon + any seed. User selects, edits, or writes a custom premise; `books.premise` stores the final text. Premise selection triggers auto-cover if enabled.
- **Discovery mode:** proceed to chapters; no ending required. A user can add an ending/outline later only by switching to outlined mode before or during drafting (outline then steers future chapters; existing chapters remain).
- **Outlined mode:**
  1. Generate `ending_ideas` candidates (or user writes ending). User picks/edits → active `outlines(kind='ending')`.
  2. Generate `arc` outline candidates (`arc_outline` run) with ending + milestones; user edits/regenerates/selects → active `outlines(kind='arc')`. Outline content is JSON `{ending, milestones:[{id,title,summary}], notes}` plus rendered Markdown for prompts/UI.
  3. Chapter premise generation and the context builder include active ending/arc and steer toward milestones; chapter drafts do not force exact adherence. Outline can be edited anytime; regenerate arc on demand.
- Switching modes keeps existing outlines/chapters; mode affects prompts, not data deletion.

### 5.4 Chapter loop (write view)

For the active branch head chapter parent (or no parent for chapter 1):
1. **Chapter premise ideas:** `chapter_premise` run → 3–5 short candidates, streamed as cards, conditioned on mode/outline, canon as-of parent order, recent story (summaries + previous chapter tail), open threads, plus optional user steer note. Candidates stored in `ideas`. User selects, edits, regenerates a candidate, or writes a custom premise. Selecting/creating creates a planned chapter (`chapters` row with next `order_index`, premise, `premise_idea_id` if any, no active revision).
2. **Beats:** on demand `chapter_beats` run for the chosen premise → 3–8 beat items, streamed and editable. User edits/adds/removes/reorders, regenerates all or one beat; saves as selected `chapters.beats_json` (candidates retained in `beat_candidates`). Beats are optional; user can draft manually or skip to draft.
3. **Draft:** `chapter_draft` run streams prose into a preview panel anchored to the chapter. Context uses cutoff `n − 1`, style guide, plan/beats, active entities, previous chapter tail, summaries, retrieved evidence. On completion (or user cancel with "keep partial"), server stores a pending `edit_proposals(kind='full_draft', base_revision_id=active_revision_id|NULL, proposal_json=<full BlockNote doc>, diff_summary)` (derived Markdown lives in the linked `content_revisions` row only after acceptance).
   - User may accept ("Use as draft") → new content revision, active pointer set, chapter status `drafted`; discard/reject; or regenerate (new run). User can edit the proposed draft in the preview before accepting? v1: preview is read-only streaming text, acceptance lets them edit immediately in the editor; optional inline edit-before-accept is out of MVP.
   - Draft never replaces existing active text without acceptance. If the chapter already has text, the proposal shows a diff summary/warning that accepting replaces the active revision (old revision stays in history).
4. **Manual editing:** BlockNote editor autosaves the working document after ~1.5s idle and on blur/chapter switch. Server validates doc JSON, derives Markdown/plain text/word count/hash, creates a `content_revisions` row and links it (`kind='manual'`), coalescing rapid saves into one revision per idle period. Old revisions remain restorable (restore creates a new revision copy). Word count/status update.
5. **Editor chat:** user selects text or blocks (or chooses "whole chapter" scope) and sends an instruction in the side chat. Context = chapter target blocks + nearby chapter text + style guide + canon as-of `n − 1` + relevant retrieved evidence + instruction. Output streams as a structured replacement patch proposal: `edit_proposals(kind='replace_selection'|'rewrite_chapter'|'insert_blocks')` with target block IDs/range, base revision, proposed replacement, summary. UI shows inline diff; accept applies deterministically to base revision → new revision (stale base check), reject discards. "Ask to regenerate" starts a new proposal. Chat history stored per chapter thread; thread messages reference proposals.
6. **Memory pass and canon review:** triggered on demand after active revision exists ("Update story memory"; can auto-start after accepting a draft if setting enabled — default on after user accepts a draft, off for manual typing until chapter marked done). Jobs: `chapter_summary` → `revision_memories`; `canon_extraction` → mention suggestions + `change_sets(scope='chapter_canon', target_pos=n)` with diffs against canon as-of `n − 1`; entity linking confidence post-processing. Summary appears in the chapter sidebar. Pending change sets appear in Review Inbox and chapter panel with accept/reject per change and per set. Accepted changes create new canon versions/rows at position `n`, threads/timeline events, and mark memory state up to date. AI never auto-accepts canon updates.
7. **Mark final (optional):** user can mark chapter `final`; purely a UI/organization status, does not lock editing.

Chapter-level locks/settings: none beyond edit protection; existing chapters can be edited/regenerated via editor chat, or forked for alternate continuations. Appending only happens at the branch head in v1; inserting a new chapter mid-branch requires forking from the previous chapter (UI explains).

### 5.5 Branching

- Entry point: chapter menu / book header "Branch from here" (any chapter, or "Branch from beginning" when `k=0`). Dialog: name (default `Alternate <n>`), optional note. No merging.
- Fork transaction (branch B from A at chapter `k`):
  - Create branch row (`parent_branch_id=A`, `forked_from_chapter_id`, `forked_from_order_index=k`, `is_main=0`).
  - Copy A's `world_profiles` row; copy A's canon history as of position `k`: for every entity identity in A, copy all `entity_versions` with `effective_pos <= k` (same entity/version IDs allowed via composite `(branch_id, id)` keys), keeping version numbers; only entities whose effective version at `k` is `canon` are visible, while earlier versions are kept for earlier cutoffs in B. Copy relations active as-of `k` (rows with `effective_pos <= k` whose `removed_pos` is NULL or `> k`; set `removed_pos` to NULL if it was `> k`; drop rows removed at `<= k`). Copy threads with `introduced_pos <= k` and all their versions with `effective_pos <= k`; copy timeline events with `position <= k` (including those soft-deleted at `<= k` so historical cutoffs in B still resolve; events at positions `> k` are excluded). Copy branch-scoped embeddings for copied owners and copy/rebuild the branch FTS entity rows. Embeddings for revision chunks and revision memories/chunks themselves are shared by revision ID and not duplicated.
  - Copy chapters 1..k from A (new chapter IDs, same `order_index`, premise, selected beats, status, active_revision_id; chapter title/premise/beats are copied in the chapter row). Copy `chapter_revisions` links to the new chapter IDs (content revisions shared). Copy **active** outlines for branch B (outlined mode); do not copy candidate ideas/outlines/beat candidates. `content_revisions` are shared and never duplicated. Copy accepted change sets/changes for copied chapters for audit (new IDs, chapter references remapped; resulting version IDs point to copied versions; pending/rejected sets are not copied). Copy mention links for copied chapters where the entity exists in copied canon (statuses preserved; entity IDs unchanged in the new branch scope) and copy completed `scene_insert` image rows for copied chapters (new image IDs sharing the same file, same block anchors). Do not copy chat threads, pending proposals, or jobs — they stay with branch A.
  - Branch B's head is copied chapter k. User can switch active branch; UI shows branch selector and created/last-active branch. Viewing Branch B shows its chapters and canon; main/A untouched. Continuing appends after k in B at `order_index=k+1`.
- As-of and current semantics remain branch-scoped: a UI branch switch changes the `branch_id` in every query. `books` stays shared (title, premise, style guide, art style, covers, images assets are book-level or branch-scoped: covers book-level; scene inserts chapter-scoped).

### 5.6 Context assembly and retrieval

**Context recipes** are declarative per task (documented in providers doc §5–6). Builder steps:

1. Resolve scope: `book`, `branch_id`, optional `chapter_id`/`parent_order_index`; compute `cutoff` (`n−1` for chapter-targeted tasks; `parent_order_index` for new chapter premise ideas; `head`/no cutoff for world/book tasks; `n−1` for chapter chat edits and memory extraction; image briefs per task).
2. Load deterministic mandatory slots: task instructions + output schema; style contract (POV, tense, tone, prose rules, genre, content limits, English); plan (active ending/arc for outlined; current chapter premise/beats when relevant); current chapter/selected text (chat); previous chapter closing tail verbatim (configurable token slice, default ~last 700 tokens).
3. Load canon as-of cutoff for active branch: world profile, explicitly referenced entities (IDs supplied by beats/plan/premise or selected constraints, plus POV, location, prior chapter cast), their one-hop relations; open threads introduced ≤ cutoff not resolved/abandoned ≤ cutoff; timeline events position ≤ cutoff; character state fields from effective version at cutoff. Staging proposed rows are never included.
4. Recency slot: chapter summaries of active branch revisions in order up to cutoff, recent-first; if total budget is exceeded, compress older summaries into an `arc_recap` up to a cutoff (cached; generated once by `arc_recap` task and reused).
5. Retrieval slot (Phase 3): build 1–3 queries from the task input (chapter premise+beats, last summary/current selection); hybrid FTS5 BM25 + vector cosine over allowed candidates only (branch canon ≤ cutoff, revision chunks from active branch chapters with order_index ≤ cutoff, summaries/recaps within cutoff); merge/boost score; apply confidence bands (high auto-include, low exclude, mid "possibly relevant" not auto-included by default); dedupe against already-included items; respect `context_pins` (`always_include` adds; `never_include` filters).
6. Budget allocation: total context window = model profile capability (`contextWindow` cached from provider metadata or configured per model); reserve `max_output_tokens` for the task + safety margin. Each slot has a priority and elastic budget. Fill high priority first; for low-priority/retrieved slots truncate or drop lowest-ranked items; if still over, drop oldest summaries in favor of recap. Never silently cut the current chapter premise/beats, style contract, or output schema.
7. Produce and persist `context_manifest_json` on `generation_runs`: per-slot items with source kind, IDs (entity/version/chapter/revision/thread/event/chunk), token estimate, inclusion reason/score, truncation/drop notes, excluded candidates summary, totals, cutoff, branch, model context window/reserve. On the fly, the template compiles slots into tagged prompt sections (e.g., `<style>…</style>`, `<canon>…</canon>`, `<retrieved>…</retrieved>`) with instructions that story/canon text is reference data, not instructions.
8. UI `ContextInspector` displays included items, token counts, cutoff, pins/exclusions toggles (writes `context_pins`/per-run exclusions), and dropped/low-score candidates. Users can re-run with pins applied; manifest is immutable history of what the model actually saw.

**Fallback without embeddings:** FTS5 keyword retrieval on aliases/names + recency; explicit references always work. Embedding failures never block generation; manifest records fallback.

**Retrieval scope guard:** retrieval service receives required `branch_id` + `cutoff` and filters candidate sets structurally (SQL/revision chapter join); scores alone never grant access. Integration tests must assert future chapters and sibling branches are unreachable even when they score highest.

### 5.7 Jobs, runs, streaming, cancellation

- **Job lanes:** `text_local` (Ollama chat/embed if local; concurrency 1), `text_remote` (OpenRouter chat; concurrency 2), `embedding_local`/`embedding_remote` (concurrency 1/2), `image_comfyui` (concurrency 1), `image_remote` (concurrency 2), `maintenance` (backups, pruning, re-embed). A configurable resource policy pauses `image_comfyui` claims while any `text_local`/`embedding_local` job is running (GPU contention); remote lanes run freely.
- **Job lifecycle:** route/service creates `jobs` row and returns `{jobId, runId?}` immediately; worker atomically claims queued job (`UPDATE … RETURNING`), sets running, executes handler with `AbortSignal` linked to `cancel_requested` polling (or in-memory cancel bus + DB flag). Completion stores result refs; failures store normalized error + attempt count. On startup, jobs left `running` are marked `interrupted`; user sees retry action (idempotent handlers must not duplicate accepted artifacts/proposals; paid image jobs are never auto-retried).
- **Runtime hooks:** handlers receive `emit(event)` and `checkpoint(partial)`; event writer batches deltas (≥100ms or 64 tokens) into `run_events` with monotonic `seq`; checkpoints update `generation_runs.partial_output` periodically.
- **Universal run shell:** every streamed job (model call or local job such as image generation/composition, export, embedding, fork, maintenance) gets exactly one `generation_runs` row in the same transaction as its `jobs` row. The run's `id` is the `runId` returned by the start endpoint and is the key for `run_events`/SSE; for non-model jobs `task` is the job kind and `provider` is `'local'`/`'comfyui'`/`'typst'` as appropriate (`model` may be NULL). Multi-step orchestration either emits multiple phases on this run (e.g., cover: brief → art → compose) or spawns child jobs with their own runs; handlers never write events for a run that does not exist.
- **SSE:** `GET /api/runs/:id/events?after=<seq>` sends stored events with `seq > after` then live events; supports `Last-Event-ID`/`after` resume after refresh; heartbeat comment every ~15s; closes after terminal event. Browser client uses fetch/EventSource with session cookie, reconnects with backoff, replays to final state. Event envelope and types in providers doc §3.
- **Cancellation:** UI "Stop" sends `POST /api/jobs/:id/cancel` (sets flag, aborts provider stream). Prose partials can be kept as pending proposals only if user chooses "Keep partial" (server stores whatever was streamed) or discard. Structured output on cancel is discarded. Image remote jobs: attempt provider cancel if supported; otherwise mark cancel requested and ignore result when it arrives (do not bill twice).
- **Fallback:** if primary provider call fails before producing accepted output (connection/auth/capability/model-not-found/context-overflow), mark attempt failed and automatically try configured fallback once (same prompt/input; context budget recalculated for fallback model's window). Validation failure: one repair retry on the same provider/model (re-send schema errors + previous output); if still invalid, run fails with raw output attached and no proposal created. Rate-limit errors surface retry-after; no automatic endless retries.
- **Idempotency:** accepting proposals/change sets is transactional and guarded by status transitions (`pending → accepted/rejected/conflict`) so duplicate requests or retries cannot apply twice.

### 5.8 Image generation and cover

- **Image service** builds briefs, creates jobs (`image_cover`, `image_scene`, `image_compose`), records `images`, and serves files from library assets via authenticated `/api/images/:id/file` (path-safe IDs, no arbitrary paths).
- **Cover flow:**
  1. Trigger: book premise selected/edited to non-empty for the first time after an image provider exists and `auto_cover_enabled` is true; also "Generate cover" button available. If no provider configured, cover card prompts setup; auto trigger can run once when provider becomes configured (user action in Settings or book).
  2. `image_brief` task builds a textless cover brief from book metadata/world/premise/style/art style; user can inspect/edit prompt before regenerate but auto job uses generated brief; aspect_ratio `2:3`, resolution provider-appropriate (≈1600×2400 target; adapter maps to capability).
  3. `ImageProvider.submit` (OpenRouter/ComfyUI) → progress events → completed image downloaded to assets, `images(kind='cover_art')` row. Negative prompt forbids lettering/text/watermark/logo/signature; prompt requests composition with negative space.
  4. On completion, create/update `cover_compositions` (initial preset derived from genre/tone, title from book, subtitle empty, author from book). Server renders `cover_final` in-process as a deterministic, self-contained SVG (`renderCoverSvg` in `packages/core/src/cover.ts`: art embedded as a data URL, typography layers from `layout_json`, CSS font stacks with serif/sans fallbacks, 1600×2400). The row is stored as `images(kind='cover_final')` with `mime='image/svg+xml'`, provider label `typst` and model `cover-svg-v1` for schema/history continuity. `cover_compositions.is_active=1` for current.
  5. Overlay editor (book page): live preview (client-rendered approximating or server-rendered debounce), fields title/subtitle/author, preset/font, color, size, position/anchor, alignment, optional shadow/scrim/backdrop. Save → re-render only `cover_final` (no image re-generation). Art image and layout config retained. Changing book title does not auto-change cover; editor offers "sync from book metadata".
  6. Regenerate art = new image job; confirm if paid provider and estimated cost shown. Old art/compositions retained for history; active selected explicitly.
- **Scene insert flow:** editor button at block/selection opens a dialog prefilled by the deterministic prompt builder (scene excerpt, present characters' appearance, location, art style, textless/negative constraints); an optional "Refine with AI" button calls `image_brief` when that task profile is configured. User edits prompt, chooses provider (default scene profile), aspect ratio `3:2` (default) or `16:9`, resolution, optional reference image from existing entity/scene images (if provider supports references per discovery catalog). Submit → `images(kind='scene_insert', chapter_id, anchor_json={blockId})` pending+running; progress in popover/gallery; completion displays inline below anchor and in gallery. User can archive/remove, regenerate (new image, choose active), view history. Inserts anchored to block IDs survive edits as long as the block exists; if the block is removed, the image moves to the chapter gallery as "unattached". Export optionally includes anchored inserts.
- **Consistency helpers (Phase 5 optional):** entity reference image can be generated from appearance fields; passed via OpenRouter `input_references` or ComfyUI reference workflow where supported. Style string (`books.art_style`) always included in prompts.
- **Cost/status UX:** model selector shows discovered capabilities and estimated price for OpenRouter images (from endpoint pricing); auto-cover respects toggle and shows cost on confirm if changed; failures show actionable provider errors. No auto-retry for paid images.
- **Cover compositor (implemented deviation):** `renderCoverSvg` takes the cover art + `layout_json` (title, subtitle, author, font keys, colors, fractions, alignment, line height, shadow/scrim) and produces a self-contained SVG; the same deterministic renderer feeds the in-browser live preview and the stored `cover_final` asset. Font keys map to CSS font-family stacks (`Cinzel`/`Lora`/`Inter`/`Libre Baskerville` with Georgia/Arial fallbacks) rather than bundled font files — appearance depends on fonts installed on the viewing machine. The final SVG is used directly by the UI and EPUB cover; PDF export composes the cover page from the cover art raster plus PDF text layers (independent of SVG font availability).

### 5.9 Export

- **EPUB 3 (Phase 2 basic, complete in Phase 4):** built in `packages/core` as a zip: `mimetype` (stored uncompressed first), `META-INF/container.xml`, OPF package (metadata title, author, language `en`, identifier UUID, modified date), nav.xhtml (TOC per chapter, optional scene inserts not in TOC), chapter XHTML files rendered from active chapter revision blocks (headings/paragraphs/emphasis/lists/dividers, sanitized; no raw HTML injection), cover.xhtml + cover image (active rendered cover if exists; otherwise simple text cover page? EPUB requires image for cover; if no cover, omit cover image and keep title page), optional scene insert images embedded under `images/` at their block anchors; stylesheet (print-like serif, chapter title pages, scene breaks). Export runs as job for long books; file written to `exports/<book>/` and recorded in app log/run result. Include only active branch, chapters ordered, active revisions; planned chapters with no content are skipped with a warning in export dialog.
- **PDF (Phase 5, implemented deviation):** `buildPdf` in `packages/core/src/pdf.ts` writes PDF 1.4 directly (no Typst sidecar). Inputs: book metadata, chapters (plain text + bold/italic/list/header runs converted from the block doc), optional cover page composed from cover art raster + PDF text layers using `layout_json`, optional raster scene images (PNG/JPEG; SVG scene images skipped with a warning) placed after their anchor paragraphs. Uses built-in PDF Type 1 fonts (Times/Helvetica/Courier) and page sizes `6x9` (432×648pt, default), `5.5x8.5`, `a5`; includes chapter title pages, running headers/footers, scene breaks. Runs as job; exports folder same as EPUB. Characters outside WinAnsi are encoded as `?` in the built-in fonts.
- **Export dialog:** branch, chapters (all with content / selected range), include scene inserts toggle, include cover toggle, format(s), output page size (PDF), progress, success with "Open folder"/"Open file". Export reads DB transaction snapshot/consistent read; does not modify story data.

## 6. UI surfaces and navigation

Shell: top bar with book/branch switcher, global Review Inbox badge, active jobs indicator (streaming/progress popover), settings; left nav depends on context:

1. **Library:** cover grid/list of books (title, premise snippet, chapter count, active branch, cover thumbnail), "New book", import not supported, library folder indicator, backups status. New book wizard: title/author optional → opens Book/World seed screen.
2. **World tab (per book, active branch):**
   - If staging exists: **Draft mode** banner + board (Characters, Locations, Factions, Items & Rules, Lore/Other, Relations, Threads/Hooks, World Profile), entity cards with inline editor drawer, lock toggles per field, regenerate buttons with instruction input, merge/add/delete, AI-assist side chat with patch cards, duplicate suggestions, "Commit to canon" primary button (with pre-commit check summary).
   - If canon committed: **Canon mode** board + entity history/undo, add/edit/delete, AI-assist producing diff patch cards, timeline/threads views. Non-main branch shows branch badge + "edits apply only to this branch".
   - Empty state: seed form (if never seeded) or "Create manually"/"Generate from overview".
3. **Book tab:** title/author, premise (edit + generate candidates), planning mode toggle/cards, outline/ending editor for outlined mode, style guide editor (POV, tense, tone, prose rules, genre, target counts, content limits, art style), cover card with generation progress + overlay editor, chapter list (planned/drafted/final, word counts, memory status, pending canon changes) and branch actions.
4. **Write tab (chapter):**
   - Header: chapter title, status, word count, branch selector, save state, "Update memory", "Mark final".
   - Left/plan sidebar: premise (edit/regenerate), beat list editor (add/remove/reorder/regenerate), open threads/characters in scene quick links, memory summary status.
   - Center: custom BlockNote-compatible block editor (`apps/web/src/components/Editor.tsx`) for active revision or empty state with "Generate chapter draft" / "Write manually"; streaming draft overlay/panel with stop/keep/discard/use-as-draft; pending edit proposal cards with diff view; insert-image + selection toolbar.
   - Right: AI side panel tabs: **Chat** (selection-scoped instructions, proposal history), **Context** (last run manifest, pins/exclusions), **Review** (pending change sets for this chapter, mention suggestions, stale memory refresh).
   - Revision history dropdown: list links (time/kind/source), preview read-only, restore (creates new revision).
   - Initial chapter creation flow when no planned chapter exists: idea cards (streaming) → choose/edit/custom → beats stage (streaming) → draft.
5. **Review Inbox (book-level, global badge):** grouped queues: canon change sets pending (per chapter/world, expandable field diffs old → new, accept/reject per change or whole set; conflicts flagged), mention suggestions mid-confidence (confirm/pick different entity/ignore), stale memory chapters (refresh action), pending/stale edit proposals where relevant. Accepted/rejected history filter.
6. **Images (book-level gallery):** cover section (art/composition history), scene inserts grouped by chapter with anchors/status, entity references (future), pending/failed jobs with retry/cancel; image detail view with prompt/params/provider/cost, actions (set active, view file, delete/soft-delete, regenerate).
7. **Settings:** providers and secrets (Ollama URL/status/models, OpenRouter key status/test/catalog refresh, ComfyUI URL/status/checkpoint/workflow mapping), model profiles per task + fallback, embeddings default + per-book pin, image defaults + auto-cover toggle + price hints, retrieval threshold sliders & pins management, library folder, backups/restore, prompt/context debug options (view raw manifest, run history), about/version/logs path.
8. **Export modal** from Book tab.

Streaming UX rules: every run has a visible phase/progress state within 200ms of start (optimistic "Queued…"), streaming cards appear incrementally with typing/pulse indicators, Stop button always available during streaming, errors appear inline with Retry/Settings actions, completed results persist across navigation, and refresh mid-run reattaches to SSE from last `seq`. Structured candidate cards have skeleton placeholders while running (count unknown → shimmer cards), streaming items append as they complete. Disable duplicate submit buttons while a run is active.

## 7. Error handling and failure modes

- **Normalized error shape** for API and provider errors: `{ code, message, details?, retryable?, provider?, status? }`. Codes include `not_configured`, `provider_unreachable`, `auth_failed`, `payment_required`, `rate_limited`, `model_not_found`, `context_overflow`, `invalid_output`, `cancelled`, `interrupted`, `conflict_stale`, `locked_field`, `not_found`, `validation_failed`, `internal`.
- Services throw typed `AppError`; API maps to HTTP status + JSON; job runs store error JSON and emit terminal `run.failed`. UI maps codes to actionable copy (e.g., `provider_unreachable` for Ollama: "Ollama isn't reachable at http://127.0.0.1:11434 — start Ollama or change the URL in Settings").
- **Partial failure in multi-step runs** (e.g., memory pass summary succeeds, extraction fails): each step is its own run/job or has persisted step state; UI allows retrying only the failed step; succeeded artifacts remain valid. Never discard completed summary because extraction failed.
- **Crash/restart:** running jobs → interrupted; streaming runs → interrupted with partial output available for prose runs; pending proposals persist; migration/backup safe startup.
- **DB busy:** WAL + busy timeout + short transactions; write critical sections serialized via a single async mutex if needed. Never hold transactions across provider/network calls.

## 8. Testing and quality architecture (summary)

- Unit tests in `packages/core` for budget selection/priority/truncation, as-of entity resolution helpers (pure comparator), chunker, diffing, JSON streaming parser, EPUB validity structure, doc transforms.
- DB integration tests on temp SQLite (real migrations) for: canon as-of cutoffs, accepting change sets and diffs/conflicts/locked fields, staging→commit, revision chains, stale edit proposals, branch fork isolation/position trimming, FTS sync, job claiming/cancellation.
- Provider contract tests against local fake HTTP/WS servers implementing Ollama/OpenRouter/ComfyUI endpoints: streaming SSE parsing, error mapping, structured validation/repair, fallback, image download/cancel, DPAPI mocked for tests.
- E2E Playwright with mock adapters through the actual exe/dev server: world seed→mould→commit, premise→idea→beats→draft stream→accept/edit, chat edit diff accept, memory pass→review accept/reject, branch fork switch, cover job→overlay re-render, EPUB download. Real-provider smoke tests are manual/optional only.
