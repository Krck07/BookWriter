# BookWriter user guide

BookWriter is a local-first, single-user AI-assisted novel-writing app for Windows. Everything runs on this machine in one process: a Bun/Hono server bound to `127.0.0.1`, a browser UI, and a SQLite library database. AI output is always a proposal you accept or reject; nothing overwrites your canon or chapter text silently.

## 1. Running BookWriter

### From source (development)

Requirements: Windows 10/11 and Bun 1.4+ (if Bun is not on `PATH` in a fresh terminal, prepend `%USERPROFILE%\.bun\bin`).

```powershell
bun install
bun run dev
```

`bun run dev` starts the API server on `127.0.0.1:4317` (watch mode) and Vite on `http://localhost:5173`, then opens your default browser at the Vite URL with a one-time `?launch=<token>` link. The UI exchanges the token for an `HttpOnly` session cookie and strips it from the address bar. Use **Settings → About & onboarding → Quit** or `Ctrl+C` in the terminal to stop both processes.

### Built executable

```powershell
bun run build    # Vite build → embedded web assets → dist/BookWriter.exe
bun run start    # runs dist/BookWriter.exe if present, else the server entry
```

`dist\BookWriter.exe` runs the server on an ephemeral localhost port, serves the embedded UI and opens your browser. Useful options/environment variables:

| Variable | Effect |
| --- | --- |
| `BOOKWRITER_HEADLESS=1` (or `--headless`) | Do not open a browser. |
| `BOOKWRITER_PORT=<port>` | Bind a specific port instead of ephemeral. |
| `BOOKWRITER_CONFIG_DIR`, `BOOKWRITER_LOCAL_DIR`, `BOOKWRITER_LIBRARY_DIR` | Isolate config/secrets/library (useful for testing or portable setups). |
| `BOOKWRITER_ALLOW_MOCK=1` | Allow mock providers even when `NODE_ENV=production` (dev/testing only). |
| `BOOKWRITER_QUIET=1` | Reduce console logging. |
| `BOOKWRITER_LOG_LEVEL=debug` | More verbose logs (redacted). |

Running a second instance for the same library prints/opens the already-running instance instead of opening the database twice. Closing the browser tab does not stop the server; use **Quit** in Settings or end the process. The UI also shows **Idle / N active** in the top bar; click it to see and stop background jobs.

### Where your data lives

- **Config (non-secret):** `%APPDATA%\BookWriter\config.json` — library path, provider base URLs, UI preferences. Override directory with `BOOKWRITER_CONFIG_DIR`.
- **Secrets:** `%LOCALAPPDATA%\BookWriter\secrets.bin` — OpenRouter API key encrypted with Windows DPAPI (`CurrentUser`). Never stored in SQLite, logged, or sent to the browser. Override directory with `BOOKWRITER_LOCAL_DIR`.
- **Library folder (default `%USERPROFILE%\Documents\BookWriter`, changeable in onboarding/Settings):**
  - `library.db` (plus `-wal`/`-shm`) — SQLite database with the full schema, WAL mode and FTS5 indexes.
  - `assets/images/<bookId>/`, `assets/covers/<bookId>/`, `assets/tmp/` — generated/uploaded image files. `assets/workflows/<cover|scene>/` holds optional ComfyUI workflow overrides.
  - `exports/<bookId>/` — exported `.epub` and `.pdf` files.
  - `backups/` — `library-YYYYMMDD-HHmmss.db` backups (daily on startup kept 7 days, before migrations, before restores, and on demand).
  - `logs/` — redacted rolling JSONL logs.

## 2. Onboarding and provider setup

The first-run wizard (also reachable from **Settings → About & onboarding → Rerun onboarding wizard**) covers library folder, providers, model assignments, embeddings/images and a streaming test.

### Ollama (local text and embeddings)

1. Install and start Ollama, and pull at least one chat/embedding model, e.g. `ollama pull llama3.1` or `ollama pull nomic-embed-text`.
2. Confirm the Ollama base URL (default `http://127.0.0.1:11434`) in **Settings → Providers**. Status shows running/not reachable and discovered model ids.
3. In **Settings → Model profiles**, choose `ollama` per task and type or pick a model id (use **Load available models** to populate suggestions). Set an optional context-window override if model metadata is unavailable.
4. Optional: set an Ollama embedding model under **Settings → Embeddings & images → Default embedding model**.

