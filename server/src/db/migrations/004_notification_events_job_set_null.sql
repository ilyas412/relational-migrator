-- Notifikasi job yang dihapus tetap disimpan dan tetap dikirim.
-- Dulu event ikut terhapus (ON DELETE CASCADE) beserta antrean pengirimannya, sehingga menghapus job tepat setelah
-- selesai membatalkan notifikasi "job selesai" yang belum terkirim, dan event yang dicatat sesudahnya gagal karena
-- foreign key (uji stres, temuan B11). Riwayat tetap dibersihkan setelah 90 hari oleh purgeOldEvents.
ALTER TABLE notification_events DROP CONSTRAINT notification_events_job_id_fkey;
ALTER TABLE notification_events
  ADD CONSTRAINT notification_events_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL;
