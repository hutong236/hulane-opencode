import type Sqlite from 'better-sqlite3';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const BASE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'workbench_initial_schema',
    sql: `
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name TEXT NOT NULL,
  repo_root TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  CHECK(length(trim(name)) > 0)
);

CREATE TABLE requirements (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','reviewed','approved','archived')),
  current_version INTEGER NOT NULL DEFAULT 0 CHECK(current_version >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TABLE requirement_versions (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK(version >= 1),
  content_json TEXT NOT NULL CHECK(json_valid(content_json)),
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(requirement_id, version),
  CHECK(length(id) = 36)
);

CREATE TABLE requirement_diffs (
  id TEXT PRIMARY KEY NOT NULL,
  base_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  target_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  diff_json TEXT NOT NULL CHECK(json_valid(diff_json)),
  diff_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(base_version_id, target_version_id),
  CHECK(base_version_id != target_version_id),
  CHECK(length(id) = 36)
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  external_key TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','confirmed','queued','running','completed','failed','cancelled','needs_attention')),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, external_key),
  CHECK(length(id) = 36)
);

CREATE TABLE workflow_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  schema_json TEXT NOT NULL CHECK(json_valid(schema_json)),
  schema_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(name, version),
  CHECK(length(id) = 36)
);

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY NOT NULL,
  definition_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE RESTRICT,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','running','waiting_approval','succeeded','failed','cancelled','needs_attention')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TABLE workflow_steps (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','running','waiting_approval','succeeded','failed','cancelled','skipped')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(run_id, step_key),
  CHECK(length(id) = 36)
);

CREATE TABLE execution_events (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES workflow_steps(id) ON DELETE SET NULL,
  seq INTEGER NOT NULL CHECK(seq >= 1),
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  occurred_at TEXT NOT NULL,
  UNIQUE(run_id, seq),
  CHECK(length(id) = 36)
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE RESTRICT,
  step_id TEXT REFERENCES workflow_steps(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK(decision IN ('requested','approved','rejected','revoked')),
  actor TEXT NOT NULL,
  reason TEXT,
  evidence_sha TEXT,
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_versions_requirement ON requirement_versions(requirement_id, version);
CREATE INDEX ix_work_items_requirement ON work_items(requirement_version_id);
CREATE INDEX ix_work_items_project_status ON work_items(project_id, status);
CREATE INDEX ix_workflow_runs_work_item ON workflow_runs(work_item_id, status);
CREATE INDEX ix_workflow_steps_run_status ON workflow_steps(run_id, status);
CREATE INDEX ix_events_run_seq ON execution_events(run_id, seq);
CREATE INDEX ix_approvals_run ON approvals(run_id, created_at);
`,
  },
  {
    version: 2,
    name: 'project_remote_url',
    // NULL when the repository has no origin. Credentials are removed before a URL reaches this column.
    sql: `
ALTER TABLE projects ADD COLUMN remote_url TEXT;
`,
  },
  {
    version: 3,
    name: 'project_tags',
    // Reserved for the impact analysis of WB-007: what a project provides (capability) and what it depends on
    // (dependency). Unregistering a project deletes its tags with it. Nothing outside this package writes them yet.
    sql: `
CREATE TABLE project_tags (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('capability','dependency')),
  value TEXT NOT NULL COLLATE NOCASE CHECK(length(value) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, kind, value)
);

CREATE INDEX ix_project_tags_kind_value ON project_tags(kind, value);
`,
  },
  {
    version: 4,
    name: 'requirement_version_authors_and_immutability',
    sql: `
ALTER TABLE requirement_versions ADD COLUMN actor TEXT NOT NULL DEFAULT 'system';
ALTER TABLE requirement_versions ADD COLUMN summary TEXT NOT NULL DEFAULT '';

CREATE TRIGGER requirement_versions_no_update
BEFORE UPDATE ON requirement_versions
BEGIN
  SELECT RAISE(ABORT, 'requirement_versions rows are immutable');
END;

CREATE TRIGGER requirement_versions_no_delete
BEFORE DELETE ON requirement_versions
BEGIN
  SELECT RAISE(ABORT, 'requirement_versions rows are immutable');
END;
`,
  },
  {
    version: 5,
    name: 'opencode_servers',
    // One OpenCode server per registered project at a time: the one the Workbench started, or one it attached to. A
    // project keeps one row, replaced by its next server. No password is stored here: it lives in the memory of the
    // Workbench process that started or attached to the server.
    sql: `
CREATE TABLE opencode_servers (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('managed','attached')),
  directory TEXT NOT NULL,
  base_url TEXT,
  pid INTEGER CHECK(pid IS NULL OR pid > 0),
  pid_started TEXT,
  owner_pid INTEGER CHECK(owner_pid IS NULL OR owner_pid > 0),
  version TEXT,
  state TEXT NOT NULL CHECK(state IN (
    'running','stopped','exited','orphaned','detached','unavailable','timeout','unauthorized','incompatible_version','replaced',
    'not_installed','directory_unavailable','pid_mismatch','readonly_agent','refused','protocol'
  )),
  readonly_agent INTEGER NOT NULL CHECK(readonly_agent IN (0,1)),
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  -- A start that failed has no address and no version to report; a running server has both.
  CHECK(state != 'running' OR (base_url IS NOT NULL AND version IS NOT NULL))
);
`,
  },
  {
    version: 6,
    name: 'opencode_sessions',
    // The sessions the Workbench gave a project, by the id the OpenCode server gave them. The server is where a
    // session lives and where it is found again after a restart; this is what the Workbench still knows of a
    // project's sessions while no server is running. `on_server` says whether the server listed it last time.
    sql: `
CREATE TABLE opencode_sessions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK(length(session_id) BETWEEN 4 AND 128),
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  on_server INTEGER NOT NULL DEFAULT 1 CHECK(on_server IN (0,1)),
  PRIMARY KEY(project_id, session_id)
);
`,
  },
  {
    version: 7,
    name: 'impact_analysis',
    // WB-007: what a requirement version may affect. `project_interfaces` holds the API path patterns a project
    // exposes (the 接口契约/路径摘要 the static rules match against). One analysis row per requirement version —
    // versions are immutable, so a re-analysis of the same version reads the stored row and edits its candidates.
    // Candidates are the per-project outcomes; `pending` is unreviewed and must never trigger execution.
    sql: `
CREATE TABLE project_interfaces (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL COLLATE NOCASE CHECK(length(path) BETWEEN 2 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 500),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, path),
  CHECK(length(id) = 36)
);

CREATE INDEX ix_project_interfaces_project ON project_interfaces(project_id, path);

CREATE TABLE impact_analyses (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  requirement_version_id TEXT NOT NULL UNIQUE REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_impact_analyses_requirement ON impact_analyses(requirement_id, created_at);

CREATE TABLE impact_candidates (
  id TEXT PRIMARY KEY NOT NULL,
  analysis_id TEXT NOT NULL REFERENCES impact_analyses(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('rule','ai','manual')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reasons_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(reasons_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(analysis_id, project_id),
  CHECK(length(id) = 36)
);

CREATE INDEX ix_impact_candidates_analysis ON impact_candidates(analysis_id, status);
`,
  },
  {
    version: 8,
    name: 'requirement_subtasks',
    // WB-008: a requirement version's impact analysis splits into per-project subtasks. Every subtask is bound to
    // one immutable requirement version (`requirement_version_id` plus the version's `content_sha256`, kept beside
    // it so a row alone proves what it was written against) and to the analysis whose approved candidate it came
    // from — unapproved candidates never become tasks. `draft` is editable and invisible to any runner; only a
    // recorded dispatch moves tasks to `confirmed`, and only a confirmed task may be queued. A dispatch is the
    // idempotency unit: its key replays to the same stored result without generating anything twice.
    sql: `
CREATE TABLE requirement_subtasks (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  version_sha256 TEXT NOT NULL CHECK(length(version_sha256) = 64),
  analysis_id TEXT NOT NULL REFERENCES impact_analyses(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  objective TEXT NOT NULL CHECK(length(objective) BETWEEN 1 AND 2000),
  boundary TEXT NOT NULL DEFAULT '' CHECK(length(boundary) <= 2000),
  input_contract TEXT NOT NULL DEFAULT '' CHECK(length(input_contract) <= 2000),
  output_contract TEXT NOT NULL DEFAULT '' CHECK(length(output_contract) <= 2000),
  acceptance_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(acceptance_json)),
  execution_order INTEGER NOT NULL DEFAULT 0 CHECK(execution_order >= 0),
  risk TEXT NOT NULL DEFAULT '' CHECK(length(risk) <= 1000),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','confirmed','queued')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(requirement_version_id, project_id),
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_subtasks_requirement ON requirement_subtasks(requirement_id, status);
CREATE INDEX ix_requirement_subtasks_version ON requirement_subtasks(requirement_version_id, execution_order);

CREATE TABLE requirement_subtask_dependencies (
  subtask_id TEXT NOT NULL REFERENCES requirement_subtasks(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES requirement_subtasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subtask_id, depends_on_id),
  CHECK(subtask_id <> depends_on_id)
);

CREATE TABLE requirement_subtask_events (
  id TEXT PRIMARY KEY NOT NULL,
  subtask_id TEXT NOT NULL REFERENCES requirement_subtasks(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN
    ('created','updated','confirmed','queued','deleted','dependency_added','dependency_removed')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_subtask_events_subtask ON requirement_subtask_events(subtask_id, created_at);

CREATE TABLE requirement_dispatches (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  dispatch_key TEXT NOT NULL CHECK(length(dispatch_key) BETWEEN 8 AND 128),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  UNIQUE(requirement_version_id, dispatch_key),
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_dispatches_requirement ON requirement_dispatches(requirement_id, created_at);

CREATE TABLE requirement_dispatch_subtasks (
  dispatch_id TEXT NOT NULL REFERENCES requirement_dispatches(id) ON DELETE CASCADE,
  subtask_id TEXT NOT NULL REFERENCES requirement_subtasks(id) ON DELETE CASCADE,
  PRIMARY KEY (dispatch_id, subtask_id)
);
`,
  },
  {
    version: 9,
    name: 'work_item_sync',
    // WB-009: a global requirement links to the Hulane REQ/BUG work items that already live in each repository.
    // `requirement_work_item_links` is the workbench-side anchor, one per project and requirement version, with the
    // idempotency key that keeps a retried or restarted sync from creating anything twice. (The scaffold's own
    // `work_items` table is the later execution domain and is not touched here.) `external_work_item_refs` mirrors
    // what the Hulane side holds — its local id, the GitHub Issue it flushed to, and the external revision the next
    // read is compared against (CAS): a mismatch is a conflict, never a silent success. `requirement_link_events`
    // keeps the audit trail. The external state itself is written only by hulane's own tools, never by us.
    sql: `
CREATE TABLE requirement_work_item_links (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  version_sha256 TEXT NOT NULL CHECK(length(version_sha256) = 64),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  subtask_id TEXT REFERENCES requirement_subtasks(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 128),
  status TEXT NOT NULL DEFAULT 'linked' CHECK(status IN ('pending_local','synced','conflict')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(requirement_version_id, project_id),
  UNIQUE(idempotency_key),
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_work_item_links_requirement ON requirement_work_item_links(requirement_id, status);

CREATE TABLE external_work_item_refs (
  id TEXT PRIMARY KEY NOT NULL,
  work_item_id TEXT NOT NULL UNIQUE REFERENCES requirement_work_item_links(id) ON DELETE CASCADE,
  hulane_work_item_id TEXT NOT NULL CHECK(hulane_work_item_id GLOB 'REQ-*' OR hulane_work_item_id GLOB 'BUG-*'),
  github_issue_url TEXT CHECK(github_issue_url IS NULL OR (github_issue_url LIKE 'https://github.com/%' AND length(github_issue_url) <= 300)),
  github_issue_number INTEGER CHECK(github_issue_number IS NULL OR github_issue_number >= 1),
  issue_pending INTEGER NOT NULL DEFAULT 1 CHECK(issue_pending IN (0,1)),
  external_status TEXT NOT NULL DEFAULT '' CHECK(length(external_status) <= 60),
  external_revision INTEGER NOT NULL DEFAULT 0 CHECK(external_revision >= 0),
  last_synced_at TEXT,
  last_verified_at TEXT,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TABLE requirement_link_events (
  id TEXT PRIMARY KEY NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES requirement_work_item_links(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN
    ('linked','pending','flush_synced','verified','conflict','conflict_resolved','unlinked')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_requirement_link_events_item ON requirement_link_events(work_item_id, created_at);
`,
  },
  {
    version: 10,
    name: 'job_queue',
    // WB-012: durable jobs a standalone Worker owns, independent of any HTTP request. Enqueue is idempotent by
    // key — a retried submission lands on the stored job. Claiming is one guarded transaction: a due job moves to
    // `running` under a lease (worker id + deadline) and its attempt row opens the audit; two workers cannot hold
    // the same job, and a second running job of one project is never handed out (per-project write mutex). A
    // failure goes back to `pending` behind a bounded backoff while attempts remain, otherwise `failed`; a lease
    // that dies is reclaimed with its own `lease_expired` audit outcome, and a job that ran out of budget that
    // way becomes `needs_attention` — never a silent success. Cancellation of a running job is a request the
    // worker acknowledges; an expired lease with a pending cancellation stops as `needs_attention`.
    sql: `
CREATE TABLE jobs (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 100),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  opencode_session_id TEXT,
  workflow_run_id TEXT REFERENCES workflow_runs(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 128),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
    ('pending','running','waiting_approval','succeeded','failed','cancelled','needs_attention')),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 20),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  error TEXT,
  next_run_at TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  cancellation_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancellation_requested IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(idempotency_key),
  CHECK(length(id) = 36),
  CHECK((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

CREATE INDEX ix_jobs_due ON jobs(state, next_run_at);
CREATE INDEX ix_jobs_project ON jobs(project_id, state);
CREATE INDEX ix_jobs_lease ON jobs(lease_expires_at) WHERE lease_expires_at IS NOT NULL;

CREATE TABLE job_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL CHECK(length(worker_id) BETWEEN 1 AND 100),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT CHECK(outcome IS NULL OR outcome IN ('succeeded','failed','lease_expired','cancelled')),
  error TEXT,
  CHECK(length(id) = 36),
  CHECK((finished_at IS NULL) = (outcome IS NULL))
);

CREATE INDEX ix_job_attempts_job ON job_attempts(job_id, started_at);
`,
  },
  {
    version: 11,
    name: 'workflow_engine',
    // WB-013: the workflow engine's extras over the scaffold tables. A run freezes its definition at start —
    // `frozen_json` with the checksum the definition row also carries — so editing a template can only ever
    // produce a new version, never rewrite a started run. Steps carry their DAG (`depends_on_json`), the kind's
    // timeout, the output of a finished step, and why a condition step was skipped; the audit stays in
    // `execution_events`, the decisions in `approvals`, both scaffold tables this migration leaves alone.
    sql: `
ALTER TABLE workflow_runs ADD COLUMN frozen_json TEXT CHECK(frozen_json IS NULL OR json_valid(frozen_json));
ALTER TABLE workflow_runs ADD COLUMN frozen_sha256 TEXT CHECK(frozen_sha256 IS NULL OR length(frozen_sha256) = 64);

ALTER TABLE workflow_steps ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(depends_on_json));
ALTER TABLE workflow_steps ADD COLUMN timeout_ms INTEGER CHECK(timeout_ms IS NULL OR timeout_ms BETWEEN 1000 AND 1800000);
ALTER TABLE workflow_steps ADD COLUMN output_json TEXT CHECK(output_json IS NULL OR json_valid(output_json));
ALTER TABLE workflow_steps ADD COLUMN error TEXT CHECK(error IS NULL OR length(error) <= 2000);
ALTER TABLE workflow_steps ADD COLUMN skip_reason TEXT CHECK(skip_reason IS NULL OR length(skip_reason) <= 500);
`,
  },
  {
    version: 12,
    name: 'execution_event_streams',
    // WB-014: the execution event table becomes the one stream store. A stream is one run's walk or one job's
    // attempt history; `seq` is allocated per stream under BEGIN IMMEDIATE, so it is strictly increasing and
    // without gaps — the cursor an SSE reader resumes from. `job_id` opens the table to the standalone Worker's
    // jobs (which have no run), `project_id` (backfilled from the run's work item on this very migration) is the
    // catalog key the /runs page filters by. Every existing row moves over unchanged; nothing is rewritten.
    sql: `
CREATE TABLE execution_events_streams (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES workflow_steps(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK(seq >= 1),
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  occurred_at TEXT NOT NULL,
  UNIQUE(run_id, seq),
  CHECK(length(id) = 36),
  CHECK(run_id IS NOT NULL OR job_id IS NOT NULL)
);

INSERT INTO execution_events_streams(id, run_id, step_id, job_id, project_id, seq, source, event_type, payload_json, occurred_at)
  SELECT e.id, e.run_id, e.step_id, NULL, w.project_id, e.seq, e.source, e.event_type, e.payload_json, e.occurred_at
  FROM execution_events e
  LEFT JOIN workflow_runs r ON r.id = e.run_id
  LEFT JOIN work_items w ON w.id = r.work_item_id;

DROP TABLE execution_events;
ALTER TABLE execution_events_streams RENAME TO execution_events;

CREATE INDEX ix_events_run_seq ON execution_events(run_id, seq);
CREATE UNIQUE INDEX ux_events_job_seq ON execution_events(job_id, seq) WHERE job_id IS NOT NULL AND run_id IS NULL;
CREATE INDEX ix_events_project_time ON execution_events(project_id, occurred_at);
`,
  },
  {
    version: 13,
    name: 'approval_center',
    // WB-015: the human approval center. Every approvals row learns where it came from (`source`: the workflow
    // engine writes `web`, rows older than this migration read the `legacy` default and never expire, hulane
    // tickets stay read-only in their own store and never become rows here), what kind of gate it guards, and
    // the scope it was frozen to: the repository/branch/PR head the decision would act on and the run's frozen
    // checksum — a decision is only valid while the run still matches what was frozen when the gate asked. A
    // verified decision (hulane-control's GitHub-comment check, never a bare actor string) lands `verified_by`
    // plus the receipt bytes in `verification_json`, with the audit event's `seq` beside it. `expires_at` opens
    // the requested rows to the reaper; the partial index is the scan the reaper runs.
    sql: `
ALTER TABLE approvals ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy'
  CHECK(source IN ('web','legacy','ticket','mcp'));
ALTER TABLE approvals ADD COLUMN gate_kind TEXT
  CHECK(gate_kind IS NULL OR length(gate_kind) BETWEEN 1 AND 100);
ALTER TABLE approvals ADD COLUMN target_repository TEXT
  CHECK(target_repository IS NULL OR length(target_repository) BETWEEN 3 AND 300);
ALTER TABLE approvals ADD COLUMN target_branch TEXT
  CHECK(target_branch IS NULL OR length(target_branch) BETWEEN 1 AND 300);
ALTER TABLE approvals ADD COLUMN target_pr_sha TEXT
  CHECK(target_pr_sha IS NULL OR length(target_pr_sha) = 40);
ALTER TABLE approvals ADD COLUMN bound_frozen_sha256 TEXT
  CHECK(bound_frozen_sha256 IS NULL OR length(bound_frozen_sha256) = 64);
ALTER TABLE approvals ADD COLUMN external_work_item_id TEXT
  CHECK(external_work_item_id IS NULL OR (length(external_work_item_id) BETWEEN 2 AND 100
    AND (external_work_item_id GLOB 'REQ-*' OR external_work_item_id GLOB 'BUG-*')));
ALTER TABLE approvals ADD COLUMN external_issue_number INTEGER
  CHECK(external_issue_number IS NULL OR external_issue_number >= 1);
ALTER TABLE approvals ADD COLUMN evidence_event_seq INTEGER
  CHECK(evidence_event_seq IS NULL OR evidence_event_seq >= 1);
ALTER TABLE approvals ADD COLUMN verified_by TEXT
  CHECK(verified_by IS NULL OR length(verified_by) BETWEEN 1 AND 100);
ALTER TABLE approvals ADD COLUMN verification_json TEXT
  CHECK(verification_json IS NULL OR json_valid(verification_json));
ALTER TABLE approvals ADD COLUMN expires_at TEXT
  CHECK(expires_at IS NULL OR expires_at GLOB '????-??-??T??:??:??.???*');

CREATE INDEX ix_approvals_open ON approvals(decision, expires_at) WHERE decision = 'requested';
`,
  },
  {
    version: 14,
    name: 'cross_project_task_dag',
    // WB-016: the handover layer of the cross-project task DAG. An edge says one execution work item must not
    // finish before another does — across projects, unlike the WB-008 subtask dependencies that stay inside one
    // requirement version. Both endpoints are `work_items` rows: the depended-on side is RESTRICTed (a task
    // others wait on is never deleted under them), the depending side cascades with its audit. The edges are
    // declarative in this batch — the queue and the workflow engine do not read them yet; the graph endpoint
    // and the write-time cycle check do. Purely additive: no ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE work_item_dependencies (
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(work_item_id, depends_on_id),
  CHECK(work_item_id <> depends_on_id)
);