### OpenRouter (remote text, embeddings, images)

1. Paste an API key (`sk-or-…`) in **Settings → Providers → OpenRouter** and click **Save key** (saved only after key validation) or **Test key**. The UI only ever shows `configured • ••••last4`.
2. **Refresh model catalogs** loads text/embedding model ids and image models with capability/price hints.
3. Use `openrouter` in model profiles, embedding default, or image defaults. Remote calls are only made when you explicitly trigger a generation (plus the two toggleable automations below), and paid images are never auto-retried.
4. **Remove key** deletes it from the DPAPI store.

### ComfyUI (optional local images)

1. Start ComfyUI and set its base URL (default `http://127.0.0.1:8188`) in Providers. Reachability, device info, checkpoints (from `/object_info`) and workflow availability are shown.
2. In **Settings → Embeddings & images → Image defaults**, choose `comfyui`, a checkpoint, and workflow `v1` for cover and/or scene, with an optional fallback provider.
3. Bundled SDXL workflows are built into the app (`apps/server/src/providers/workflows.ts`: `CheckpointLoaderSimple`, two `CLIPTextEncode` prompts, `EmptyLatentImage`, `KSampler`, `VAEDecode`, `SaveImage`). To customize, create both files under your library:
   - `assets/workflows/cover/v1.json` and `assets/workflows/cover/bindings.json`
   - `assets/workflows/scene/v1.json` and `assets/workflows/scene/bindings.json`

   `v1.json` is an API-format ComfyUI graph. `bindings.json` uses the shape `{ "useCase": "cover" | "scene", "version": "v1", "bindings": { "prompt": {nodeId, field}, "negativePrompt": {…}, "seed": {…}, "width": {…}, "height": {…}, "checkpoint": {…}, "saveImage": {nodeId}, "loadImage"?: {nodeId, field}, "steps"?: {…}, "cfg"?: {…} }, "aspects"?: {…} }`. Checkpoint node id is referenced by the loader; invalid overrides log a warning and fall back to the bundled template. Local ComfyUI image jobs wait while local Ollama text/embedding jobs are running to avoid GPU contention.

### Mock providers (development/testing only)

When the server runs in dev/test (or with `BOOKWRITER_ALLOW_MOCK=1`), the onboarding **Use mock providers** button configures deterministic mock text/embedding/image profiles and image defaults. Mock results make no network calls and are clearly marked in Settings. Production builds without the flag reject `mock`.

### Model profiles

**Settings → Model profiles** assigns a primary provider/model per task (world seed/assist, book/ending/arc/chapter planning, beats, draft, chat edit, summary/extraction, arc recap, image brief, etc.) plus optional fallback provider/model and context-window override. A missing profile disables that task with a Settings hint. Model calls go through the provider gateway with one structured-output repair retry; raw output and validation errors are kept on the run.

### Embeddings and images

- **Default embedding model:** used for new books; each book pins its model on first embed (or when you explicitly **Pin / save model** on **Settings → Embeddings & images** with a book open). Changing the pinned model marks vectors for the old model as ignored until you click **Re-embed now**; progress and chunk/owner coverage are shown. Keyword FTS search works even without embeddings.
- **Image defaults:** separate cover and scene provider/model (or ComfyUI checkpoint/workflow), each with optional explicit fallback, plus default scene aspect (`3:2`, `16:9`, `1:1`) and resolution hint. Two toggles control automation (both default on): **Auto-generate cover once premise is chosen** and **Auto memory pass after accepting a draft**. No other generation starts without an explicit button.

## 3. Writing workflow

### Library

**Library** lists books with covers, premise snippet, branch count, chapter/word counts, world state (draft/canon) and backup status. **+ New book** asks for title/author and takes you to the World tab. Deleting a book removes its database rows (export files stay on disk); back up first if unsure.

### World and canon

