-- The app's order for its own jobs (#1000): claims take the highest priority first, then the oldest.
ALTER TABLE generation_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
DROP INDEX generation_jobs_claim;
CREATE INDEX generation_jobs_claim ON generation_jobs(app_id, status, priority DESC, created_at);
