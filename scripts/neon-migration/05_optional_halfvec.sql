-- 05_optional_halfvec.sql  (OPTIONAL, run later, not part of the move)
--
-- Stores the 768-dim institution embeddings as half-precision (halfvec),
-- which roughly halves canonical.institution_embeddings (~69 MB in the
-- 2026-07-12 audit, about 34 MB of it index) for negligible recall loss.
--
-- !! Needs a matching code change first: embeddingService.js and
--    hybridRetrieval.js cast query vectors with `$1::vector`. Change those
--    casts to `$1::halfvec` in the same deploy, or every similarity query
--    fails with "operator does not exist: halfvec <=> vector".
--
-- Migration 135 created idx_institution_embeddings_hnsw (vector_cosine_ops);
-- migration 080 may also have left institution_embeddings_ivfflat_cosine_idx.
-- Both are dropped and one halfvec HNSW index is rebuilt.

BEGIN;
DROP INDEX IF EXISTS canonical.idx_institution_embeddings_hnsw;
DROP INDEX IF EXISTS canonical.institution_embeddings_ivfflat_cosine_idx;
ALTER TABLE canonical.institution_embeddings
  ALTER COLUMN embedding TYPE halfvec(768) USING embedding::halfvec(768);
CREATE INDEX idx_institution_embeddings_hnsw
  ON canonical.institution_embeddings
  USING hnsw (embedding halfvec_cosine_ops);
COMMIT;
VACUUM (ANALYZE) canonical.institution_embeddings;