CREATE INDEX ix_work_item_dependencies_depends_on ON work_item_dependencies(depends_on_id);

CREATE TABLE work_item_dependency_events (
  id TEXT PRIMARY KEY NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN ('dependency_added','dependency_removed')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_work_item_dependency_events_item ON work_item_dependency_events(work_item_id, created_at);
`,
  },
  {
    version: 15,
    name: 'work_item_workspaces',
    // WB-017: the workspace mapping of an execution work item — which repository root, which git worktree,
    // which branch, which base/head, which OpenCode session. The workbench never invents the naming and never
    // writes Hulane's own state: the branch (`hulane/<id>`) and the path (`<control dir>/worktrees/<id>`) are
    // recorded verbatim from what the `hulane_worktree_create` capability returned, and the rows exist so every
    // prepare, check, bind and removal is auditable against reality. RESTRICT, not CASCADE: a project or work
    // item that still has workspace rows is not deletable, so a deleted row can never orphan a worktree on disk.
    // At most one active (non-removed) workspace per work item; a removed row is history and never blocks a
    // retry. `dirty` and `last_checked_at` say what the last honest check saw — checks fail closed, the
    // workbench never silently repairs a workspace. Purely additive: no ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE work_item_workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE RESTRICT,
  hulane_work_item_id TEXT NOT NULL
    CHECK(hulane_work_item_id GLOB 'REQ-*' OR hulane_work_item_id GLOB 'BUG-*'),
  repo_root TEXT NOT NULL,
  worktree_path TEXT,
  branch TEXT,
  base_sha TEXT CHECK(base_sha IS NULL OR length(base_sha) = 40),
  head_sha TEXT CHECK(head_sha IS NULL OR length(head_sha) = 40),
  opencode_session_id TEXT CHECK(opencode_session_id IS NULL OR length(opencode_session_id) BETWEEN 4 AND 128),
  state TEXT NOT NULL DEFAULT 'preparing'
    CHECK(state IN ('preparing','ready','in_use','needs_attention','removed')),
  dirty INTEGER NOT NULL DEFAULT 0 CHECK(dirty IN (0,1)),
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  -- A workspace the system would execute in (ready / in_use) has Hulane's own naming recorded verbatim.
  CHECK(state NOT IN ('ready','in_use') OR (worktree_path IS NOT NULL AND branch IS NOT NULL
    AND base_sha IS NOT NULL AND head_sha IS NOT NULL))
);

-- At most one active workspace per execution work item: removed rows are history and never block a retry.
CREATE UNIQUE INDEX ux_work_item_workspaces_active ON work_item_workspaces(work_item_id) WHERE state != 'removed';
-- A worktree path names one live workspace at a time; a removed row's path is a historical record only.
CREATE UNIQUE INDEX ux_work_item_workspaces_path ON work_item_workspaces(worktree_path)
  WHERE worktree_path IS NOT NULL AND state != 'removed';
CREATE INDEX ix_work_item_workspaces_project ON work_item_workspaces(project_id, state);

CREATE TABLE work_item_workspace_events (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES work_item_workspaces(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN
    ('prepare_started','prepared','check_passed','check_failed','bound','released','marked_dirty',
     'cleanup_requested','cleanup_refused','removed','rejected')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_work_item_workspace_events_workspace ON work_item_workspace_events(workspace_id, created_at);
`,
  },
  {
    version: 16,
    name: 'cross_project_scheduler',
    // WB-018: the cross-project scheduler's durable state layer. `scheduler_tasks` is the scheduling overlay of
    // one execution work item — at most one row per work item (UNIQUE), never a second queue: dispatch is a
    // decision (dependency snapshot satisfied + global quota + per-project write mutex) that binds an existing
    // workflow run and its queue advance job inside the deciding transaction. The dependency edge set is frozen
    // at submission (`dag_snapshot_json` + its sha256): runtime graph edits never move an already-submitted
    // task, and a tampered or cyclic snapshot refuses dispatch with a human-readable reason instead of faking
    // satisfaction. Eight states carry the truth; a blocked row always names its reason. Two-phase cancellation
    // rides the job queue's own request/acknowledge semantics (`last_dispatched_at` non-null implies the bound
    // advance job exists). Purely additive: no ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE scheduler_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  work_item_id TEXT NOT NULL UNIQUE REFERENCES work_items(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  dag_snapshot_json TEXT NOT NULL CHECK(json_valid(dag_snapshot_json)),
  dag_snapshot_sha256 TEXT NOT NULL CHECK(length(dag_snapshot_sha256) = 64),
  workflow_run_id TEXT REFERENCES workflow_runs(id) ON DELETE RESTRICT,
  execution_job_id TEXT REFERENCES jobs(id) ON DELETE RESTRICT,
  priority INTEGER NOT NULL DEFAULT 0 CHECK(priority BETWEEN -100 AND 100),
  state TEXT NOT NULL DEFAULT 'runnable' CHECK(state IN (
    'runnable','blocked','waiting_approval','running','failed','paused','cancelled','completed')),
  blocked_reason TEXT CHECK(blocked_reason IS NULL OR length(blocked_reason) BETWEEN 1 AND 2000),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
  last_dispatched_at TEXT,
  settled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  -- A dispatch instant is only real when its bound execution job exists.
  CHECK(last_dispatched_at IS NULL OR execution_job_id IS NOT NULL),
  -- A blocked row always says why; any other state carries no stale reason.
  CHECK((state = 'blocked') = (blocked_reason IS NOT NULL))
);

