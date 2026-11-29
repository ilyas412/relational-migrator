-- GoldenGate-style monitoring: lag and backlog history per minute.
ALTER TABLE job_throughput
  ADD COLUMN IF NOT EXISTS cdc_events bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lag_ms_max bigint,
  ADD COLUMN IF NOT EXISTS backlog_bytes_max bigint;
