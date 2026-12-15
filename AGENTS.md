# AGENTS.md — BookWriter implementation guide

This file orients any coding agent working in this repository. Read it fully, then read the docs in the order listed in [README.md](README.md) before writing code.

## Current state

- The application is implemented across **Phases 0–5**: Bun/Hono server (`apps/server`), React/Vite/Tailwind UI (`apps/web`), shared Zod contracts (`packages/shared`), pure domain logic including EPUB/PDF/SVG cover rendering (`packages/core`), SQL migrations, root scripts, unit/integration tests and Playwright E2E.
- Verified on 2026-12-15 with mock/local providers: `bun run typecheck`, `bun run lint`, `bun run test` (86 tests), `bun run test:e2e` (3 Playwright flows), `bun run build`, and built-exe smoke. Real Ollama/OpenRouter/ComfyUI manual smoke and clean-profile install remain manual release checks; see "Verification notes" in [docs/implementation-plan.md](docs/implementation-plan.md).
- When you finish or materially change a work package, update the progress/verification notes in the implementation plan and the table below. Do not mark a phase complete unless its acceptance criteria and tests pass.

| Phase | Status |
| --- | --- |
| 0 — Foundation and skeleton | Complete (mock-verified) |
| 1 — World building and canon | Complete (mock-verified) |
| 2 — Book planning and chapter loop | Complete (mock-verified) |
| 3 — Retrieval intelligence and branching | Complete (mock-verified) |
| 4 — Images and cover | Complete (mock-verified; SVG cover compositor — see deviations) |
| 5 — PDF, polish, release | Complete (mock-verified; pure-TS PDF builder — see deviations) |

### Implementation deviations (kept in sync with README/docs)

- **SQL-first migrations:** `apps/server/src/db/migrations/0000_init.sql` with `bun:sqlite`; no Drizzle `schema.ts` yet. `scripts/db-generate.ts` is informational (`bun run db:migrate` applies migrations to the default library).
- **Cover rendering:** deterministic self-contained SVG (`packages/core/src/cover.ts`, 1600×2400, `image/svg+xml`) stored as `cover_final` with provider label `typst` / model `cover-svg-v1`; no Typst binary or bundled font files. Overlay edits still never re-run art generation.
- **PDF export:** pure TypeScript PDF 1.4 builder (`packages/core/src/pdf.ts`, built-in fonts, `6x9`/`5.5x8.5`/`a5`, optional cover composed from cover art + PDF text layers, raster scene images only); no Typst sidecar.
- **Editor:** custom BlockNote-compatible block editor in `apps/web/src/components/Editor.tsx` using the shared `DocBlock`/`Doc` schema.
- **Schema/service refinements:** `world_profile_versions` table for as-of world profile history; `images.provider` CHECK includes `mock`; `nowPosition` returns `0` when a branch has no chapters yet and `head + 1` thereafter.
- **ComfyUI workflows:** bundled SDXL templates in `apps/server/src/providers/workflows.ts`; optional library overrides at `<library>/assets/workflows/<cover|scene>/v1.json` + `bindings.json`.
- **Not implemented (optional in the plan):** continuity warnings, entity reference-image helper UI, real-provider prompt tuning, Windows exe metadata/icon and third-party notice bundle, and a clean-profile install checklist. Real-provider smoke checks are manual and were not run in automated verification (no paid calls).

## Read order

1. `README.md` — scope, locked decisions, stack defaults, non-goals
2. `AGENTS.md` (this file)
3. `docs/architecture.md` — components, workflows, runtime, UI surfaces
4. `docs/data-model.md` — schema and temporal/branch semantics
5. `docs/providers-and-prompts.md` — gateway contracts, endpoints, task catalog, prompt/output contracts
6. `docs/implementation-plan.md` — the work package you are implementing and its acceptance criteria

If any code behavior must differ from these docs, update the docs in the same change and explain why.

## Hard invariants (must never be violated)

