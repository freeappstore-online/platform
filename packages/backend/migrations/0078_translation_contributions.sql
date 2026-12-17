-- Human text is published on explicit opt-in; reports never automatically remove it (#1056).
CREATE TABLE translation_contributions (
  id TEXT PRIMARY KEY,
  identity_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  contributor_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  supersedes TEXT UNIQUE REFERENCES translation_contributions(id),
  status TEXT NOT NULL CHECK(status IN ('published','withdrawn','superseded')),
  created_at INTEGER NOT NULL
);
-- Idempotency covers current publications; historical content may be restored as a new version.
CREATE UNIQUE INDEX translation_contributions_current_content ON translation_contributions(content_hash) WHERE status='published';
CREATE INDEX translation_contributions_author ON translation_contributions(contributor_id,id);
CREATE INDEX translation_contributions_live ON translation_contributions(status,id);
CREATE TABLE translation_contribution_events (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES translation_contributions(id),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('publish','withdraw','supersede','report')),
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX translation_contribution_events_version ON translation_contribution_events(version_id,created_at,id);
CREATE UNIQUE INDEX translation_contribution_report_once ON translation_contribution_events(version_id,actor_id) WHERE action='report';
-- Version text/credits are immutable; only the current visibility pointer may change.
CREATE TRIGGER translation_versions_immutable BEFORE UPDATE OF id,identity_hash,content_hash,contributor_id,payload,supersedes,created_at ON translation_contributions
BEGIN SELECT RAISE(ABORT,'immutable translation version'); END;
CREATE TRIGGER translation_events_immutable BEFORE UPDATE ON translation_contribution_events
BEGIN SELECT RAISE(ABORT,'immutable translation event'); END;
