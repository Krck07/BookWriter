# Data model (SQLite)

Authoritative logical schema for `library.db`. Physical SQL migrations must match this document. (Implementation deviation: the v1 schema is SQL-first in `apps/server/src/db/migrations/0000_init.sql` using `bun:sqlite` directly; no Drizzle schema file is maintained. If implementation requires a deviation, update this file first.)

## 1. Conventions

- **Engine:** SQLite 3 (via `bun:sqlite`), WAL mode, `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`, `synchronous = NORMAL`. FTS5 enabled. One writer at a time from the server process; short transactions only (never hold a transaction across a network/provider call).
- **IDs:** UUIDv7 strings generated in the app (`id TEXT`). Primary-key compositions are noted per table (branch-scoped canon identity tables use `(branch_id, id)` so forks can reuse the same logical IDs within another branch).
- **Timestamps:** `INTEGER` Unix epoch milliseconds UTC (`created_at`, `updated_at`, `decided_at`, `started_at`, `finished_at`, `completed_at`, etc.).
- **Booleans:** `INTEGER NOT NULL DEFAULT 0` with `CHECK (col IN (0,1))` where useful.
- **JSON:** `TEXT` columns named `*_json`, always validated by a Zod schema from `packages/shared` at write boundaries. Defaults are `'{}'` or `'[]'`.
- **Enums:** enforced with `CHECK (col IN (...))` matching shared Zod enums.
- **Migrations:** append-only hand-authored SQL in `apps/server/src/db/migrations` (`0000_init.sql` is the v1 schema, imported as text and inlined into the compiled server), applied by a startup runner that records `schema_migrations` and creates a pre-migration backup when upgrading an existing DB. Never edit a shipped migration; add the next numbered file and register it in `MIGRATIONS` in `apps/server/src/db/index.ts`.
- **Helper columns:** branch-scoped tables have `branch_id` referencing `branches(id)`; book-level tables have `book_id`. Every query for story/canon data includes `branch_id` (and cutoffs where applicable). Services verify `branch.book_id === requestedBookId`.
- **No secrets in DB.** Provider keys live only in the DPAPI-encrypted secret store. Provider base URLs live in the app config file.

## 2. Story tree, canon timing, and branches (read this before the tables)

- A book has one or more branches. Creation makes the **main branch**.
- **Chapter order index** starts at 1 per branch and is contiguous: `1..N`. Canon **effective positions** reuse these integers:
  - `0` = base world (world seed commit / manual base entries)
  - `n` = a change that takes effect at chapter with `order_index = n` (accepted chapter memory changes)
  - `head + 1` (where `head = MAX(order_index)` on the branch) = manual World-tab edits / accepted world-canon AI patches made at the current head ("now"). They are visible in the current World view and to future chapters, not retroactively to earlier chapter cutoffs. When a branch has **no chapters yet** (`head = 0`), "now" edits use `effective_pos = 0` so that chapter 1 (cutoff 0) sees pre-writing canon edits.
- **Effective version at cutoff `k`:** consider rows with `effective_pos <= k`; pick the row with the largest `(effective_pos, version_no)` (for versioned records). For an entity, if the selected version's `status != 'canon'`, the entity does not exist at that cutoff.
- **Context cutoff for chapter `n`:** `n − 1`. Used for chapter premise ideas of chapter `n` (parent order `n−1`, or 0 for chapter 1), beats, draft, summary/extraction, entity linking, and chapter chat edits. The chapter's own prose/plan is included separately as task input.
- **Current World view** = no cutoff (latest version where `status='canon'`). Proposed staging rows are never returned by canon queries.
- **Staging:** the world draft uses the same entities/versions/relations/threads/profile tables with `proposed` status at `effective_pos = 0`. They are not indexed for retrieval/FTS and never enter story context. Commit creates/promotes canon versions at position 0.
- **Fork from chapter `k` on branch A to new branch B:** copy canon rows/versions effective as of `k` (details per table), active outlines, chapters `1..k`/revision links/plan, completed scene-insert image rows for copied chapters (new image IDs sharing the same library file, anchors kept because block IDs in the shared content revision are unchanged), branch-scoped embeddings for copied owners, and accepted change sets for copied chapters for audit. Share immutable content revisions, revision memories/chunks, and revision-chunk embeddings. Do not copy candidate ideas/outlines/beat candidates, pending/rejected proposals, chat threads, or jobs. No merge path exists.

## 3. Tables

Grouped by concern. `PK` = primary key; `FK` = foreign key; `UQ` = unique index; `IDX` = index. Column lists are complete for v1.

### 3.1 App settings and model profiles

**`app_settings`**
- `key TEXT PK`
- `value_json TEXT NOT NULL`
- `updated_at INTEGER NOT NULL`

Known keys (JSON values): `auto_cover_enabled` (bool, default true), `auto_memory_after_draft_accept` (bool, default true), `image_defaults` (`{cover:{provider,model?,workflow?,fallback?}, scene:{...}, aspect_scene:'3:2', resolution?}`), `retrieval_thresholds` (`{high, low}` defaults in providers doc), `retrieval_top_k`, `context_budget_overrides`, `ui_preferences`, `embedding_reembed_pending` etc. Per-book overrides live in `books.retrieval_settings_json`.

**`model_profiles`** — per-task text generation profile (task IDs in providers doc §5.1)
- `task TEXT PK` (CHECK in allowed task list; text tasks only)
- `provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock'))`
- `model TEXT NOT NULL`
- `fallback_provider TEXT NULL CHECK (… same …)`
- `fallback_model TEXT NULL`
- `params_json TEXT NOT NULL DEFAULT '{}'` (temperature, max_output_tokens, top_p, stop, etc.; task-aware defaults when fields absent)
- `context_window_override INTEGER NULL` (optional manual override when discovery metadata unavailable)
- `updated_at INTEGER NOT NULL`

A missing row = task not configured; UI blocks run and directs to Settings. `mock` only used in dev/test builds.

**`book_embedding_settings`** — model pinned per book (also provides "current model" for re-embed prompts)
- `book_id TEXT PK FK books(id) ON DELETE CASCADE`
- `provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock'))`
- `model TEXT NOT NULL`
- `dim INTEGER NOT NULL DEFAULT 0 CHECK (dim >= 0)` (`0` = dimension not pinned yet; auto-detected and pinned from the first successful embed; switching provider/model without an explicit dim resets to `0`)
- `updated_at INTEGER NOT NULL`
- Migration `0001_embedding_dim_auto` relaxed the original `dim > 0` check to allow `0`.

