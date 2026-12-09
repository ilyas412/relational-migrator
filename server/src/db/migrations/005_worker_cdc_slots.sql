-- Kapasitas CDC terpisah per worker (WORKER_CDC_SLOTS). Job yang sedang streaming CDC berjalan sampai dihentikan;
-- dulu job itu memakai slot WORKER_SLOTS selamanya sehingga job lain di antrean tidak pernah berjalan
-- (uji stres T4, temuan B7).
ALTER TABLE workers ADD COLUMN cdc_slots integer NOT NULL DEFAULT 16;
