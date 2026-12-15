# BookWriter

A personal, local-first AI-assisted novel-writing application for Windows.

BookWriter lets one person build a world and cast, plan a book (either discovery-style or with a predefined ending), write it chapter by chapter with an AI collaborator, and export the result as EPUB or PDF. The database is the source of truth; AI output is always a proposal the user can edit, accept, or reject. All provider traffic (Ollama, OpenRouter, ComfyUI) goes through a local backend, and the app is distributed as a single executable that opens its UI in the browser.

> **Status:** Design complete, implementation not started. This repository currently contains only `docs/` and agent instructions. Start with [Phase 0 in the implementation plan](docs/implementation-plan.md).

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
| Cover | Textless generated art + app-rendered title/subtitle/author overlay. Art and overlay are stored separately so the overlay can change without regenerating art. |
| Streaming | Text, structured items, run phases, and image/embedding progress stream to the UI over SSE. Long operations run as persisted background jobs and can be cancelled and reconnected. |
| Export | EPUB 3 (built directly) and PDF (via bundled Typst sidecar). Optional inclusion of scene insert images. |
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
- **Database:** SQLite (WAL, FTS5) via Drizzle ORM; SQL migrations applied at startup
- **Frontend:** React + Vite + Tailwind, TanStack Query, BlockNote block editor (stable block IDs; canonical `doc_json` + derived Markdown)
- **Validation:** Zod schemas shared between server, prompts, and UI
- **Packaging:** `bun build --compile` single exe with embedded static UI and bundled resources (fonts, Typst binary/template, ComfyUI workflow templates), extracted to app data on first run
- **PDF/cover rendering:** bundled Typst sidecar for PDF export and cover typography composition
- **Testing:** `bun test` for unit/integration, Playwright for E2E, mock provider adapters; no paid API calls in CI

## Documentation map

Read in this order:

1. [AGENTS.md](AGENTS.md) — rules, invariants, and workflow for any implementing agent
2. [docs/architecture.md](docs/architecture.md) — system structure, domain model, workflows, UI surfaces, runtime behavior, export, security
3. [docs/data-model.md](docs/data-model.md) — SQLite schema, temporal/branch semantics, JSON shapes, invariants
4. [docs/providers-and-prompts.md](docs/providers-and-prompts.md) — provider gateway contracts, external endpoints, streaming events, task catalog, prompt/output contracts, retrieval scoring
5. [docs/implementation-plan.md](docs/implementation-plan.md) — phased work packages, ordering, acceptance criteria, verification, release checklist

When implementation begins, update the progress tables in `docs/implementation-plan.md` and `AGENTS.md`; treat the docs as the authoritative design unless a change is agreed and reflected here.