**`context_pins`** — user control over context assembly (applies to active branch unless noted)
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `target_kind TEXT NOT NULL CHECK (target_kind IN ('entity','thread','timeline_event','note'))`
- `target_id TEXT NULL` (entity/thread/event ID; NULL for `note`)
- `mode TEXT NOT NULL CHECK (mode IN ('always_include','never_include'))`
- `note TEXT NULL`
- `created_at INTEGER NOT NULL`
- `IDX (branch_id, target_kind, mode)`; `UQ (branch_id, target_kind, target_id, mode)` where target_id non-null (expression/partial index).

### 3.2 Books and branches

**`books`**
- `id TEXT PK`
- `title TEXT NOT NULL DEFAULT 'Untitled Book'`
- `author_name TEXT NULL` (cover/export metadata)
- `premise TEXT NULL` (selected/edited final premise; source candidates in `ideas`)
- `premise_idea_id TEXT NULL` (selected `ideas.id`, no FK constraint needed to avoid cycle)
- `planning_mode TEXT NOT NULL DEFAULT 'discovery' CHECK (planning_mode IN ('discovery','outlined'))`
- `style_guide_json TEXT NOT NULL DEFAULT '{}'` (shape §4.1)
- `art_style_text TEXT NOT NULL DEFAULT ''` (image style prompt fragment)
- `target_word_count INTEGER NULL CHECK (target_word_count IS NULL OR target_word_count > 0)`
- `target_chapter_count INTEGER NULL CHECK (… > 0)`
- `language TEXT NOT NULL DEFAULT 'en' CHECK (language = 'en')`
- `retrieval_settings_json TEXT NULL` (optional per-book threshold/top-k overrides)
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`, `archived_at INTEGER NULL`

**`branches`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `name TEXT NOT NULL`
- `is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0,1))`
- `parent_branch_id TEXT NULL FK branches(id)`
- `forked_from_chapter_id TEXT NULL` (source chapter ID in parent, audit)
- `forked_from_order_index INTEGER NULL CHECK (… >= 0)`
- `note TEXT NULL`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `UQ (book_id, name)` (case-insensitive collation recommended)
- `UQ partial (book_id) WHERE is_main = 1` (one main branch per book)
- `IDX (book_id)`

**`world_profiles`** — one per branch (staging + canon share the row)
- `branch_id TEXT PK FK branches(id) ON DELETE CASCADE`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `summary TEXT NOT NULL DEFAULT ''`
- `genre TEXT NULL`, `tone TEXT NULL`
- `seed_text TEXT NULL` (user rough overview), `seed_guidance_json TEXT NULL` (counts/tone constraints)
- `canon_status TEXT NOT NULL DEFAULT 'proposed' CHECK (canon_status IN ('proposed','canon'))`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `IDX (book_id)`

World-profile AI updates produce `changes` with before/after JSON (`{summary,genre,tone}`) and are applied transactionally; `seed_text`/`seed_guidance_json` are not modified by AI.

**`world_profile_versions`** — immutable canon profile history for as-of resolution (implementation addition so branch forks and chapter cutoffs see the profile as it stood, like other canon records)
- `id TEXT PK`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `version_no INTEGER NOT NULL CHECK (version_no >= 1)`
- `effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0)`
- `summary TEXT NOT NULL DEFAULT ''`, `genre TEXT NULL`, `tone TEXT NULL`
- `source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','fork_baseline'))`
- `change_id TEXT NULL FK changes(id) ON DELETE SET NULL`, `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`
- `UQ (branch_id, version_no)`; `IDX (branch_id, effective_pos DESC, version_no DESC)`
- `world_profiles` remains the single current/staging row per branch; commit and accepted profile updates append a `world_profile_versions` row at the corresponding effective position (`0` at commit / head=0 now edits, `target_pos` or current head+1 for later edits), and fork copies rows with `effective_pos <= k`.

### 3.3 Canon: versioned records

**`entities`** — identity/type, branch-scoped
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `id TEXT NOT NULL`
- `type TEXT NOT NULL CHECK (type IN ('character','location','faction','item','rule','lore','other'))`
- `merged_into_entity_id TEXT NULL` (same branch; set when user merges; audit)
- `created_at INTEGER NOT NULL`
- `PK (branch_id, id)`
- `FK (branch_id, merged_into_entity_id) REFERENCES entities(branch_id, id)` (nullable)
- `IDX (branch_id, type)`

Entity `type` is editable by the user (not versioned); AI never changes type. All descriptive content lives in versions.

**`entity_versions`** — immutable versions
- `branch_id TEXT NOT NULL`
- `id TEXT NOT NULL`
- `entity_id TEXT NOT NULL`
- `version_no INTEGER NOT NULL CHECK (version_no >= 1)` (per `(branch_id, entity_id)`)
- `effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0)`
- `name TEXT NOT NULL`
- `aliases_json TEXT NOT NULL DEFAULT '[]'` (string array)
- `summary TEXT NOT NULL DEFAULT ''`
- `details_json TEXT NOT NULL DEFAULT '{}'` (shape §4.2; per-type conventional keys, extra keys allowed)
- `status TEXT NOT NULL CHECK (status IN ('proposed','canon','archived','deleted'))`
- `locked_fields_json TEXT NOT NULL DEFAULT '[]'` (dot-paths within this record, e.g. `["name","details.appearance"]`)
- `source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','merge','restore','import','fork_baseline'))`
- `change_id TEXT NULL` (FK `changes(id)`; set for accepted AI changes)
- `origin_run_id TEXT NULL` (generation run that produced the accepted proposal, if any)
- `created_at INTEGER NOT NULL`
- `PK (branch_id, id)`
- `FK (branch_id, entity_id) REFERENCES entities(branch_id, id) ON DELETE CASCADE`
- `UQ (branch_id, entity_id, version_no)`
- `IDX (branch_id, entity_id, effective_pos DESC, version_no DESC)` — effective-version lookup
- **Immutability:** rows are never updated except during the staging flow, where edits always append a new `proposed` version (no in-place field edits). Commit appends `canon` versions at position 0; accepted changes append versions at their target position. Fork copies rows.

**Effective entity version at cutoff `k`** (single/bulk resolution):
```sql
-- single, including deleted/archived resolution:
SELECT * FROM entity_versions
WHERE branch_id = :branch AND entity_id = :entity AND effective_pos <= :k
ORDER BY effective_pos DESC, version_no DESC LIMIT 1;
-- present in canon iff status = 'canon'.
```
Bulk: `ROW_NUMBER() OVER (PARTITION BY entity_id ORDER BY effective_pos DESC, version_no DESC)` filtered by `effective_pos <= k`, keep `rn = 1 AND status='canon'`, join `entities` for type.