CREATE INDEX ix_scheduler_tasks_round ON scheduler_tasks(state, priority, last_dispatched_at);
CREATE INDEX ix_scheduler_tasks_project ON scheduler_tasks(project_id, state);

CREATE TABLE scheduler_task_events (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES scheduler_tasks(id) ON DELETE CASCADE,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN
    ('submitted','blocked','unblocked','dispatched','execution_bound','failed','downstream_blocked',
     'paused','resumed','cancelled','retried','completed')),
  reason TEXT CHECK(reason IS NULL OR length(reason) BETWEEN 1 AND 2000),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_scheduler_task_events_task ON scheduler_task_events(task_id, created_at);
`,
  },
  {
    version: 17,
    name: 'crash_recovery',
    // WB-019: the recovery channel's operation log. One `recovery_operations` row per recovery finding — the
    // frozen local facts, the (read-only) external facts, the classification the frozen payload alone decides,
    // and the disposal history appended in place. At most one open finding per target is enforced inside the
    // repository's BEGIN IMMEDIATE transaction, not by a UNIQUE index: the target columns are individually
    // nullable (a step target is a run id + step key, a job target a job id, …), and SQLite unique indexes do
    // not deduplicate across NULLs. `revision` is the CAS a human disposition must match — a lost race is a
    // conflict, never a silent overwrite. Purely additive: no ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE recovery_operations (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK(scope IN
    ('job','workflow_run','workflow_step','scheduler_task','workspace','work_item_link')),
  run_id TEXT REFERENCES workflow_runs(id) ON DELETE RESTRICT,
  step_key TEXT CHECK(step_key IS NULL OR length(step_key) BETWEEN 1 AND 64),
  job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES scheduler_tasks(id) ON DELETE SET NULL,
  workspace_id TEXT REFERENCES work_item_workspaces(id) ON DELETE SET NULL,
  work_item_link_id TEXT,
  finding_json TEXT NOT NULL CHECK(json_valid(finding_json)),
  classification TEXT NOT NULL CHECK(classification IN
    ('deterministic_replay','reconciled','needs_attention')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
  resolution TEXT CHECK(resolution IS NULL OR resolution IN
    ('retried','skipped','confirmed_external','repaired_local')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  -- A resolved row names the decision it was resolved with; open and dismissed rows carry none.
  CHECK((status = 'resolved') = (resolution IS NOT NULL))
);

CREATE INDEX ix_recovery_operations_status_project ON recovery_operations(status, project_id);
`,
  },
  {
    version: 18,
    name: 'test_runs',
    // WB-023: the integration test runner's durable results. One `test_runs` row per suite run, frozen at start:
    // the immutable suite snapshot (`suite_json` + its sha256), the workbench code commit SHA, the contract
    // sha256 and the per-service schema versions pin the exact code version every result can be traced to. The
    // runner executes in-process (D3); `transport` reserves the compose mode without behavior attached. At most
    // one running row per suite (partial UNIQUE index) — a second start is a 409, never a silent second run. The
    // per-case rows keep the service attribution and the failure reason; a failed case must name its error.
    // Purely additive: no ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE test_runs (
  id TEXT PRIMARY KEY NOT NULL,
  suite_id TEXT NOT NULL,
  suite_version INTEGER NOT NULL CHECK(suite_version >= 1),
  suite_json TEXT NOT NULL CHECK(json_valid(suite_json)),
  suite_sha256 TEXT NOT NULL CHECK(length(suite_sha256) = 64),
  code_commit_sha TEXT NOT NULL CHECK(length(code_commit_sha) = 40),
  contract_sha256 TEXT CHECK(contract_sha256 IS NULL OR length(contract_sha256) = 64),
  transport TEXT NOT NULL CHECK(transport IN ('in-process','compose')),
  environment_id TEXT,
  services_json TEXT NOT NULL CHECK(json_valid(services_json)),
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','succeeded','failed','error')),
  total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0),
  passed INTEGER NOT NULL DEFAULT 0 CHECK(passed >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK(failed >= 0),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped >= 0),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  report_dir TEXT,
  report_json_sha256 TEXT CHECK(report_json_sha256 IS NULL OR length(report_json_sha256) = 64),
  report_junit_sha256 TEXT CHECK(report_junit_sha256 IS NULL OR length(report_junit_sha256) = 64),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36),
  -- A running row has not finished; a finished row carries its finish time.
  CHECK((status = 'running') = (finished_at IS NULL))
);

