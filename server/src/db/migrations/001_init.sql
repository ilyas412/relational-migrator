-- Universal DB Migrator: metadata schema (versi 1)

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL UNIQUE,
  name           text NOT NULL,
  password_hash  text NOT NULL,
  role           text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz
);

CREATE TABLE sessions (
  id          text PRIMARY KEY,            -- sha256(token), token mentah tidak disimpan
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  ip          text,
  user_agent  text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  user_email   text,
  action       text NOT NULL,
  entity_type  text,
  entity_id    text,
  details      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_created_idx ON audit_log(created_at DESC);

CREATE TABLE connections (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 text NOT NULL UNIQUE,
  type                 text NOT NULL CHECK (type IN ('postgresql', 'mysql', 'mongodb')),
  host                 text NOT NULL,
  port                 integer NOT NULL,
  database             text NOT NULL,
  username             text,
  password_enc         text,
  options              jsonb NOT NULL DEFAULT '{}'::jsonb,
  max_concurrent_jobs  integer NOT NULL DEFAULT 2 CHECK (max_concurrent_jobs >= 1),
  max_parallel_readers integer NOT NULL DEFAULT 4 CHECK (max_parallel_readers >= 1),
  rows_per_second      integer NOT NULL DEFAULT 0 CHECK (rows_per_second >= 0),
  created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Repository skema bersama: hasil introspeksi per koneksi, dipakai banyak pipeline.
CREATE TABLE schema_cache (
  connection_id  uuid PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  schema         jsonb NOT NULL,
  refreshed_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pipelines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL UNIQUE,
  description           text NOT NULL DEFAULT '',
  source_connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE RESTRICT,
  target_connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE RESTRICT,
  definition            jsonb NOT NULL,
  version               integer NOT NULL DEFAULT 1,
  created_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pipeline_versions (
  pipeline_id  uuid NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  definition   jsonb NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pipeline_id, version)
);

CREATE TABLE jobs (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                    bigserial UNIQUE,      -- nomor pendek untuk nama slot/server id
  name                   text NOT NULL,
  pipeline_id            uuid NOT NULL REFERENCES pipelines(id) ON DELETE RESTRICT,
  pipeline_version       integer NOT NULL,
  source_connection_id   uuid NOT NULL REFERENCES connections(id) ON DELETE RESTRICT,
  target_connection_id   uuid NOT NULL REFERENCES connections(id) ON DELETE RESTRICT,
  definition             jsonb NOT NULL,        -- salinan definisi pipeline saat job dibuat
  mode                   text NOT NULL CHECK (mode IN ('snapshot', 'snapshot_cdc', 'cdc')),
  status                 text NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  desired_state          text CHECK (desired_state IN ('pause', 'cancel', 'stop')),
  priority               integer NOT NULL DEFAULT 0,
  depends_on             uuid[] NOT NULL DEFAULT '{}',
  schedule_cron          text,
  next_run_at            timestamptz,
  settings               jsonb NOT NULL DEFAULT '{}'::jsonb,
  worker_id              text,
  lease_until            timestamptz,
  queued_at              timestamptz,
  started_at             timestamptz,
  finished_at            timestamptz,
  snapshot_completed_at  timestamptz,
  restart_snapshot       boolean NOT NULL DEFAULT false,
  run_count              integer NOT NULL DEFAULT 0,
  retry_count            integer NOT NULL DEFAULT 0,
  not_before             timestamptz,           -- jeda sebelum dicoba ulang setelah error sementara
  error                  text,
  created_by             uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_queue_idx ON jobs(status, priority DESC, queued_at);
CREATE INDEX jobs_schedule_idx ON jobs(next_run_at) WHERE schedule_cron IS NOT NULL;

CREATE TABLE job_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id       uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  run_number   integer NOT NULL,
  worker_id    text,
  status       text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  stats        jsonb NOT NULL DEFAULT '{}'::jsonb,
  error        text
);
CREATE INDEX job_runs_job_idx ON job_runs(job_id, started_at DESC);

-- Status per tabel di dalam job (progres snapshot, titik snapshot untuk CDC).
CREATE TABLE job_tables (
  job_id            uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  table_key         text NOT NULL,
  phase             text NOT NULL DEFAULT 'pending'
                      CHECK (phase IN ('pending', 'snapshotting', 'snapshotted', 'streaming', 'skipped', 'failed')),
  snapshot_point    jsonb,
  snapshot_attempt  integer NOT NULL DEFAULT 0,
  estimated_rows    bigint NOT NULL DEFAULT 0,
  rows_read         bigint NOT NULL DEFAULT 0,
  rows_written      bigint NOT NULL DEFAULT 0,
  rows_error        bigint NOT NULL DEFAULT 0,
  chunks            jsonb NOT NULL DEFAULT '[]'::jsonb,
  needs_clear       boolean NOT NULL DEFAULT false,
  last_refresh_at   timestamptz,
  error             text,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, table_key)
);

CREATE TABLE job_checkpoints (
  job_id            uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  cdc_start         jsonb,      -- posisi awal stream (dicatat sebelum snapshot)
  cdc_position      jsonb,      -- posisi terakhir yang sudah ditulis ke target
  resources         jsonb NOT NULL DEFAULT '{}'::jsonb, -- slot/publication/server id yang dibuat
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE job_metrics (
  job_id      uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  metrics     jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Throughput per menit untuk grafik aktivitas.
CREATE TABLE job_throughput (
  job_id        uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  minute        timestamptz NOT NULL,
  rows_written  bigint NOT NULL DEFAULT 0,
  rows_error    bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, minute)
);
CREATE INDEX job_throughput_minute_idx ON job_throughput(minute);

CREATE TABLE job_logs (
  id       bigserial PRIMARY KEY,
  job_id   uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  ts       timestamptz NOT NULL DEFAULT now(),
  level    text NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
  message  text NOT NULL,
  details  jsonb
);
CREATE INDEX job_logs_job_idx ON job_logs(job_id, id DESC);

CREATE TABLE error_records (
  id          bigserial PRIMARY KEY,
  job_id      uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  table_key   text NOT NULL,
  stage       text NOT NULL,
  op          text NOT NULL,
  payload     jsonb NOT NULL,
  error       text NOT NULL,
  attempts    integer NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX error_records_job_idx ON error_records(job_id, status, id);

-- Key map untuk strategi Row Identity hash dengan target MongoDB.
CREATE TABLE key_map (
  job_id       uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  table_key    text NOT NULL,
  row_hash     text NOT NULL,
  occurrences  integer NOT NULL CHECK (occurrences >= 0),
  PRIMARY KEY (job_id, table_key, row_hash)
);

CREATE TABLE validations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id       uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  mode         text NOT NULL CHECK (mode IN ('count', 'sample', 'full')),
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'passed', 'failed', 'error')),
  sample_size  integer,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  summary      jsonb,
  results      jsonb,
  error        text,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX validations_job_idx ON validations(job_id, started_at DESC);

CREATE TABLE workers (
  id            text PRIMARY KEY,
  hostname      text NOT NULL,
  pid           integer NOT NULL,
  slots         integer NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  heartbeat_at  timestamptz NOT NULL DEFAULT now()
);