- **Empty world:** enter a rough overview and optional guidance, then **Generate world draft** (streaming cards, cancel/retry), or **Start from scratch** / add entries manually.
- **Draft (staging) board:** tabs for Characters, Locations, Factions, Items & Rules, Lore/Other, Relations, Threads & Hooks and World Profile. Edit/add/delete entries in the entity drawer, lock individual fields (AI patches can never modify locked fields), use **Regenerate** on an entry or field, and merge duplicates. Staging records are excluded from story generation until committed.
- **World assistant:** chat panel on the right asks for additions/changes and streams a reply plus compact patch cards. Accept/reject each change or the whole set; rejected cards remain as history. Pending patches must be resolved before committing.
- **Commit to canon:** requires at least one canonizable record or a non-empty profile summary and no pending draft patches. Commit is atomic; the board switches to Canon mode.
- **Canon mode:** manual edits create new versions at `head + 1` (or position 0 before any chapter exists) and never rewrite history. Entity history shows all versions with restore (creates a new version). The board also shows timeline events and thread states. Canon assistant proposals land in the Review Inbox (and inline patch cards) with field-level diffs; acceptance re-checks the baseline and flags conflicts if canon changed since the proposal.
- Each branch has its own world/canon; the branch selector in the top bar switches branches. Forking is available from the Book tab chapter list / branch controls and never merges.

### Book planning and cover

- **Book tab:** edit title, author, target word/chapter counts, planning mode (**discovery** or **outlined**), art style text, and the full style guide (POV, tense, tone, genre, prose rules, content limits, audience, notes).
- **Premise:** **Generate candidates** streams short premise ideas; select one, edit it inline, or write your own. Selecting replaces the active premise only after confirmation.
- **Outlined mode:** generate/select/edit an **ending**, then generate/edit/activate an **arc outline** (ending, milestones ≤20, notes). Discovery mode writes forward without a predefined ending.
- **Cover:** with an image provider configured and auto-cover enabled, selecting a premise starts cover generation automatically (brief → art → deterministic SVG composition). The cover card shows states (not configured/generating/failed/ready) and offers **Generate cover**. **Edit cover text & layout** opens the overlay editor (title/subtitle/author, preset, fonts, colors, sizes, positions, alignment, shadow/scrim, live preview, sync metadata); saving re-renders the final cover **without** generating new art. Regenerating art is a separate confirmed action; old art/compositions stay in history and can be re-activated on the Images tab.
- **Branches:** **Branch…** opens the fork dialog from the beginning (`k=0`) or a chosen chapter `k`. It copies chapters 1..k, canon/plan as of chapter `k`, accepted change sets for audit, and completed scene images for copied chapters; pending proposals, chat threads, candidates and jobs are not copied. There is no merge.
- **Export:** **Export…** opens the export modal (format EPUB 3 or PDF, chapter checklist with planned chapters skipped, include cover, include anchored scene images, PDF page size `6×9`/`5.5×8.5`/`A5`). Exports run as background jobs with progress and produce a download link plus a **Previous exports** list.

### Write tab

