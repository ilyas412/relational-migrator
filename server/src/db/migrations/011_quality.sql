-- Aturan kualitas data (docs/rancangan/aturan-kualitas.md): pesan "aturan kualitas dilanggar" sampai ke kanal
-- peringatan yang sudah ada tanpa pengaturan ulang. Hanya terkirim untuk pipeline yang punya aturan kualitas.
UPDATE notification_channels SET events = array_append(events, 'quality.violated')
 WHERE 'job.failed' = ANY(events) AND NOT ('quality.violated' = ANY(events));