**`relations`** — link records with temporal insertion/removal
- `branch_id TEXT NOT NULL`
- `id TEXT NOT NULL`
- `from_entity_id TEXT NOT NULL`, `to_entity_id TEXT NOT NULL`
- `kind TEXT NOT NULL` (suggested values `ally`, `rival`, `family`, `member_of`, `located_in`, `owns`, `knows`, `other`; custom strings allowed ≤64 chars)
- `description TEXT NOT NULL DEFAULT ''`
- `canon_status TEXT NOT NULL CHECK (canon_status IN ('proposed','canon'))`
- `effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0)`
- `removed_pos INTEGER NULL CHECK (removed_pos IS NULL OR removed_pos >= effective_pos)`
- `source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','fork_baseline'))`
- `change_id TEXT NULL`, `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `PK (branch_id, id)`
- `FK (branch_id, from_entity_id) REFERENCES entities(branch_id, id)`, same for `to_entity_id`
- `IDX (branch_id, canon_status, effective_pos, removed_pos)`; `IDX (branch_id, from_entity_id)`; `IDX (branch_id, to_entity_id)`
- **As-of cutoff `k`:** `canon_status='canon' AND effective_pos <= k AND (removed_pos IS NULL OR removed_pos > k)`. Updating a relation = insert replacement row at target position and set old row `removed_pos = target_pos` (and `updated_at`). Removing = set `removed_pos = target_pos`. Staging proposed rows use `effective_pos=0`, ignored by canon queries, promoted at commit.
- **Fork at `k`:** copy rows with `canon_status='canon'` and `effective_pos <= k`; drop rows with `removed_pos <= k` unless needed for audit (not needed; as-of forks only). For copied rows with `removed_pos > k`, set `removed_pos=NULL`.

**`threads`** + **`thread_versions`** — plot threads/hooks with temporal state
`threads` (identity):
- `branch_id TEXT NOT NULL`, `id TEXT NOT NULL`
- `canon_status TEXT NOT NULL CHECK (canon_status IN ('proposed','canon'))`
- `introduced_pos INTEGER NOT NULL CHECK (introduced_pos >= 0)`
- `created_at INTEGER NOT NULL`
- `PK (branch_id, id)`
- `IDX (branch_id, canon_status, introduced_pos)`

`thread_versions` (immutable):
- `branch_id TEXT NOT NULL`, `id TEXT NOT NULL`, `thread_id TEXT NOT NULL`
- `version_no INTEGER NOT NULL`
- `effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0)`
- `title TEXT NOT NULL`, `description TEXT NOT NULL DEFAULT ''`
- `state TEXT NOT NULL CHECK (state IN ('open','resolved','abandoned'))`
- `source_kind TEXT NOT NULL` (same enum family as above: `ai_world_seed`, `manual_staging_edit`, `world_commit`, `manual_world_edit`, `ai_chapter_change`, `ai_world_assist`, `fork_baseline`)
- `change_id TEXT NULL`, `origin_run_id TEXT NULL`, `created_at INTEGER NOT NULL`
- `PK (branch_id, id)`, `FK (branch_id, thread_id) REFERENCES threads(branch_id, id) ON DELETE CASCADE`
- `UQ (branch_id, thread_id, version_no)`
- `IDX (branch_id, thread_id, effective_pos DESC, version_no DESC)`
- **Open at cutoff `k`:** thread `canon_status='canon' AND introduced_pos <= k`, latest version by `(effective_pos DESC, version_no DESC)` with `effective_pos <= k` has `state='open'`. Resolving/abandoning appends a version at target pos with new state; description edits append a version at target pos. Staging versions exist at pos 0 (`threads.canon_status='proposed'`), promoted at commit. Fork copies `introduced_pos <= k` threads and all versions with `effective_pos <= k`.

**`timeline_events`** — things that happened in story order (append-only with soft delete)
- `branch_id TEXT NOT NULL`, `id TEXT NOT NULL`
- `chapter_id TEXT NULL` (source chapter on this branch; NULL for manually added events)
- `position INTEGER NOT NULL CHECK (position >= 0)` (chapter order index; base 0 allowed)
- `title TEXT NOT NULL`, `summary TEXT NOT NULL DEFAULT ''`
- `participants_json TEXT NOT NULL DEFAULT '[]'` (entity IDs)
- `details_json TEXT NOT NULL DEFAULT '{}'`
- `deleted_pos INTEGER NULL CHECK (deleted_pos IS NULL OR deleted_pos >= position)`
- `source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_chapter_change','ai_world_assist','manual','fork_baseline','world_commit'))`
- `change_id TEXT NULL`, `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- Migration `0002_timeline_source_kind` added `ai_world_assist` to the check so AI world-assist proposals keep true provenance.
- `PK (branch_id, id)`
- `IDX (branch_id, position)`; `IDX (branch_id, chapter_id)`
- **As-of cutoff `k`:** `position <= k AND (deleted_pos IS NULL OR deleted_pos > k)`. Updates are modeled as soft-delete old + add replacement at the same position. Fork copies events with `position <= k` (including those soft-deleted ≤ k for historical as-of) and excludes events at positions > k.

### 3.4 Proposals and canon change sets

**`change_sets`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `chapter_id TEXT NULL FK chapters(id) ON DELETE CASCADE` (required for `chapter_canon`)
- `scope TEXT NOT NULL CHECK (scope IN ('world_draft','world_canon','chapter_canon'))`
- `target_pos INTEGER NOT NULL CHECK (target_pos >= 0)` (chapter order index; for `world_canon`: `head+1` captured when the change set is created, and at acceptance the effective position is `max(target_pos, current_head + 1)` so proposals made before a new chapter still apply "now"; `0` for `world_draft`)
- `base_revision_id TEXT NULL` (chapter revision the extraction read; required for chapter_canon)
- `thread_id TEXT NULL` (chat thread that produced it, if any)
- `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','partially_accepted','accepted','rejected','superseded','conflict'))`
- `summary TEXT NOT NULL DEFAULT ''`
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`, `decided_at INTEGER NULL`
- `IDX (branch_id, status, created_at)`; `IDX (chapter_id)`; `IDX (origin_run_id)`

Status transitions: per-change decisions update to `partially_accepted` while mixed, `accepted` when all accepted, `rejected` when all rejected. Superseded when the base revision/chapter is re-extracted or deleted, or an upstream change makes proposals obsolete. Any `conflict` child marks set review-required.

**`changes`**
- `id TEXT PK`
- `change_set_id TEXT NOT NULL FK change_sets(id) ON DELETE CASCADE`
- `seq INTEGER NOT NULL` (order inside set)
- `op TEXT NOT NULL CHECK (op IN ('add','update','delete'))`
- `target_kind TEXT NOT NULL CHECK (target_kind IN ('entity','relation','thread','timeline_event','world_profile'))`
- `target_id TEXT NULL` (entity/relation/thread/event ID; for new `add` rows the server preallocates the ID; for `world_profile` use `branch_id`)
- `before_json TEXT NULL` (full record data before; NULL for add)
- `after_json TEXT NULL` (full record data after; NULL for delete)
- `base_version_id TEXT NULL` (version/row the proposal was computed from, used for conflict detection)
- `base_hash TEXT NULL` (sha256 of canonicalized `before_json` or absence marker)
- `confidence REAL NULL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1))`
- `rationale TEXT NULL`, `excerpt TEXT NULL` (source passage supporting the change)
- `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','conflict','superseded'))`
- `decided_at INTEGER NULL`
- `resulting_version_id TEXT NULL` (for entity/thread versions), `resulting_record_id TEXT NULL` (relation/event/profile)
- `created_at INTEGER NOT NULL`
- `UQ (change_set_id, seq)`
- `IDX (change_set_id, status)`

