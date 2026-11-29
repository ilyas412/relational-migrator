-- Notifikasi (Telegram, email, webhook) dan pengaturan aplikasi.

-- Pengaturan aplikasi yang bisa diubah admin dari UI (bukan rahasia).
CREATE TABLE app_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Tujuan notifikasi. Rahasia (token bot, password SMTP, kunci tanda tangan webhook) disimpan terenkripsi di `secret`.
CREATE TABLE notification_channels (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  type        text NOT NULL CHECK (type IN ('telegram', 'email', 'webhook')),
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret      text,
  events      text[] NOT NULL,
  -- kosong = semua job
  job_ids     uuid[] NOT NULL DEFAULT '{}',
  enabled     boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Kejadian yang layak dikabarkan. Satu kejadian dikirim ke setiap kanal yang berlangganan.
CREATE TABLE notification_events (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info', 'success', 'warning', 'critical')),
  job_id      uuid REFERENCES jobs(id) ON DELETE CASCADE,
  title       text NOT NULL,
  body        text NOT NULL,
  data        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_events_created_idx ON notification_events(created_at DESC);

-- Outbox: satu baris per (kejadian, kanal). Dikirim ulang dengan jeda bila tujuan sedang tidak bisa dihubungi.
CREATE TABLE notification_deliveries (
  id               bigserial PRIMARY KEY,
  event_id         bigint NOT NULL REFERENCES notification_events(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  locked_until     timestamptz,
  last_error       text,
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, channel_id)
);
CREATE INDEX notification_deliveries_due_idx ON notification_deliveries(next_attempt_at) WHERE status IN ('pending', 'sending');
CREATE INDEX notification_deliveries_created_idx ON notification_deliveries(created_at DESC);

-- Status peringatan yang berlangsung lama (lag CDC): dicatat supaya dikabarkan sekali saat mulai dan sekali saat pulih.
CREATE TABLE job_alerts (
  job_id       uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  since        timestamptz NOT NULL DEFAULT now(),
  firing       boolean NOT NULL DEFAULT false,
  fired_at     timestamptz,
  peak_lag_ms  bigint,
  PRIMARY KEY (job_id, kind)
);
