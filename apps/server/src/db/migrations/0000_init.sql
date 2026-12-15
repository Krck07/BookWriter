-- BookWriter initial schema (v1). Hand-authored to include SQLite-specific constructs
-- (CHECK constraints, partial/expression unique indexes, FTS5 virtual tables) that
-- drizzle-kit does not emit reliably; mirrors the design in docs/data-model.md.

CREATE TABLE books (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Untitled Book',
  author_name TEXT NULL,
  premise TEXT NULL,
  premise_idea_id TEXT NULL,
  planning_mode TEXT NOT NULL DEFAULT 'discovery' CHECK (planning_mode IN ('discovery','outlined')),
  style_guide_json TEXT NOT NULL DEFAULT '{}',
  art_style_text TEXT NOT NULL DEFAULT '',
  target_word_count INTEGER NULL CHECK (target_word_count IS NULL OR target_word_count > 0),
  target_chapter_count INTEGER NULL CHECK (target_chapter_count IS NULL OR target_chapter_count > 0),
  language TEXT NOT NULL DEFAULT 'en' CHECK (language = 'en'),
  retrieval_settings_json TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NULL
);

CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0,1)),
  parent_branch_id TEXT NULL REFERENCES branches(id),
  forked_from_chapter_id TEXT NULL,
  forked_from_order_index INTEGER NULL CHECK (forked_from_order_index IS NULL OR forked_from_order_index >= 0),
  note TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX uq_branches_book_name ON branches(book_id, name COLLATE NOCASE);
CREATE UNIQUE INDEX uq_branches_one_main ON branches(book_id) WHERE is_main = 1;
CREATE INDEX idx_branches_book ON branches(book_id);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE model_profiles (
  task TEXT PRIMARY KEY CHECK (task IN ('world_seed','world_assist','book_premise','ending_ideas','arc_outline','chapter_premise','chapter_beats','chapter_draft','chapter_chat_edit','chapter_summary','canon_extraction','entity_linking','arc_recap','image_brief')),
  provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock')),
  model TEXT NOT NULL,
  fallback_provider TEXT NULL CHECK (fallback_provider IS NULL OR fallback_provider IN ('ollama','openrouter','mock')),
  fallback_model TEXT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  context_window_override INTEGER NULL CHECK (context_window_override IS NULL OR context_window_override > 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE book_embedding_settings (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock')),
  model TEXT NOT NULL,
  dim INTEGER NOT NULL CHECK (dim > 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE context_pins (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('entity','thread','timeline_event','note')),
  target_id TEXT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('always_include','never_include')),
  note TEXT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_context_pins_branch ON context_pins(branch_id, target_kind, mode);
CREATE UNIQUE INDEX uq_context_pins_target ON context_pins(branch_id, target_kind, target_id, mode) WHERE target_id IS NOT NULL;

CREATE TABLE world_profiles (
  branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  summary TEXT NOT NULL DEFAULT '',
  genre TEXT NULL,
  tone TEXT NULL,
  seed_text TEXT NULL,
  seed_guidance_json TEXT NULL,
  canon_status TEXT NOT NULL DEFAULT 'proposed' CHECK (canon_status IN ('proposed','canon')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_world_profiles_book ON world_profiles(book_id);

CREATE TABLE world_profile_versions (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0),
  summary TEXT NOT NULL DEFAULT '',
  genre TEXT NULL,
  tone TEXT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','fork_baseline')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (branch_id, version_no)
);
CREATE INDEX idx_world_profile_versions_lookup ON world_profile_versions(branch_id, effective_pos DESC, version_no DESC);

CREATE TABLE entities (
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('character','location','faction','item','rule','lore','other')),
  merged_into_entity_id TEXT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id),
  FOREIGN KEY (branch_id, merged_into_entity_id) REFERENCES entities(branch_id, id)
);
CREATE INDEX idx_entities_branch_type ON entities(branch_id, type);

CREATE TABLE content_revisions (
  id TEXT PRIMARY KEY,
  parent_revision_id TEXT NULL REFERENCES content_revisions(id),
  doc_json TEXT NOT NULL,
  markdown TEXT NOT NULL,
  plain_text TEXT NOT NULL,
  word_count INTEGER NOT NULL CHECK (word_count >= 0),
  content_hash TEXT NOT NULL,
  created_by TEXT NOT NULL CHECK (created_by IN ('user','ai','ai_edit','restore','import')),
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_content_revisions_hash ON content_revisions(content_hash);
CREATE INDEX idx_content_revisions_parent ON content_revisions(parent_revision_id);

CREATE TABLE chapters (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  order_index INTEGER NOT NULL CHECK (order_index >= 1),
  title TEXT NOT NULL DEFAULT '',
  premise TEXT NOT NULL DEFAULT '',
  premise_idea_id TEXT NULL,
  beats_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','drafted','final')),
  active_revision_id TEXT NULL REFERENCES content_revisions(id),
  fork_source_chapter_id TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finalized_at INTEGER NULL,
  UNIQUE (branch_id, order_index)
);
CREATE INDEX idx_chapters_branch_order ON chapters(branch_id, order_index);

CREATE TABLE change_sets (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  chapter_id TEXT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('world_draft','world_canon','chapter_canon')),
  target_pos INTEGER NOT NULL CHECK (target_pos >= 0),
  base_revision_id TEXT NULL,
  thread_id TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','partially_accepted','accepted','rejected','superseded','conflict')),
  summary TEXT NOT NULL DEFAULT '',
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER NULL
);
CREATE INDEX idx_change_sets_branch_status ON change_sets(branch_id, status, created_at);
CREATE INDEX idx_change_sets_chapter ON change_sets(chapter_id);
CREATE INDEX idx_change_sets_run ON change_sets(origin_run_id);

CREATE TABLE changes (
  id TEXT PRIMARY KEY,
  change_set_id TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('add','update','delete')),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('entity','relation','thread','timeline_event','world_profile')),
  target_id TEXT NULL,
  before_json TEXT NULL,
  after_json TEXT NULL,
  base_version_id TEXT NULL,
  base_hash TEXT NULL,
  confidence REAL NULL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  rationale TEXT NULL,
  excerpt TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','conflict','superseded')),
  decided_at INTEGER NULL,
  resulting_version_id TEXT NULL,
  resulting_record_id TEXT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (change_set_id, seq)
);
CREATE INDEX idx_changes_set_status ON changes(change_set_id, status);