**Record JSON shapes for before/after and application:**
- `entity`: full version payload `{name, aliases, summary, details, status?, lockedFields?}`. `add` after = version payload (server sets `status='canon'`/`effective_pos=target_pos`); `update` before/after include current canon version payload; `delete` before = current payload, after = NULL. Applying `update` merges/replaces with full after payload, copying `locked_fields_json` from current unless after supplies same values; server rejects if any locked dot-path differs between before and after (for AI scope). New version keeps `entity_id`/type from `entities`.
- `relation`: full row payload `{fromEntityId,toEntityId,kind,description}`; update = replace (new row, old removed at target_pos); delete = soft-remove; add = new canon row.
- `thread`: payload `{title, description, state}`; add creates thread identity + version at target_pos; update appends version with state/title/description; delete = append version with `state='abandoned'` (keeps history).
- `timeline_event`: payload `{title, summary, participants, details}`; add inserts event at target_pos; update = soft-delete old + insert replacement at target_pos; delete = set `deleted_pos = target_pos`.
- `world_profile`: payload subset `{summary,genre,tone}`; update only; applying updates profile row (audit via change row).

**Acceptance rules:**
- Decisions are transactional and idempotent (`pending → accepted/rejected/conflict`). Rejecting is always allowed; accepting validates schema, target existence as-of the cutoff, locked-field diff rule for AI changes, and conflict: recompute the baseline current record, compare its canonical hash to `base_hash`/`before_json`, and on mismatch set status `conflict` without applying. Baselines by scope: `chapter_canon` → canon as-of `target_pos − 1`; `world_draft` → latest proposed version/row of the target; `world_canon` → current canon (latest effective record) at acceptance time (so any edit since proposal creation, including a new chapter changing head, is caught by the baseline comparison; changes applied at `max(target_pos, current_head + 1)`). After accepting a `world_canon` change, later accepted world changes compare against the updated record, so two proposals based on the same old record conflict on the second accept unless regenerated.
- Whole-set accept applies changes in dependency order (entities added before relations/threads/events referencing them; then updates/deletes) with the same per-change validation, all-or-nothing per set except conflicts reject the whole set application and leave pending items for review. Per-change accept validates dependencies (e.g., cannot accept relation-add until its new endpoint entities are canon).
- Applying a change stores `resulting_*` and links `change_id` on created versions/rows; applied records use `effective_pos = change_set.target_pos`, except `world_canon` where the effective position is `max(change_set.target_pos, current_head + 1)` at acceptance time (and the conflict baseline is the current canon record at acceptance).

### 3.5 Book planning artifacts

**`outlines`** — branch-scoped ending and arc candidates (outlined mode)
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `kind TEXT NOT NULL CHECK (kind IN ('ending','arc'))`
- `content_json TEXT NULL` (for `ending`: NULL; for `arc`: `{ending:string, milestones:[{id,title,summary}], notes?:string}`)
- `content_md TEXT NOT NULL DEFAULT ''` (ending text, or rendered arc for prompts/UI)
- `status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','active','superseded','rejected'))`
- `origin TEXT NOT NULL CHECK (origin IN ('ai','user'))`
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `IDX (branch_id, kind, status)`
- `UQ partial (branch_id, kind) WHERE status='active'` (one active per kind per branch)

**`ideas`** — book premise and chapter premise candidates
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `kind TEXT NOT NULL CHECK (kind IN ('book_premise','chapter_premise'))`
- `parent_chapter_id TEXT NULL` (for `chapter_premise`: chapter after which the new chapter would be appended; NULL for chapter 1 or book premises)
- `text TEXT NOT NULL`
- `status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','selected','rejected','superseded'))`
- `origin TEXT NOT NULL CHECK (origin IN ('ai','user'))`
- `origin_run_id TEXT NULL`
- `sort_order INTEGER NOT NULL DEFAULT 0`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `IDX (branch_id, kind, parent_chapter_id, sort_order)`
- Only one `selected` per `(branch, kind, parent_chapter_id)` conceptually; selecting a new one marks the old selected row `superseded` in the same transaction. Selected chapter idea sets `premise_idea_id` on the created chapter. Book premise selection sets `books.premise`/`premise_idea_id`. Editing a candidate before selection updates its text; user custom ideas are inserted with `origin='user'` and directly selected.