- **Plan next chapter:** when there is no active next chapter, generate chapter premise ideas (streaming cards, steer note supported), choose one/create a chapter, edit or write your own. Inserting mid-branch is not supported — fork instead. A plan-only chapter has no active revision yet; generate a draft or click **Write manually** to start the editor.
- **Beats:** after a chapter exists, generate beat candidates with an optional steer note; the candidate list opens automatically. Select one (**Use these beats**) or write/edit/add/remove/reorder beats manually and click **Save beats**.
- **Draft:** **Generate chapter draft** streams markdown into a preview panel (Stop cancels; a cancelled/failed prose run can be converted with **Keep partial as proposal**). The finished draft is a pending proposal card; **Use as draft** makes it the active revision (old revisions remain in History), **Discard** drops it, **Regenerate** starts a fresh run. Accepting a draft triggers the automatic memory pass when enabled.
- **Editor:** custom block editor with paragraphs, headings, lists, quotes and dividers. Press Enter in an empty list item to exit the list, Backspace on an empty block deletes it, Ctrl/Cmd+B and Ctrl/Cmd+I toggle bold/italic, and pasting multi-line or Markdown text (`#`, lists, `>`, `---`) converts it into blocks; the block menu changes block type and inserts scene images. Autosave runs after ~1.5s idle and on blur. Header shows save state, word count, status, History (restore creates a new revision), **Mark final**, **Update memory**, and **+ Plan next chapter** when at the branch head.
- **Scene images:** use the block menu / **Insert image** to open the scene dialog. The prompt is prefilled from block text, nearby characters/locations and art style, and stays editable; **Refine with AI** calls `image_brief` if configured. Choose aspect ratio/provider/reference, generate, and watch progress; completed images render inline below their anchor block. Missing blocks mark images as **unattached** in the Images gallery. Archive/regenerate/detail actions are inline.
- **Editor chat:** select one or more contiguous blocks with the gutter (or choose Whole chapter / Append / Prepend), pick a quick action (Rewrite, Expand, Shorten, Regenerate, Continue) or type an instruction, and send. Streaming text appears first; the finished edit is a pending proposal with **Apply**, **Discard**, **Ask again**. If the chapter changed since the proposal was created it is marked stale and cannot be applied. Applying always creates a new revision and updates the editor.
- **Context tab:** shows the last run's context manifest ("What the AI used") — cutoff, branch, budgets, slots/items, token counts, pins, low-confidence candidates ("Possibly relevant — not included") and retrieval fallbacks. You can pin targets to always/never include for this branch; pins apply to future runs.
- **Review tab (chapter):** pending canon change sets for the chapter, mention suggestions, stale memory warning and refresh button.
- **Memory:** **Update memory** runs chapter summary and canon extraction as separate jobs/runs. Extraction produces a pending `chapter_canon` change set (nothing applied to canon) plus mention suggestions. If the active revision changes, old pending sets become superseded and memory shows stale; update memory again to refresh for the new revision.

### Review Inbox

The book-level **Review Inbox** (top-bar badge when items are pending) has **Pending** and **History** tabs:

- **Canon change sets:** grouped by scope/chapter with field-level diffs, add/update/delete badges, rationale/excerpt/confidence, locked-field markers, conflict warnings. Accept or reject individual changes or use **Accept all remaining** / **Reject all**. Accepted changes apply immediately as new canon versions at the change set's effective position (or current head+1 for canon-world sets) and update world/timeline/threads.
- **Mention suggestions:** mid-confidence/uncertain entity mentions from chapter text with chapter/block/offset info. Pick another entity if needed, then **Confirm** or **Reject**.
- **Chapters needing a memory pass:** refresh stale/missing memory directly.
- **Pending chapter edit proposals:** review/apply/discard stale chapter-wide proposals without opening the chapter.

### Images

**Images** shows the active cover with composition/art/final history (click a history thumbnail to re-activate), and scene inserts filterable by chapter/status with tabs for active vs archived. Each card shows kind/status/unattached warning, prompt, provider/model, timestamp and actions (cancel pending, set active, archive, open file). Clicking opens details: full image, prompt/negative prompt, provider/model, size, status, usage, anchor, error, file path, and **Open chapter** for scene inserts.

## 4. Settings reference

- **Providers:** endpoints, status, Ollama models, OpenRouter key/test/catalogs, ComfyUI reachability/checkpoints, mock notice.
- **Model profiles:** per-task primary/fallback provider/model, context override, **Load available models**, **Use mock for all tasks** (dev only), save.
- **Embeddings & images:** default embedding model, per-book embedding pin/status/re-embed with progress, image defaults/fallbacks, default scene aspect/resolution, auto-cover and auto-memory toggles.
- **Library & backups:** switch library folder (blocked while jobs are active; opens/creates the other library, leaving the old one untouched), create backup, list backups and **Restore…** (confirmation modal; restore is blocked while jobs are active, creates a safety backup first, and replaces only `library.db` — assets/exports are untouched), diagnostics (`PRAGMA integrity_check`, FK violations, applied migrations), **Rebuild derived data** for current/all books (chunks, FTS, recaps, embeddings), **Prune old run events & temp files**, view redacted recent logs.
- **Developer:** demo streaming job (`ok`/`slow`/`fail`/`invalid`, cancel test), recent generation runs table with inspect modal (task, status, provider/model, prompt template version, validation, usage, raw output text/JSON, context manifest, metadata), and **Retry job** for failed/interrupted jobs.
- **About & onboarding:** version/platform/paths, provider-traffic/privacy note, rerun onboarding, quit server.