CREATE TABLE entity_versions (
  branch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0),
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('proposed','canon','archived','deleted')),
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','merge','restore','import','fork_baseline')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id),
  FOREIGN KEY (branch_id, entity_id) REFERENCES entities(branch_id, id) ON DELETE CASCADE,
  UNIQUE (branch_id, entity_id, version_no)
);
CREATE INDEX idx_entity_versions_lookup ON entity_versions(branch_id, entity_id, effective_pos DESC, version_no DESC);

CREATE TABLE relations (
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  from_entity_id TEXT NOT NULL,
  to_entity_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (length(kind) > 0 AND length(kind) <= 64),
  description TEXT NOT NULL DEFAULT '',
  canon_status TEXT NOT NULL CHECK (canon_status IN ('proposed','canon')),
  effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0),
  removed_pos INTEGER NULL CHECK (removed_pos IS NULL OR removed_pos >= effective_pos),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','fork_baseline')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id),
  FOREIGN KEY (branch_id, from_entity_id) REFERENCES entities(branch_id, id),
  FOREIGN KEY (branch_id, to_entity_id) REFERENCES entities(branch_id, id)
);
CREATE INDEX idx_relations_status ON relations(branch_id, canon_status, effective_pos, removed_pos);
CREATE INDEX idx_relations_from ON relations(branch_id, from_entity_id);
CREATE INDEX idx_relations_to ON relations(branch_id, to_entity_id);

CREATE TABLE threads (
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  canon_status TEXT NOT NULL CHECK (canon_status IN ('proposed','canon')),
  introduced_pos INTEGER NOT NULL CHECK (introduced_pos >= 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id)
);
CREATE INDEX idx_threads_status ON threads(branch_id, canon_status, introduced_pos);

CREATE TABLE thread_versions (
  branch_id TEXT NOT NULL,
  id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  effective_pos INTEGER NOT NULL CHECK (effective_pos >= 0),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('open','resolved','abandoned')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_world_seed','ai_world_assist','manual_staging_edit','world_commit','manual_world_edit','ai_chapter_change','fork_baseline')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id),
  FOREIGN KEY (branch_id, thread_id) REFERENCES threads(branch_id, id) ON DELETE CASCADE,
  UNIQUE (branch_id, thread_id, version_no)
);
CREATE INDEX idx_thread_versions_lookup ON thread_versions(branch_id, thread_id, effective_pos DESC, version_no DESC);