**`chapters`**
- `id TEXT PK`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `order_index INTEGER NOT NULL CHECK (order_index >= 1)`
- `title TEXT NOT NULL DEFAULT ''`
- `premise TEXT NOT NULL DEFAULT ''`
- `premise_idea_id TEXT NULL`
- `beats_json TEXT NOT NULL DEFAULT '[]'` (array of `{id, text}`, 0–12 items; selected/edited)
- `status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','drafted','final'))`
- `active_revision_id TEXT NULL FK content_revisions(id)`
- `fork_source_chapter_id TEXT NULL` (audit when copied into a branch)
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`, `finalized_at INTEGER NULL`
- `UQ (branch_id, order_index)`
- `IDX (branch_id, order_index)`
- `planned` = no active revision; transitioning to `drafted` happens automatically when an active revision exists. `final` is a user-set organization flag that does not block edits; it stays set when the chapter is edited until the user toggles it off.
- In v1, chapters are appended only at branch head (order_index = head + 1); user-custom premise inserts chapter row directly. Fork copies rows 1..k (new IDs) preserving order/plan/status/revision pointer.

**`beat_candidates`**
- `id TEXT PK`
- `chapter_id TEXT NOT NULL FK chapters(id) ON DELETE CASCADE`
- `beats_json TEXT NOT NULL` (array `{id,text}`)
- `status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','selected','superseded','discarded'))`
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`
- `IDX (chapter_id, created_at)`
- Selecting writes `chapters.beats_json`, marks one `selected` and others `candidate`/`superseded` as appropriate. Manual beat edits update `chapters.beats_json` directly (no need to create candidate rows).

### 3.6 Revisions, proposals, chat

**`content_revisions`** — immutable shared documents
- `id TEXT PK`
- `parent_revision_id TEXT NULL FK content_revisions(id)`
- `doc_json TEXT NOT NULL` (BlockNote block array; every block has a stable `id`; validated by shared schema)
- `markdown TEXT NOT NULL` (canonical derived Markdown)
- `plain_text TEXT NOT NULL` (for word count/prompts/chunking)
- `word_count INTEGER NOT NULL CHECK (word_count >= 0)`
- `content_hash TEXT NOT NULL` (sha256 hex of the canonical `markdown` text, so equivalent content hashes to the same value; changes when text changes even if block IDs are rewritten)
- `created_by TEXT NOT NULL CHECK (created_by IN ('user','ai','ai_edit','restore','import'))`
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`
- `IDX (content_hash)`, `IDX (parent_revision_id)`
- Derive `markdown`/`plain_text`/`word_count`/`content_hash` server-side from `doc_json`; never accept client-supplied derived values.

**`chapter_revisions`** — links a chapter to its revision lineage
- `id TEXT PK`
- `chapter_id TEXT NOT NULL FK chapters(id) ON DELETE CASCADE`
- `revision_id TEXT NOT NULL FK content_revisions(id)`
- `seq INTEGER NOT NULL CHECK (seq >= 1)`
- `kind TEXT NOT NULL CHECK (kind IN ('manual','ai_draft_accepted','ai_edit_accepted','restore','import'))`
- `label TEXT NULL`
- `created_at INTEGER NOT NULL`
- `UQ (chapter_id, seq)`; `UQ (chapter_id, revision_id)`; `IDX (revision_id)`
- New revisions always have `parent_revision_id` = previous active revision (or the base revision for accepted proposals). Manual autosaves create new rows (coalesce rapid keystrokes server-side/client-side into per-idle-period revisions; each row still immutable).

**`edit_proposals`** — pending (or decided) chapter text changes from AI / restore proposals
- `id TEXT PK`
- `chapter_id TEXT NOT NULL FK chapters(id) ON DELETE CASCADE`
- `thread_id TEXT NULL FK chat_threads(id)`
- `base_revision_id TEXT NULL` (active revision at creation; NULL when chapter was empty)
- `kind TEXT NOT NULL CHECK (kind IN ('full_draft','replace_selection','insert_blocks','rewrite_chapter'))`
- `instruction TEXT NULL` (user instruction for chat edits)
- `target_json TEXT NULL` (selection/insertion target; shape §4.5)
- `proposal_json TEXT NOT NULL` (full resulting BlockNote doc for `full_draft`/`rewrite_chapter`; array of replacement/inserted blocks for `replace_selection`/`insert_blocks`; see §4.5)
- `diff_summary TEXT NULL` (human-readable, e.g. "Replaces 2 blocks (≈180 words)")
- `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','superseded','failed'))`
- `origin_run_id TEXT NULL`
- `accepted_revision_id TEXT NULL FK content_revisions(id)`
- `created_at INTEGER NOT NULL`, `decided_at INTEGER NULL`
- `IDX (chapter_id, status, created_at)`, `IDX (thread_id)`
- **Accept:** transaction: verify status pending, `chapter.active_revision_id` matches `base_revision_id` (NULL-aware), compute resulting doc deterministically from base doc + kind/target/proposal, validate resulting doc, derive fields, insert `content_revisions` (`parent_revision_id = base_revision_id`, `created_by='ai'|'ai_edit'`), insert `chapter_revisions(kind='ai_draft_accepted'|'ai_edit_accepted')`, update `chapters.active_revision_id`, status→`drafted` if `planned`, set proposal accepted + `accepted_revision_id`, supersede all other pending proposals for that chapter. Mismatch → status not changed by accept; return `conflict_stale` error with reload UI (proposal stays pending but marked stale in UI or set superseded after user regenerates; implementation may store conflict separately; final choice: reject accept with `conflict_stale` and let user discard/regenerate; no partial apply).
- **Structured proposal generation:** streaming runs do not create proposal rows until completed; on completion handler inserts pending row in same transaction as run completion. Failed/cancelled runs create no proposal (partial prose kept as `generation_runs.partial_output` or optionally as a failed/draft proposal only on explicit "Keep partial" → insert full_draft proposal from partial text).

**`chat_threads`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `chapter_id TEXT NULL FK chapters(id) ON DELETE CASCADE` (NULL for world assist)
- `scope TEXT NOT NULL CHECK (scope IN ('chapter_edit','world_assist'))`
- `title TEXT NULL`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `IDX (chapter_id, created_at)`, `IDX (branch_id, scope)`

**`chat_messages`**
- `id TEXT PK`
- `thread_id TEXT NOT NULL FK chat_threads(id) ON DELETE CASCADE`
- `seq INTEGER NOT NULL`
- `role TEXT NOT NULL CHECK (role IN ('user','assistant','system'))`
- `content TEXT NOT NULL`
- `run_id TEXT NULL`, `edit_proposal_id TEXT NULL`, `change_set_id TEXT NULL`
- `created_at INTEGER NOT NULL`
- `UQ (thread_id, seq)`

### 3.7 Memory, chunks, embeddings, mentions, recaps

