-- Tabel baru saat CDC (docs/rancangan/tabel-baru-cdc.md): tabel sumber yang sudah dilihat/menunggu DBA per job.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS new_tables jsonb;
-- Pesan "butuh DBA" dan tabel baru sampai ke kanal peringatan yang sudah ada tanpa pengaturan ulang (hanya terkirim
-- untuk job yang memilih "beri tahu" atau "tambahkan otomatis").
UPDATE notification_channels SET events = array_append(events, 'table.new')
 WHERE 'job.failed' = ANY(events) AND NOT ('table.new' = ANY(events));