1. **Local-only, single-user.** The server binds to `127.0.0.1` only and requires the per-launch token/session. No accounts, cloud sync, or remote exposure. Never add a hosted mode.
2. **Secrets stay server-side.** OpenRouter keys are encrypted at rest with Windows DPAPI and never stored in SQLite, returned by an API, logged, or sent to the browser. The browser never calls Ollama, OpenRouter, or ComfyUI directly; all provider traffic goes through the provider gateway.
3. **AI never silently writes user-owned content.**
   - World/canon generation produces `proposed` records or `change_sets`/`changes`, never canon rows.
   - Accepted canon updates require explicit user acceptance; updates must show field-level diffs. Locked fields (`locked_fields_json`) are never modified by AI proposals.
   - Chapter drafts and chat edits finish as pending `edit_proposals`. The active revision only changes when the user accepts.
   - Staging world drafts are excluded from story generation context until committed to canon.
4. **History is append-mostly.** Accepted manual/AI edits create new immutable `content_revisions` and link them to the chapter; old revisions are never mutated or deleted. Canon changes create new versions (`entity_versions`, relation rows, etc.) with an effective position; old versions are not rewritten. Only derived caches may be deleted/rebuilt.
5. **Branch isolation and chronological cutoff.**
   - A branch owns its chapters, canon records, and plan. Nothing in one branch may leak into another.
   - Context for writing/planning chapter `n` uses canon, threads, events, summaries, and chunks **as of cutoff `n − 1`** on the active branch. Never include content from chapters `≥ n` or from sibling branches. Retrieval hits outside the cutoff/ancestry must be filtered out server-side.
   - Forking copies only data with effective position `≤` the fork chapter. There is no merging.
6. **Every long operation is a persisted job + run, streamed over SSE.** Do not run chapter drafts, world seeds, memory passes, embeddings, images, or exports of that size inside an HTTP request handler. Jobs must be cancellable, survive browser refresh/reconnect, and be marked `interrupted` (or resumed deterministically) on restart.
7. **Derived data is a cache, not truth.** Summaries, chunks, embeddings, recaps, retrieval indexes, and rendered manifests are rebuildable and keyed by revision ID/content hash/model. Canon and active revisions never depend on a derived row existing.
8. **All model calls go through the gateway with task profiles.** Resolve `task → primary provider/model → optional fallback`. Validate all structured output against the shared Zod schema; allow at most one repair retry; persist raw output and validation errors on the run.
9. **Scope discipline.** Do not add features in the non-goals list (hosting, accounts, sharing, TTS, i18n, other providers, branch merging, cross-chapter auto-rewriting). Do not add heavy agent frameworks when a small typed service will do. English only.
10. **Data conventions.** IDs are UUIDv7 strings generated in the app. Timestamps are INTEGER Unix epoch milliseconds UTC. JSON is stored as TEXT in `*_json` columns and validated with Zod at write boundaries. Schema changes go through generated SQL migrations in `apps/server/src/db/migrations` — never edit a shipped migration or mutate a production DB by hand.
11. **No silent provider spend.** The only actions allowed to start model calls without an explicit per-generation button are the two toggleable automations: auto-cover after premise selection and auto memory pass after accepting an AI draft (`app_settings`, both default on when configured). Everything else starts from an explicit user action. Do not auto-retry paid image generations; cancel/retry is user-driven. Never call real paid providers in tests or CI.

## Working rules

- **Follow the phases.** Implement work packages in order unless a documented dependency lets you do a parallel slice. Each phase ends with its stated demo/acceptance check. Phases 0–2 produce a usable writing loop; do not start images/branching early at the cost of an unfinished core.
- **Keep boundaries.** Pure domain logic (context budget, chunking, diffing, EPUB builder, JSON stream parsing, as-of resolution helpers) lives in `packages/core` and has no DB/HTTP imports. Zod schemas, enums, task names, SSE event types, and prompt output schemas live in `packages/shared`. DB queries live in repositories under `apps/server/src/db`. Providers are isolated behind adapter interfaces.
- **Server-authoritative invariants.** Enforce locked fields, stale proposal conflicts, cutoff filtering, branch scoping, and schema validation on the server even if the UI already checks them. Treat all model output as untrusted input.
- **Structured streaming.** For list/JSON tasks, stream partial items so cards render progressively; always validate the final assembled value. For prose tasks, stream token deltas. Persist batched `run_events` (not every token) and checkpoint partial output so a refresh can resume or show final state.
- **UI completeness.** Every async action needs loading/streaming, empty, error, cancelled, and retry states. Provider errors must be actionable and normalized (see providers doc). Show the context manifest ("What the AI used") anywhere generation happens.
- **Tests first where practical.** Pure logic needs unit tests. Every DB invariant (as-of queries, fork copy, proposal application, stale conflicts) needs integration tests against a temporary SQLite file. Every job/provider flow needs tests against mock adapters/fake servers. Use Playwright for critical flows with the mock provider.
- **Manual smoke.** After a phase, smoke-test the built app with real Ollama locally if available; only use paid OpenRouter/image calls manually and sparingly. Record what was verified in the phase progress notes.
- **Documentation.** Update `docs/` whenever behavior, schema, tasks, or API shapes change. Keep the implementation plan checkboxes current.