CREATE TABLE timeline_events (
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  chapter_id TEXT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  participants_json TEXT NOT NULL DEFAULT '[]',
  details_json TEXT NOT NULL DEFAULT '{}',
  deleted_pos INTEGER NULL CHECK (deleted_pos IS NULL OR deleted_pos >= position),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_chapter_change','manual','fork_baseline','world_commit')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id)
);
CREATE INDEX idx_timeline_events_position ON timeline_events(branch_id, position);
CREATE INDEX idx_timeline_events_chapter ON timeline_events(branch_id, chapter_id);

CREATE TABLE outlines (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ending','arc')),
  content_json TEXT NULL,
  content_md TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','active','superseded','rejected')),
  origin TEXT NOT NULL CHECK (origin IN ('ai','user')),
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_outlines_branch_kind ON outlines(branch_id, kind, status);
CREATE UNIQUE INDEX uq_outlines_active ON outlines(branch_id, kind) WHERE status = 'active';

CREATE TABLE ideas (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('book_premise','chapter_premise')),
  parent_chapter_id TEXT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','selected','rejected','superseded')),
  origin TEXT NOT NULL CHECK (origin IN ('ai','user')),
  origin_run_id TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_ideas_lookup ON ideas(branch_id, kind, parent_chapter_id, sort_order);

CREATE TABLE beat_candidates (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  beats_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','selected','superseded','discarded')),
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_beat_candidates_chapter ON beat_candidates(chapter_id, created_at);

CREATE TABLE chat_threads (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  chapter_id TEXT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('chapter_edit','world_assist')),
  title TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_chat_threads_chapter ON chat_threads(chapter_id, created_at);
CREATE INDEX idx_chat_threads_branch_scope ON chat_threads(branch_id, scope);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content TEXT NOT NULL,
  run_id TEXT NULL,
  edit_proposal_id TEXT NULL,
  change_set_id TEXT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, seq)
);

CREATE TABLE chapter_revisions (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES content_revisions(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('manual','ai_draft_accepted','ai_edit_accepted','restore','import')),
  label TEXT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (chapter_id, seq),
  UNIQUE (chapter_id, revision_id)
);
CREATE INDEX idx_chapter_revisions_revision ON chapter_revisions(revision_id);

CREATE TABLE edit_proposals (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  thread_id TEXT NULL REFERENCES chat_threads(id) ON DELETE SET NULL,
  base_revision_id TEXT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('full_draft','replace_selection','insert_blocks','rewrite_chapter')),
  instruction TEXT NULL,
  target_json TEXT NULL,
  proposal_json TEXT NOT NULL,
  diff_summary TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','superseded','failed')),
  origin_run_id TEXT NULL,
  accepted_revision_id TEXT NULL REFERENCES content_revisions(id),
  created_at INTEGER NOT NULL,
  decided_at INTEGER NULL
);
CREATE INDEX idx_edit_proposals_chapter_status ON edit_proposals(chapter_id, status, created_at);
CREATE INDEX idx_edit_proposals_thread ON edit_proposals(thread_id);