**`revision_memories`** — derived per revision (immutable cache; rebuildable)
- `revision_id TEXT PK FK content_revisions(id) ON DELETE CASCADE`
- `summary TEXT NOT NULL` (chapter summary ~100–250 words)
- `scenes_json TEXT NOT NULL DEFAULT '[]'` (array `{index, summary, blockIds}`)
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`

**`revision_chunks`** — derived, shared across branches
- `id TEXT PK`
- `revision_id TEXT NOT NULL FK content_revisions(id) ON DELETE CASCADE`
- `seq INTEGER NOT NULL CHECK (seq >= 0)`
- `text TEXT NOT NULL`
- `block_ids_json TEXT NOT NULL` (array of block IDs covered)
- `token_estimate INTEGER NOT NULL CHECK (token_estimate >= 0)`
- `content_hash TEXT NOT NULL`
- `created_at INTEGER NOT NULL`
- `UQ (revision_id, seq)`; `IDX (revision_id)`
- Built deterministically by `packages/core` chunker (see providers doc / architecture). Deleting/rebuilding chunks is safe; the service must also delete/recreate the polymorphic `embeddings` rows for removed/added chunk IDs (owner_kind `revision_chunk`).

**`embeddings`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NULL` (branch-scoped owners: entity_version, relation, thread_version, timeline_event, world_profile; NULL for shared revision_chunk/revision_memory embeddings, which are book-scoped)
- `owner_kind TEXT NOT NULL CHECK (owner_kind IN ('entity_version','relation','thread_version','timeline_event','revision_chunk','revision_memory','world_profile'))`
- `owner_id TEXT NOT NULL`
- `model TEXT NOT NULL`
- `dim INTEGER NOT NULL CHECK (dim > 0)`
- `content_hash TEXT NOT NULL` (provider-scoped hash of the embedded text: `sha256(provider + '\n' + model + '\n' + text)`, so vectors are never reused across different providers that share a model name)
- `vector BLOB NOT NULL` (Float32 little-endian, length `dim * 4`)
- `created_at INTEGER NOT NULL`
- `UQ (owner_kind, owner_id, model, COALESCE(branch_id, ''))` expression unique index
- `IDX (book_id, owner_kind, model)`; `IDX (model, content_hash, dim)` for vector reuse cache
- Retrieval re-embeds/reuses rows when missing. Fork copies rows for copied branch-scoped owners (`branch_id = new_branch`) to avoid recomputation; chunk embeddings remain shared.

**`mention_links`** — entity mentions in chapter text
- `id TEXT PK`
- `book_id TEXT NOT NULL`, `branch_id TEXT NOT NULL`, `chapter_id TEXT NOT NULL`, `revision_id TEXT NOT NULL`
- `block_id TEXT NOT NULL`
- `start_offset INTEGER NOT NULL CHECK (start_offset >= 0)`, `end_offset INTEGER NOT NULL CHECK (end_offset > start_offset)` (offsets into block plain text at extraction time)
- `mention_text TEXT NOT NULL`
- `entity_id TEXT NULL` (suggested/resolved entity; NULL only for unresolved new-entity suggestion, rare)
- `confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1)`
- `method TEXT NOT NULL CHECK (method IN ('alias_rule','embedding_similarity','llm_extraction','user'))`
- `status TEXT NOT NULL CHECK (status IN ('auto','pending','confirmed','rejected'))`
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`, `decided_at INTEGER NULL`
- `IDX (chapter_id, revision_id, status)`, `IDX (branch_id, entity_id)`
- Only links for the chapter's active revision are treated as current; old-revision links remain for history. User can confirm/reject/change entity or add manual links (creates `method='user', status='confirmed'`). Fork copies links for copied chapters/revisions where the entity exists in the new branch scope (same entity IDs).

**`recaps`** — derived cached arc summaries
- `id TEXT PK`
- `branch_id TEXT NOT NULL FK branches(id) ON DELETE CASCADE`
- `upto_order_index INTEGER NOT NULL CHECK (upto_order_index >= 1)`
- `kind TEXT NOT NULL DEFAULT 'arc' CHECK (kind = 'arc')`
- `content TEXT NOT NULL`
- `content_hash TEXT NOT NULL`
- `inputs_hash TEXT NOT NULL` (hash of ordered active revision IDs + memory hashes up to cutoff; validate cache before use)
- `origin_run_id TEXT NULL`
- `created_at INTEGER NOT NULL`
- `UQ (branch_id, upto_order_index, kind)`

**FTS5 virtual tables** (app-maintained in the same transaction as source changes; rebuildable):
- `fts_entities` — `branch_id UNINDEXED, entity_id UNINDEXED, version_id UNINDEXED, name, aliases, summary, details_text`, tokenizer `unicode61 remove_diacritics 2`. Index every canon `entity_versions` row (not proposed). Retrieval joins allowed effective version IDs at cutoff (and checks branch) so old/future versions can never leak; if the effective version has no FTS row it's simply absent from keyword hits. Fork copies FTS rows for copied versions (or rebuilds branch rows synchronously before the fork job finishes).
- `fts_chunks` — `revision_id UNINDEXED, chunk_id UNINDEXED, text`, same tokenizer. Shared across branches; retrieval filters revision/chunk IDs by allowed active branch chapters/cutoff.

### 3.8 Jobs, runs, and streaming

**`jobs`**
- `id TEXT PK`
- `kind TEXT NOT NULL` (e.g. `world_seed`, `chapter_summary`, `canon_extraction`, `embed_book`, `embed_owners`, `image_cover`, `image_scene`, `image_compose`, `export_epub`, `export_pdf`, `arc_recap`, `maintenance`, … — names in code enum)
- `lane TEXT NOT NULL CHECK (lane IN ('text_local','text_remote','embedding_local','embedding_remote','image_comfyui','image_remote','maintenance'))`
- `payload_json TEXT NOT NULL`
- `priority INTEGER NOT NULL DEFAULT 0`
- `status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled','interrupted'))`
- `attempts INTEGER NOT NULL DEFAULT 0`, `max_attempts INTEGER NOT NULL DEFAULT 1`
- `cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0,1))`
- `progress_json TEXT NULL` (latest progress snapshot, e.g. `{stage, label, fraction?, item?, total?}`)
- `error_json TEXT NULL` (normalized error shape)
- `created_at INTEGER NOT NULL`, `started_at INTEGER NULL`, `finished_at INTEGER NULL`
- `IDX (status, lane, priority, created_at)`; `IDX (created_at)`

