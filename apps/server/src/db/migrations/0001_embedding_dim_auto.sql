-- Allow dim = 0 on book_embedding_settings to mean "dimension not pinned yet"
-- (auto-detected and pinned on the first successful embed). Previously dim > 0 was required,
-- which forced callers without an explicit dim to invent a value (breaking all embed jobs).
CREATE TABLE book_embedding_settings_new (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('ollama','openrouter','mock')),
  model TEXT NOT NULL,
  dim INTEGER NOT NULL DEFAULT 0 CHECK (dim >= 0),
  updated_at INTEGER NOT NULL
);

INSERT INTO book_embedding_settings_new (book_id, provider, model, dim, updated_at)
  SELECT book_id, provider, model, dim, updated_at FROM book_embedding_settings;

DROP TABLE book_embedding_settings;

ALTER TABLE book_embedding_settings_new RENAME TO book_embedding_settings;