## Definition of done (any work package)

- [ ] Behavior matches the docs (or docs updated and justified).
- [ ] Migrations in place and tested from a fresh DB and from the previous schema.
- [ ] Zod validation at API and model-output boundaries; typed errors returned to UI.
- [ ] Streaming/job behavior implemented where applicable (progress, cancel, reconnect, failure).
- [ ] Tests: unit for pure logic; integration for DB/jobs/providers with mocks; E2E assertion added/updated for user-visible flow.
- [ ] No secret leakage, no direct browser→provider calls, no paid calls in tests.
- [ ] UI handles loading, streaming, empty, error, cancelled states.
- [ ] `bun test`, typecheck, lint, and build pass; phase acceptance check run.
- [ ] Implementation plan progress/notes updated.

## Commands (verified 2026-12-15)

If Bun is not on `PATH` in a fresh Windows shell, prepend `%USERPROFILE%\.bun\bin` (PowerShell: `$env:PATH = "$env:USERPROFILE\.bun\bin;$env:PATH"`).

- `bun install` — install workspaces (root tooling + isolated workspace deps under `apps/*/node_modules` and `packages/*/node_modules`).
- `bun run dev` — API server with watch on `127.0.0.1:4317` + Vite dev server on `http://localhost:5173` (proxies `/api`). Opens the browser unless `BOOKWRITER_HEADLESS=1`.
- `bun run build` — Vite build → embed web assets into `apps/server/src/generated/webAssets.ts` → `bun build --compile` to `dist/BookWriter.exe`.
- `bun run start` — run `dist/BookWriter.exe` if present, otherwise run the server entry with `NODE_ENV=production` (also reads `BOOKWRITER_*` env vars; `--headless` or `BOOKWRITER_HEADLESS=1` suppresses browser launch).
- `bun run typecheck` — `tsc --noEmit -p tsconfig.json` over all packages/apps/tests/scripts.
- `bun run lint` — `biome check .` (config has formatter/assist disabled, recommended rules off; acts as a parse/structure check).
- `bun run test` — `bun test packages apps` (unit + integration; 86 tests across 9 files; explicit paths keep Playwright specs in `e2e/` out of `bun test`).
- `bun run test:e2e` — Playwright (`playwright.config.ts`) starts `scripts/e2e-server.ts` on `127.0.0.1:4399` with a temporary data dir, mock providers, and embedded `apps/web/dist` (run `bun run build` or `bunx vite build --config apps/web/vite.config.ts` first). Defaults to installed Microsoft Edge (`msedge`); set `E2E_BROWSER_CHANNEL=chromium` if Chromium is installed.
- `bun run db:generate` — prints migration files and append-only conventions (SQL-first; no Drizzle codegen).
- `bun run db:migrate` — applies pending SQL migrations to the default library path (`%USERPROFILE%\Documents\BookWriter`).

Environment variables for isolated runs/tests: `BOOKWRITER_CONFIG_DIR`, `BOOKWRITER_LOCAL_DIR`, `BOOKWRITER_LIBRARY_DIR`, `BOOKWRITER_PORT`, `BOOKWRITER_HEADLESS`, `BOOKWRITER_ALLOW_MOCK`, `BOOKWRITER_QUIET`, `BOOKWRITER_DEV_UI_URL`.

## Where to start

1. Read `README.md` and the docs listed above; see [docs/user-guide.md](docs/user-guide.md) for end-user workflows.
2. Check `docs/implementation-plan.md` "Progress" and "Verification notes" for current status, deviations, and open manual checks.
3. Run `bun run typecheck`, `bun run test`, and `bun run test:e2e` before changes; keep docs and progress notes in sync when behavior changes.