-- At most one running run per suite: the runner refuses a second start with a 409 instead of racing.
CREATE UNIQUE INDEX ux_test_runs_active ON test_runs(suite_id) WHERE status = 'running';
CREATE INDEX ix_test_runs_started ON test_runs(suite_id, started_at);

CREATE TABLE test_run_cases (
  run_id TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  service TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('passed','failed','skipped')),
  error TEXT,
  detail_json TEXT CHECK(detail_json IS NULL OR json_valid(detail_json)),
  duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms >= 0),
  started_at TEXT,
  UNIQUE(run_id, case_id),
  -- A failed case must name why; a passed or skipped one carries no error.
  CHECK((status = 'failed') = (error IS NOT NULL))
);

CREATE INDEX ix_test_run_cases_run ON test_run_cases(run_id, case_id);
`,
  },
  {
    version: 19,
    name: 'requirement_acceptance',
    // WB-024: the requirement-level acceptance domain — an audit layer beside the requirements state machine,
    // never a replacement for it (D4: requirements.status is not touched here). One terminal decision per
    // requirement version (UNIQUE, D2): re-opening a decision means producing a new version, never editing the
    // row. Every record carries the version's content sha256 so a decision alone proves what was accepted or
    // rejected, and the decision-time report is frozen as an immutable snapshot (report_json + its sha256 +
    // the per-invariant verdicts) with the no-update/no-delete triggers of the requirement_versions precedent.
    // `reason` must be present exactly when the decision is a rejection (the recovery_operations style). The
    // record's `revision` is the house CAS column; no UPDATE path exists in this migration — the row is final
    // by ruling D2, so it is reserved, not used. `requirement_acceptance_events` appends the audit trail
    // (decision, rework requested, rework linked to the new draft version). Purely additive: no ALTER, no
    // rebuild, no backfill.
    sql: `