## 5. Backups, recovery and maintenance

- A daily backup is taken at startup when the newest is older than ~24 hours (last 7 kept). Migrations and restores also copy the DB first. Create manual backups from **Settings → Library & backups**.
- Restoring a backup closes the current database, writes a safety copy, replaces `library.db` with the selected backup and reopens it immediately. Run **Rebuild derived data** after major recovery if retrieval/exports look off.
- On restart, jobs that were `running` are marked `interrupted` with a **Retry job** action (paid image jobs are never retried automatically); pending proposals and accepted canon/revisions are preserved. Cancelled/failed prose runs keep any streamed partial text available for **Keep partial as proposal**.
- Logs are redacted JSONL files under `<library>/logs`; **Developer** and **Library & backups** show recent lines, and diagnostics include the log path.

## 6. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `provider_unreachable` | Start Ollama/ComfyUI and verify the base URL in **Settings → Providers**. |
| `not_configured` | Assign the task in **Settings → Model profiles**, set an embedding/image default, or add the provider key/checkpoint. |
| `auth_failed` / `payment_required` / `rate_limited` | Update a valid OpenRouter key, check account limits, or wait and retry. |
| `model_not_found` / `context_overflow` | Pick an available model or larger context window; lower target words/chapter or context budget overrides. |
| `invalid_output` | The model failed schema validation after one repair retry. Retry or switch model; inspect raw output/validation in **Settings → Developer**. |
| `timeout` / `invalid_workflow` | Check the local service; for ComfyUI verify checkpoint/workflow bindings and `/object_info` node availability. |
| `conflict_stale` / stale proposals | The chapter/canon changed after the proposal was created. Discard and regenerate (or edit again). |
| “Ollama/ComfyUI not reachable” in onboarding | You can continue and configure providers later; missing profiles disable only their tasks. |
| Browser page cannot reach API after refresh | Use the URL opened by the app with a fresh launch token, or restart and reopen from the browser the app launches. The session cookie is per launch. |
| Exports missing images | Only completed, non-archived scene inserts whose anchor block still exists in the active revision are exported. PDF embeds raster PNG/JPEG scene images; SVG scene images are skipped with a warning. |

## 7. Privacy and security

- Server binds only to `127.0.0.1` and requires the per-launch token/session; there are no accounts, telemetry, cloud sync or hosted mode.
- Provider calls (Ollama, OpenRouter, ComfyUI) are made only by the local server through the provider gateway; the browser never calls provider endpoints directly.
- OpenRouter keys are DPAPI-encrypted on disk and redacted from API responses and logs. Raw provider prompts/responses are visible only in the local Developer run inspector.
- Local library data (manuscripts, canon, images, exports, backups, logs) stays in your chosen library folder. Delete exported/asset files or books manually if you need them removed.

## 8. Known limitations / implementation deviations

- Cover final images are deterministic **SVG** rendered in-process using CSS font stacks (no bundled font files); appearance depends on fonts installed where the SVG is viewed. PDF covers use cover art plus PDF text layers so typography stays consistent in PDF.
- PDF export writes PDF 1.4 directly with built-in Times/Helvetica/Courier fonts and WinAnsi encoding (characters outside WinAnsi become `?`); scene images in PDF must be raster (PNG/JPEG).
- The initial database schema is hand-authored SQL (`0000_init.sql`); Drizzle codegen is not used.
- Not implemented (optional in the plan): continuity warnings, entity reference-image helper UI, branch merging, chapter deletion, cross-chapter auto-rewriting, languages other than English, and providers beyond Ollama/OpenRouter/ComfyUI.
- Automated tests use mock providers only; real Ollama/OpenRouter/ComfyUI results depend on your installed models and account limits.
