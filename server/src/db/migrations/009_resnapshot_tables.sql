-- Ulangi snapshot tabel terpilih (Phase 1, docs/rancangan/ulangi-tabel.md): tabel yang menunggu diulang, dan
-- desired_state 'restart' untuk menghentikan run yang sedang berjalan lalu mengantrekannya lagi.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS resnapshot_tables text[] NOT NULL DEFAULT '{}';
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_desired_state_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_desired_state_check CHECK (desired_state IN ('pause', 'cancel', 'stop', 'restart'));
-- Tabel yang di-reset untuk diulang. Baris pending lain (mis. tabel yang muncul belakangan) tidak ikut snapshot sebagian.
ALTER TABLE job_tables ADD COLUMN IF NOT EXISTS resnapshot boolean NOT NULL DEFAULT false;