CREATE TABLE requirement_acceptance_reports (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  version_sha256 TEXT NOT NULL CHECK(length(version_sha256) = 64),
  report_json TEXT NOT NULL CHECK(json_valid(report_json)),
  report_sha256 TEXT NOT NULL CHECK(length(report_sha256) = 64),
  invariants_json TEXT NOT NULL CHECK(json_valid(invariants_json)),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TRIGGER requirement_acceptance_reports_no_update
BEFORE UPDATE ON requirement_acceptance_reports
BEGIN
  SELECT RAISE(ABORT, 'requirement_acceptance_reports rows are immutable');
END;

CREATE TRIGGER requirement_acceptance_reports_no_delete
BEFORE DELETE ON requirement_acceptance_reports
BEGIN
  SELECT RAISE(ABORT, 'requirement_acceptance_reports rows are immutable');
END;

CREATE TABLE requirement_acceptance_records (
  id TEXT PRIMARY KEY NOT NULL,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  requirement_version_id TEXT NOT NULL REFERENCES requirement_versions(id) ON DELETE RESTRICT,
  version_sha256 TEXT NOT NULL CHECK(length(version_sha256) = 64),
  decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')),
  reason TEXT CHECK((decision = 'rejected') = (reason IS NOT NULL)),
  report_id TEXT NOT NULL REFERENCES requirement_acceptance_reports(id) ON DELETE RESTRICT,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  UNIQUE(requirement_version_id),
  CHECK(length(id) = 36)
);

CREATE TABLE requirement_acceptance_events (
  id TEXT PRIMARY KEY NOT NULL,
  record_id TEXT NOT NULL REFERENCES requirement_acceptance_records(id) ON DELETE RESTRICT,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  action TEXT NOT NULL CHECK(action IN ('accepted','rejected','rework_requested','rework_linked')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_acceptance_records_requirement ON requirement_acceptance_records(requirement_id, created_at);
CREATE INDEX ix_acceptance_reports_requirement ON requirement_acceptance_reports(requirement_id, created_at);
CREATE INDEX ix_acceptance_events_record ON requirement_acceptance_events(record_id, created_at);
`,
  },
  {
    version: 20,
    name: 'workflow_designer',
    // WB-027 CP1: the workflow designer's draft/publish split. The engine's invariants stay untouched —
    // `workflow_definitions` and `workflow_runs` gain no column and no UPDATE path; a started run's frozen
    // bytes are as unreadable to this domain as to every other. Three purely additive tables:
    // `workflow_drafts` holds unpublished documents (a draft save never lands a definition row), carrying the
    // house CAS `revision`; `workflow_published` is the single current-version pointer per workflow name —
    // publish moves it, rollback moves it back, and neither ever writes a definition row; and
    // `workflow_publish_events` is the append-only audit of the whole chain (draft saves, publishes,
    // rollbacks, imports, exports), kept immutable with the requirement_acceptance_reports trigger
    // precedent. A draft's `project_id` is optional and exists only to seed publish-time environment
    // discovery (the D2 ruling); it implies no per-project namespace. No ALTER, no rebuild, no backfill.
    sql: `
CREATE TABLE workflow_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE INDEX ix_workflow_drafts_name ON workflow_drafts(name, updated_at);

CREATE TABLE workflow_published (
  name TEXT PRIMARY KEY NOT NULL,
  definition_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE RESTRICT,
  published_at TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100)
);

CREATE TABLE workflow_publish_events (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('draft_saved','published','rolled_back','imported','exported')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TRIGGER workflow_publish_events_no_update
BEFORE UPDATE ON workflow_publish_events
BEGIN
  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');
END;

CREATE TRIGGER workflow_publish_events_no_delete
BEFORE DELETE ON workflow_publish_events
BEGIN
  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');
END;

CREATE INDEX ix_workflow_publish_events_name ON workflow_publish_events(name, created_at);
`,
  },
  {
    version: 21,
    name: 'workflow_publish_draft_deleted',
    // REQ-40 (WB-027 CARRYOVER #5, Issue #160): draft deletion joins the audit. The event table's action
    // CHECK enum gains 'draft_deleted', and SQLite offers no way to widen a CHECK in place — the ruling of
    // the no-in-place-ALTER precedent (REQ-27 D6) — so this is the migration-12-style rebuild: a new table
    // with the identical column shape plus the widened enum, a column-for-column copy of every row (no
    // transformation, the history keeps its bytes), the old table dropped, the new one renamed into its
    // place. DROP TABLE takes the two immutability triggers with the old table and RENAME carries none, so
    // both triggers are recreated verbatim after the RENAME — missing them would silently weaken the audit
    // instead of failing loudly, which is exactly what the upgrade test asserts against. The name is
    // unchanged, so EXPECTED_TABLES stays as it was; the table is a leaf (nothing REFERENCES it), so no
    // foreign key follows the rebuild.
    sql: `
CREATE TABLE workflow_publish_events_new (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('draft_saved','published','rolled_back','imported','exported','draft_deleted')),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

INSERT INTO workflow_publish_events_new(id, name, action, detail_json, actor, created_at)
  SELECT id, name, action, detail_json, actor, created_at FROM workflow_publish_events;

DROP TABLE workflow_publish_events;
ALTER TABLE workflow_publish_events_new RENAME TO workflow_publish_events;

CREATE TRIGGER workflow_publish_events_no_update
BEFORE UPDATE ON workflow_publish_events
BEGIN
  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');
END;

CREATE TRIGGER workflow_publish_events_no_delete
BEFORE DELETE ON workflow_publish_events
BEGIN
  SELECT RAISE(ABORT, 'workflow_publish_events rows are immutable');
END;

CREATE INDEX ix_workflow_publish_events_name ON workflow_publish_events(name, created_at);
`,
  },
  {
    version: 22,
    name: 'config_write_audit',
    // REQ-41 (docs/06 U6 closure, Issue #161): the configuration write audit. The save and restore engines
    // of the controlled configuration write surface leave one append-only row here per guard-chain refusal
    // and per success: the offline fingerprint of the content the write would have landed (the exact
    // serialization hash for a save refusal, the read backup's bytes for a restore one — no disk touched on
    // a refusal), the fixed refusal reason (present exactly when the result is 'refused', the migration-19
    // shape), and the bare backup file name whenever the write created one. Purely additive: no ALTER, no
    // rebuild, no backfill, and the requirement_acceptance_reports no-update/no-delete trigger precedent
    // keeps every row final once landed. The scope enum is decided once — 'project' is the only value the
    // current writer produces (it writes registered projects' opencode.json; a global write surface does
    // not exist in api/src, so global simply has no events yet) — so a future global writer never pays a
    // workflow_publish_events-style rebuild for a widened enum.
    sql: `
CREATE TABLE config_write_events (
  id TEXT PRIMARY KEY NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('project','global')),
  operation TEXT NOT NULL CHECK(operation IN ('save','restore')),
  result TEXT NOT NULL CHECK(result IN ('succeeded','refused')),
  reason TEXT CHECK((result = 'refused') = (reason IS NOT NULL)),
  content_sha256 TEXT NOT NULL,
  backup_file TEXT,
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  CHECK(length(id) = 36)
);

CREATE TRIGGER config_write_events_no_update
BEFORE UPDATE ON config_write_events
BEGIN
  SELECT RAISE(ABORT, 'config_write_events rows are immutable');
END;

CREATE TRIGGER config_write_events_no_delete
BEFORE DELETE ON config_write_events
BEGIN
  SELECT RAISE(ABORT, 'config_write_events rows are immutable');
END;

CREATE INDEX ix_config_write_events_scope ON config_write_events(scope, created_at);
`,
  },
  {
    version: 23,
    name: 'requirement_domain_deletable',
    // REQ-49 (Issue #179): the requirement domain joins the delete channels. The owner's 2026-12-11
    // "all resources deletable" decision moves both tables off the trigger-level immutability the
    // requirement_versions precedent (migration 4) and the requirement_acceptance_reports precedent
    // (migration 19) imposed; the PR and the docs state this in the open. Only the two requirement-domain
    // trigger pairs are dropped — workflow_publish_events / config_write_events keep their triggers here
    // (their channel is C4's scope, not this migration's), and the repository layer still has no UPDATE
    // path into either table. Historical rows keep their bytes: no ALTER, no rebuild, no backfill, no
    // table touched. Irreversible by migration: restoring immutability later is a new migration (and a
    // new ruling), never an un-drop.
    sql: `
DROP TRIGGER IF EXISTS requirement_versions_no_update;
DROP TRIGGER IF EXISTS requirement_versions_no_delete;
DROP TRIGGER IF EXISTS requirement_acceptance_reports_no_update;
DROP TRIGGER IF EXISTS requirement_acceptance_reports_no_delete;
`,
  },
  {
    version: 24,
    name: 'audit_tables_deletable',
    // REQ-51 (C4, Issue #183, Gate A approved): the last two trigger-immutable tables join the delete
    // channels. The owner's 2026-12-11 "all resources deletable" decision covers these two audit chains
    // and the owner granted the explicit high-risk Gate A approval via /hulane_approve (2026-12-13), so
    // the workflow_publish_events pair (migration 20/21) and the config_write_events pair (migration 22)
    // are dropped here — the v23 precedent's exact shape. The consequence is stated in the open, twice:
    // (1) after a purge of `config_write_events` the configuration audit chain of the purged interval is
    // not reconstructible — no tombstone row is written (the 方案 B ruling); (2) `workflow_publish_events`
    // rows vanish together with the published definition they audit when the delete channel clears the
    // three tables in one transaction. Irreversible by migration: restoring immutability later is a new
    // migration (and a new ruling), never an un-drop. Historical rows keep their bytes: no ALTER, no
    // rebuild, no backfill, no table touched. The v23 block above is byte-identical (its sha256 is pinned
    // in project-remote-url.spec.ts).
    sql: `
DROP TRIGGER IF EXISTS workflow_publish_events_no_update;
DROP TRIGGER IF EXISTS workflow_publish_events_no_delete;
DROP TRIGGER IF EXISTS config_write_events_no_update;
DROP TRIGGER IF EXISTS config_write_events_no_delete;
`,
  },
] as const;

export const EXPECTED_TABLES = [
  'projects', 'requirements', 'requirement_versions', 'requirement_diffs',
  'work_items', 'workflow_definitions', 'workflow_runs', 'workflow_steps',
  'execution_events', 'approvals', 'project_tags', 'opencode_servers', 'opencode_sessions',
  'project_interfaces', 'impact_analyses', 'impact_candidates',
  'requirement_subtasks', 'requirement_subtask_dependencies', 'requirement_subtask_events',
  'requirement_dispatches', 'requirement_dispatch_subtasks',
  'requirement_work_item_links', 'external_work_item_refs', 'requirement_link_events',
  'jobs', 'job_attempts',
  'work_item_dependencies', 'work_item_dependency_events',
  'work_item_workspaces', 'work_item_workspace_events',
  'scheduler_tasks', 'scheduler_task_events',
  'recovery_operations',
  'test_runs', 'test_run_cases',
  'requirement_acceptance_records', 'requirement_acceptance_reports', 'requirement_acceptance_events',
  'workflow_drafts', 'workflow_published', 'workflow_publish_events',
  'config_write_events',
] as const;

export function verifySchema(db: Sqlite.Database): void {
  const integrity = db.pragma('quick_check', { simple: true });
  if (integrity !== 'ok') throw new Error('SQLite integrity check failed');
  const foreignKeyProblems = db.pragma('foreign_key_check');
  if (Array.isArray(foreignKeyProblems) && foreignKeyProblems.length > 0) {
    throw new Error('SQLite foreign key validation failed');
  }
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const existing = new Set(rows.map(row => row.name));
  for (const table of EXPECTED_TABLES) {
    if (!existing.has(table)) throw new Error(`Required database table missing: ${table}`);
  }
}