**`generation_runs`** — run/streaming record for every streamed job (text/structured model calls and local jobs such as images, exports, embeddings, maintenance)
- `id TEXT PK`
- `job_id TEXT NULL FK jobs(id) ON DELETE SET NULL` — set when the run belongs to a job; one job normally owns one run shell, additional model sub-calls (if any) share the job id
- `book_id TEXT NULL`, `branch_id TEXT NULL`, `chapter_id TEXT NULL`, `revision_id TEXT NULL`
- `task TEXT NOT NULL` — text task ID from providers doc §5.1, or the job kind (e.g. `image_cover`, `image_scene`, `image_compose`, `export_epub`, `embed_book`, `fork_branch`, `maintenance`, `demo_stream`)
- `provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock','comfyui','typst','local'))` (`local` for exports/forks/maintenance and other non-provider jobs)
- `model TEXT NULL` (required for model-backed text tasks; provider model slug, workflow identifier, template version, or NULL for local jobs)
- `prompt_template TEXT NOT NULL`, `prompt_version TEXT NOT NULL`
- `params_json TEXT NOT NULL DEFAULT '{}'`
- `context_manifest_json TEXT NOT NULL DEFAULT '{}'` (shape §4.6)
- `input_hash TEXT NOT NULL`
- `status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled','interrupted'))`
- `partial_output TEXT NULL` (latest streamed text/partial JSON checkpoint)
- `output_json TEXT NULL` (validated structured output if applicable)
- `output_text TEXT NULL` (final raw prose text if applicable)
- `usage_json TEXT NOT NULL DEFAULT '{}'` (`{prompt_tokens, completion_tokens, total_tokens, cost_usd?}`)
- `validation_json TEXT NULL` (`{ok, attempts, errors?}`)
- `error_json TEXT NULL`
- `created_at INTEGER NOT NULL`, `started_at INTEGER NULL`, `finished_at INTEGER NULL`
- `IDX (job_id)`, `IDX (book_id, task, created_at)`, `IDX (status, created_at)`

**`run_events`** — batched stream events for reconnect/replay
- `run_id TEXT NOT NULL FK generation_runs(id) ON DELETE CASCADE`
- `seq INTEGER NOT NULL CHECK (seq >= 1)`
- `type TEXT NOT NULL` (event type string; see providers doc §3)
- `data_json TEXT NOT NULL`
- `created_at INTEGER NOT NULL`
- `PK (run_id, seq)`
- Deltas are batched (≥100 ms or 64 tokens). Maintenance prunes events for terminal runs older than 24 h; terminal state and final artifacts live on other rows.

### 3.9 Images and covers

**`images`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `branch_id TEXT NULL` (book-level covers/art: NULL; scene inserts/entity refs: branch-scoped)
- `kind TEXT NOT NULL CHECK (kind IN ('cover_art','cover_final','scene_insert','entity_reference','upload'))`
- `chapter_id TEXT NULL`, `entity_id TEXT NULL`
- `anchor_json TEXT NULL` (`{blockId, offset?}` for scene inserts; e.g. `{blockId:"…", after:true}`)
- `provider TEXT NOT NULL CHECK (provider IN ('openrouter','comfyui','typst','upload','mock'))` (`mock` is dev/test-only; `typst` is retained as the provider label for in-process rendered `cover_final` SVGs)
- `model TEXT NULL` (provider model slug, ComfyUI workflow/checkpoint identifier, `cover-svg-v1` for in-process SVG covers, or mock fixture id)
- `prompt TEXT NULL`, `negative_prompt TEXT NULL`
- `params_json TEXT NOT NULL DEFAULT '{}'` (aspect ratio, resolution, seed, reference image IDs, workflow params, etc.)
- `file_path TEXT NULL` (relative to `<library>/assets`, e.g. `images/<bookId>/<imageId>.png`; server resolves and path-checks, never accepts client paths)
- `mime TEXT NULL`, `width INTEGER NULL`, `height INTEGER NULL`
- `status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled'))`
- `job_id TEXT NULL`, `usage_json TEXT NULL` (cost/tokens), `error_json TEXT NULL`
- `created_at INTEGER NOT NULL`, `completed_at INTEGER NULL`, `archived_at INTEGER NULL` (soft hide/detach; files retained until manual cleanup)
- `IDX (book_id, kind, status)`, `IDX (chapter_id)`, `IDX (branch_id)`

**`cover_compositions`**
- `id TEXT PK`
- `book_id TEXT NOT NULL FK books(id) ON DELETE CASCADE`
- `art_image_id TEXT NOT NULL FK images(id)`
- `title TEXT NOT NULL`, `subtitle TEXT NULL`, `author TEXT NULL`
- `preset TEXT NOT NULL` (preset key, e.g. `classic_serif`, `modern_minimal`, `epic_fantasy`)
- `layout_json TEXT NOT NULL` (shape §4.7: fonts/colors/sizes/anchors/alignment/shadow/scrim)
- `rendered_image_id TEXT NULL FK images(id)` (latest `cover_final`)
- `is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1))`
- `created_at INTEGER NOT NULL`, `updated_at INTEGER NOT NULL`
- `UQ partial (book_id) WHERE is_active = 1` (one active composition/cover per book)
- `IDX (book_id, created_at)`
- Changing composition re-renders `cover_final` through the in-process SVG compositor (`renderCoverSvg`; deviation from the planned Typst job/output PNG) and updates `rendered_image_id`: each render inserts a new `images` row with `kind='cover_final'`, `provider='typst'`, `model='cover-svg-v1'`, `mime='image/svg+xml'`, `width=1600`, `height=2400`; old art and old rendered covers are retained for history/activation. Auto-cover creates a composition once art completes; user edits update composition + rerender without re-running art generation.

## 4. JSON shapes (shared Zod schemas)

These are the contracts validated at boundaries. Exact prompt-facing schemas are in providers doc.

### 4.1 `StyleGuide`
```json
{
  "pov": "third_limited",
  "pov_notes": "",
  "tense": "past",
  "tense_notes": "",
  "genre": "",
  "tone": "",
  "prose_rules": ["..."],
  "content_limits": "",
  "audience": "",
  "custom_notes": ""
}
```
`pov` enum: `first`, `third_limited`, `third_omniscient`, `second`, `custom`; `tense` enum: `past`, `present`, `custom`. Missing fields default to empty strings/arrays. Art style is separate (`books.art_style_text`).

### 4.2 Entity details conventions
`details_json` is a JSON object; per-type recommended keys (editors show these; unknown keys preserved and editable as key/value or via JSON view):
- **character:** `appearance`, `personality`, `background`, `goals`, `motivation`, `conflicts`, `voice`, `secrets`, `arc_notes`
- **location:** `atmosphere`, `features`, `history`, `inhabitants`, `dangers`
- **faction:** `goals`, `beliefs`, `resources`, `methods`, `relations_notes`
- **item:** `appearance`, `significance`, `powers`, `history`
- **rule:** `statement`, `scope`, `exceptions`, `consequences`
- **lore:** `facts`, `sources`, `open_questions`
- **other:** freeform keys
Values are strings (long text) unless a type-specific extension is added to the schema; keep all values strings in v1 for deterministic diffing.

### 4.3 Outline arc JSON
```json
{
  "ending": "…",
  "milestones": [{"id": "uuid7", "title": "…", "summary": "…"}],
  "notes": "…"
}
```
Ending outline rows use `content_md` only; arc rows store both `content_json` and rendered `content_md` (ending + numbered milestones).