CREATE TABLE revision_memories (
  revision_id TEXT PRIMARY KEY REFERENCES content_revisions(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  scenes_json TEXT NOT NULL DEFAULT '[]',
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE revision_chunks (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES content_revisions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  text TEXT NOT NULL,
  block_ids_json TEXT NOT NULL,
  token_estimate INTEGER NOT NULL CHECK (token_estimate >= 0),
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (revision_id, seq)
);
CREATE INDEX idx_revision_chunks_revision ON revision_chunks(revision_id);

CREATE TABLE embeddings (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('entity_version','relation','thread_version','timeline_event','revision_chunk','revision_memory','world_profile')),
  owner_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL CHECK (dim > 0),
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX uq_embeddings_owner ON embeddings(owner_kind, owner_id, model, COALESCE(branch_id, ''));
CREATE INDEX idx_embeddings_book_owner ON embeddings(book_id, owner_kind, model);
CREATE INDEX idx_embeddings_cache ON embeddings(model, content_hash, dim);

CREATE TABLE mention_links (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES content_revisions(id) ON DELETE CASCADE,
  block_id TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  mention_text TEXT NOT NULL,
  entity_id TEXT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  method TEXT NOT NULL CHECK (method IN ('alias_rule','embedding_similarity','llm_extraction','user')),
  status TEXT NOT NULL CHECK (status IN ('auto','pending','confirmed','rejected')),
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER NULL
);
CREATE INDEX idx_mention_links_chapter_rev ON mention_links(chapter_id, revision_id, status);
CREATE INDEX idx_mention_links_branch_entity ON mention_links(branch_id, entity_id);

CREATE TABLE recaps (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  upto_order_index INTEGER NOT NULL CHECK (upto_order_index >= 1),
  kind TEXT NOT NULL DEFAULT 'arc' CHECK (kind = 'arc'),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  inputs_hash TEXT NOT NULL,
  origin_run_id TEXT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (branch_id, upto_order_index, kind)
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('text_local','text_remote','embedding_local','embedding_remote','image_comfyui','image_remote','maintenance')),
  payload_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled','interrupted')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0,1)),
  progress_json TEXT NULL,
  error_json TEXT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER NULL,
  finished_at INTEGER NULL
);
CREATE INDEX idx_jobs_claim ON jobs(status, lane, priority, created_at);
CREATE INDEX idx_jobs_created ON jobs(created_at);

CREATE TABLE generation_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NULL REFERENCES jobs(id) ON DELETE SET NULL,
  book_id TEXT NULL,
  branch_id TEXT NULL,
  chapter_id TEXT NULL,
  revision_id TEXT NULL,
  task TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock','comfyui','typst','local')),
  model TEXT NULL,
  prompt_template TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  context_manifest_json TEXT NOT NULL DEFAULT '{}',
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled','interrupted')),
  partial_output TEXT NULL,
  output_json TEXT NULL,
  output_text TEXT NULL,
  usage_json TEXT NOT NULL DEFAULT '{}',
  validation_json TEXT NULL,
  error_json TEXT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER NULL,
  finished_at INTEGER NULL
);
CREATE INDEX idx_generation_runs_job ON generation_runs(job_id);
CREATE INDEX idx_generation_runs_book_task ON generation_runs(book_id, task, created_at);
CREATE INDEX idx_generation_runs_status ON generation_runs(status, created_at);

CREATE TABLE run_events (
  run_id TEXT NOT NULL REFERENCES generation_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE images (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  branch_id TEXT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cover_art','cover_final','scene_insert','entity_reference','upload')),
  chapter_id TEXT NULL,
  entity_id TEXT NULL,
  anchor_json TEXT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('openrouter','comfyui','typst','upload','mock')),
  model TEXT NULL,
  prompt TEXT NULL,
  negative_prompt TEXT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  file_path TEXT NULL,
  mime TEXT NULL,
  width INTEGER NULL,
  height INTEGER NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  job_id TEXT NULL,
  usage_json TEXT NULL,
  error_json TEXT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER NULL,
  archived_at INTEGER NULL
);
CREATE INDEX idx_images_book_kind_status ON images(book_id, kind, status);
CREATE INDEX idx_images_chapter ON images(chapter_id);
CREATE INDEX idx_images_branch ON images(branch_id);

CREATE TABLE cover_compositions (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  art_image_id TEXT NOT NULL REFERENCES images(id),
  title TEXT NOT NULL,
  subtitle TEXT NULL,
  author TEXT NULL,
  preset TEXT NOT NULL,
  layout_json TEXT NOT NULL,
  rendered_image_id TEXT NULL REFERENCES images(id),
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX uq_cover_compositions_active ON cover_compositions(book_id) WHERE is_active = 1;
CREATE INDEX idx_cover_compositions_book ON cover_compositions(book_id, created_at);

CREATE VIRTUAL TABLE fts_entities USING fts5(
  branch_id UNINDEXED,
  entity_id UNINDEXED,
  version_id UNINDEXED,
  name,
  aliases,
  summary,
  details_text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE fts_chunks USING fts5(
  revision_id UNINDEXED,
  chunk_id UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 2'
);
