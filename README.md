# BookWriter

A personal, local-first AI-assisted novel-writing application for Windows.

BookWriter lets one person build a world and cast, plan a book (either discovery-style or with a predefined ending), write it chapter by chapter with an AI collaborator, and export the result as EPUB or PDF. The database is the source of truth; AI output is always a proposal the user can edit, accept, or reject. All provider traffic (Ollama, OpenRouter, ComfyUI) goes through a local backend, and the app is distributed as a single executable that opens its UI in the browser.

> **Status:** Implemented through Phase 5. The backend, web UI, migrations, tests and Windows executable build are in place. Automated suites use mock/local providers only; see [Implementation notes and deviations](#implementation-notes-and-deviations) and the verification notes in [docs/implementation-plan.md](docs/implementation-plan.md). The [user guide](docs/user-guide.md) covers running and using the app.

## Product decisions (locked)

| Area | Decision |
| --- | --- |
| Form factor | Personal local web app. One exe launches a localhost-only server and opens the browser. Others can install it; it is never hosted as a service. |
| Users | Single user, no accounts. Local security token + localhost binding protect the API. |
| World scope | One world per book. A world cannot be shared between books. |
| Canon | Canon is never overwritten silently. AI-proposed additions/updates arrive as change sets with field-level diffs; the user accepts or rejects them. Locked fields cannot be changed by AI. |
| Planning | Two modes per book: **discovery** (start from an opening and write forward) and **outlined** (ending and/or arc milestones defined up front, editable, used to steer chapter ideas). |
| Ideas and beats | Book and chapter "ideas" are short premises/summaries (1–3 sentences). Beat-level outlines are generated only after one chapter idea is picked, and can be edited or regenerated. |
| Chapter writing | Chapter-by-chapter loop: premise ideas → pick/edit/write custom → beats → streamed draft → user edits. Every AI draft or edit is a proposal until accepted. |
| Branching | Isolated "fork from here" branches (save-game model). Forking copies chapters and canon up to a chapter. No merging. |
| Editor chat | Selection/block-scoped chat for rewriting, regenerating, expanding, shortening, or continuing passages. Returns streaming diff proposals, never direct edits. |
| World creation | Optional rough overview → AI drafts world/characters/relations as a staging draft → user moulds it (edit, regenerate, lock, merge, AI-assist patches) → commits to canon. Manual creation remains possible. |
| Context / memory | Task-specific context recipes with token budgets. Automatic hybrid retrieval (FTS5 + embeddings) with confidence bands; uncertain links are queued for the user. No future-chapter or other-branch leakage (strict as-of cutoffs). |
| Text providers | Ollama (local) and OpenRouter (API key). No other text providers in scope. |
| Embedding providers | Ollama or OpenRouter embeddings, pinned per book, with FTS5 keyword search always available as fallback. |
| Image providers | OpenRouter Image API and ComfyUI (local). Both supported per use case, with optional fallback. |
| Images | Book cover is generated automatically once the book premise is chosen; scene insert images are generated only on demand. |
| Cover | Textless generated art + app-rendered title/subtitle/author overlay (deterministic self-contained SVG final). Art and overlay are stored separately so the overlay can change without regenerating art. |
| Streaming | Text, structured items, run phases, and image/embedding progress stream to the UI over SSE. Long operations run as persisted background jobs and can be cancelled and reconnected. |
| Export | EPUB 3 and PDF 1.4 (both built directly in `packages/core`). Optional inclusion of scene insert images and active cover. |
| Language | English only (UI and generated content). |
| Startup | One Windows executable; user-selectable library folder containing `library.db`, `assets/`, `exports/`, `backups/`. |

## Non-goals

- Hosted/multi-user operation, accounts, collaboration, or cloud sync
- Cross-book or shared worlds
- Public sharing, reading site, or publishing
- Audiobooks / TTS / narration
- Languages other than English
- Merging branches
- Automatic cross-chapter "smart editing" (optional continuity warnings only; manual/chat edits are chapter-scoped)
- Text or image providers beyond Ollama, OpenRouter, and ComfyUI adapters
- Mobile apps or macOS/Linux packaging (code may stay portable, but only Windows is supported)

## Stack defaults

Chosen to unblock implementation; change only by updating these docs first.

- **Language/runtime:** TypeScript (strict), Bun runtime + package manager/bundler
- **Backend:** Hono API on `127.0.0.1`, in-process persisted job worker, SSE
- **Database:** SQLite (WAL, FTS5) via `bun:sqlite`; append-only, hand-authored SQL migrations (`apps/server/src/db/migrations/0000_init.sql`) applied at startup by an in-process runner (`schema_migrations`). Drizzle tooling is installed, but the initial schema is SQL-first to express FTS5 triggers, CHECK constraints and partial/expression indexes directly.
- **Frontend:** React + Vite + Tailwind, TanStack Query, custom BlockNote-compatible block editor (stable block IDs; canonical `doc_json` + derived Markdown; no BlockNote package dependency)
- **Validation:** Zod schemas shared between server, prompts, and UI
- **Packaging:** `bun build --compile` single exe with embedded static UI (`apps/server/src/generated/webAssets.ts`), bundled SQL migrations and in-code prompts/SDXL ComfyUI workflow templates. No external sidecar or runtime resource extraction is required.
- **PDF/cover rendering:** pure TypeScript PDF 1.4 builder (`packages/core/src/pdf.ts`) and deterministic in-process SVG cover compositor (`packages/core/src/cover.ts`); no Typst binary or bundled font files
- **Testing:** `bun run test` (`bun test packages apps`) for unit/integration, Playwright (`bun run test:e2e`, using installed Microsoft Edge by default; set `E2E_BROWSER_CHANNEL=chromium` after installing Chromium to override) with mock provider adapters; no paid API calls in CI

## Implementation notes and deviations

The functional behavior follows the design docs, with these deliberate implementation choices (also reflected in the docs and implementation-plan notes):

- **SQL-first migrations:** `apps/server/src/db/migrations/0000_init.sql` is the single source of truth for v1 schema, applied by `apps/server/src/db/index.ts`; there is no Drizzle `schema.ts` yet. `bun run db:generate` prints the migration list and conventions, and `bun run db:migrate` applies migrations to the default library.
- **`world_profile_versions` table:** added so world-profile edits/commits are versioned and branch/cutoff-safe like other canon records (see `docs/data-model.md`).
- **Effective position "now" rule:** manual/current-head canon edits use `effective_pos = 0` when a branch has no chapters yet, and `head + 1` once chapters exist. This lets chapter 1 see base-world edits made before writing while keeping later edits non-retroactive.
- **Cover rendering:** final covers are deterministic, self-contained SVGs (`image/svg+xml`, 1600×2400) produced in-process from `layout_json` with CSS font stacks and art embedded as a data URL. For schema/history continuity the `images.provider` label remains `typst` and `model` is `cover-svg-v1`. Overlay edits still re-render only the final cover and never re-run art generation. Browsers render these covers for UI and library thumbnails; EPUB exports use the raster cover art instead (SVG cover-image is rejected by many readers), while PDF exports compose art plus vector text layers.
- **PDF export:** `packages/core/src/pdf.ts` writes PDF 1.4 directly with built-in Times/Helvetica/Courier fonts, three page sizes (`6x9`, `5.5x8.5`, `a5`), chapter title pages, prose, optional raster scene images (PNG/JPEG), and an optional cover page composed from cover art plus PDF text layers (so SVG cover typography stays vector). SVG scene images are skipped with a warning because the PDF writer embeds raster images only.
- **Editor:** the web app ships a custom contenteditable block editor that reads/writes the same BlockNote-compatible `doc_json` block shapes (paragraphs, headings, lists, quotes, dividers, stable block IDs), rather than bundling BlockNote.
- **Mock provider:** `mock` is allowed for text, embeddings and images only when the server runs with `allowMock` (dev/test or `BOOKWRITER_ALLOW_MOCK=1`); production builds reject it. Mock image generations are deterministic PNG placeholders.
- **ComfyUI workflows:** SDXL templates and binding manifests are bundled in `apps/server/src/providers/workflows.ts`. A library can override `cover` or `scene` by placing `v1.json` + `bindings.json` under `<library>/assets/workflows/<useCase>/`; invalid overrides log a warning and fall back to the bundled template.
- **Optional Phase 5 helpers not implemented:** optional continuity warnings, entity reference-image helper UI, and real-provider prompt tuning/manual clean-profile release checklist remain manual/future work (documented in the implementation plan verification notes).

## Documentation map

Read in this order:

1. [AGENTS.md](AGENTS.md) — rules, invariants, and workflow for any implementing agent
2. [docs/architecture.md](docs/architecture.md) — system structure, domain model, workflows, UI surfaces, runtime behavior, export, security
3. [docs/data-model.md](docs/data-model.md) — SQLite schema, temporal/branch semantics, JSON shapes, invariants
4. [docs/providers-and-prompts.md](docs/providers-and-prompts.md) — provider gateway contracts, external endpoints, streaming events, task catalog, prompt/output contracts, retrieval scoring
5. [docs/implementation-plan.md](docs/implementation-plan.md) — phased work packages, ordering, acceptance criteria, verification notes, release checklist
6. [docs/user-guide.md](docs/user-guide.md) — running BookWriter, provider setup, workflows, exports, backups and troubleshooting

When behavior changes, update the progress/verification notes in `docs/implementation-plan.md` and `AGENTS.md`; treat the docs as the authoritative design unless a change is agreed and reflected here.