### 4.4 Chapter beats JSON
Array of `{ "id": "uuid7", "text": "…" }`, length 0–12. IDs stable across edits/reorders; AI-generated beats get IDs assigned server-side (AI does not invent IDs).

### 4.5 `edit_proposals.target_json` / `proposal_json`
- `full_draft`: target NULL; proposal = full BlockNote block array. Uses `base_revision_id` = current active revision (or NULL). Accept replaces whole document. Diff summary compares base vs proposal.
- `rewrite_chapter`: target `{ "scope": "whole_chapter" }`; proposal = full block array; base required.
- `replace_selection`: target `{ "scope": "blocks", "blockIds": ["…"] }`; proposal = replacement block array (0..n blocks) replacing those top-level blocks in place. v1 selection edits operate on **top-level blocks only**: the editor maps any text selection to the fully or partially covered top-level block IDs and sends the current text of those blocks + instruction. Server validates IDs exist in the base revision and are ordered/top-level, and replaces exactly those blocks. Inline within-block partial replacement is out of scope for v1.
- `insert_blocks`: target `{ "scope": "insert", "afterBlockId": "…" }` or `{ "beforeBlockId": "…" }` or `{ "position": "start" | "end" }`; proposal = block array to insert.
- Accepting any proposal yields a full doc via pure function in `packages/core` (`applyEditProposal(baseDoc, proposal)`), validates result via BlockNote/Zod schema, derives markdown/plain text/count/hash.

### 4.6 `context_manifest_json`
```json
{
  "version": 1,
  "task": "chapter_draft",
  "branchId": "…",
  "chapterId": "…",
  "cutoff": 4,
  "model": {"provider": "ollama", "model": "…", "contextWindow": 16384, "outputReserve": 4096},
  "budget": {"contextWindow": 16384, "outputReserve": 4096, "usable": 12000, "estimatedUsed": 9430},
  "slots": [
    {
      "slot": "style_contract",
      "priority": 100,
      "included": true,
      "tokens": 120,
      "items": [{"kind": "style_guide", "id": "…", "tokens": 120, "reason": "always"}]
    },
    {
      "slot": "retrieved_evidence",
      "priority": 40,
      "included": true,
      "tokens": 1600,
      "items": [
        {"kind": "revision_chunk", "id": "…", "revisionId": "…", "chapterOrder": 2, "tokens": 220, "score": 0.81, "band": "high", "reason": "auto_include", "snippet": "…"}
      ],
      "dropped": [{"kind": "entity_version", "id": "…", "score": 0.44, "band": "low", "reason": "below_threshold"}],
      "truncated": false
    }
  ],
  "pinsApplied": [{"targetKind": "entity", "targetId": "…", "mode": "always_include"}],
  "fallbacks": []
}
```
Token counts are estimates (tokenizer-aware if available, else ~chars/4) and recorded; actual provider usage is stored in `generation_runs.usage_json`.

### 4.7 Cover `layout_json`
```json
{
  "fonts": {"title": "cinzel_bold", "subtitle": "inter_medium", "author": "lora_regular"},
  "title": {"text": "…", "size": 0.12, "color": "#F5E9D0", "x": 0.5, "y": 0.18, "maxWidth": 0.8, "align": "center", "lineHeight": 1.05, "shadow": true},
  "subtitle": {"text": "…", "size": 0.045, "color": "#E8DCC4", "x": 0.5, "y": 0.30, "maxWidth": 0.7, "align": "center", "lineHeight": 1.2},
  "author": {"text": "…", "size": 0.055, "color": "#F5E9D0", "x": 0.5, "y": 0.88, "maxWidth": 0.8, "align": "center"},
  "scrim": {"enabled": true, "position": "top", "opacity": 0.35, "color": "#000000"}
}
```
Sizes/positions are fractions of canvas width/height; font keys map to CSS font-family/weight pairs with serif/sans fallbacks (no bundled font files in this implementation). Values are validated/clamped by `CoverLayoutSchema` in `packages/shared`; `renderCoverSvg` lays out the SVG deterministically, and the PDF builder replays the same layout as PDF text layers over the cover art image.

## 5. Key queries / invariants checklist

- **Head position:** `SELECT COALESCE(MAX(order_index), 0) FROM chapters WHERE branch_id = ?`. Append target `head + 1`.
- **All canon entities as-of cutoff `k` (bulk):**
```sql
WITH ranked AS (
  SELECT v.*, ROW_NUMBER() OVER (PARTITION BY entity_id ORDER BY effective_pos DESC, version_no DESC) rn
  FROM entity_versions v
  WHERE branch_id = :branch AND effective_pos <= :k
)
SELECT r.*, e.type FROM ranked r JOIN entities e USING (branch_id, entity_id)
WHERE r.rn = 1 AND r.status = 'canon';
```
- **Related relations as-of `k`:** filter `canon_status='canon' AND effective_pos <= k AND (removed_pos IS NULL OR removed_pos > k)` and both endpoints present in canon as-of k (for display/retrieval).
- **World view current:** same queries with cutoff omitted / `k = head + 1` (or ∞). Exclude proposed rows always (`status/canon_status='canon'`).
- **Staging commit atomicity:** only if no pending `world_draft` change sets; creates versions at `effective_pos = 0`, flips identity/status rows, updates FTS, writes embeddings job; if validation fails nothing changes.
- **Apply accepted change** uses `target_pos` for new version/row effective positions. All accepted changes for a chapter must reference that chapter's order_index. If a chapter's order changes (not supported in v1), reindex in same transaction.
- **Deleting/disallowing:** deleting a book cascades branches and all rows (confirm destructive action in UI; backup before destructive ops); deleting a chapter is not supported in v1 (archive/fork instead) to keep canon/temporal references safe.
- **FTS rebuild command:** rebuilds `fts_entities` from all canon entity versions and `fts_chunks` from current `revision_chunks`; embeddings missing rows reconstructed from `content_hash` cache or queued jobs. Tests must prove rebuildability.
- **SQLite NULL uniqueness:** use expression/partial unique indexes where noted; all application uniqueness checks also run in transactions.
- **No orphan proposals:** chapter_canon change sets reference `base_revision_id`; when active revision changes, old pending change sets for that chapter are marked `superseded` and UI shows a fresh "Update story memory" action (new extraction creates a new set). Rejected/accepted sets stay for audit.
- **Data size expectations:** personal library; chapters are text documents, entities small; replay/recompute/brute-force vector scan (per-book, filtered by allowed owners) is acceptable. Use indexes above; do not add external vector stores.
