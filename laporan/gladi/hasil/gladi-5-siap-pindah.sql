-- Skrip "Siap pindah": jalankan sendiri di database target SETELAH data selesai disalin dan
-- SEBELUM aplikasi dialihkan. Aplikasi ini tidak menjalankannya. Periksa dulu; foreign key dan unik
-- gagal bila data target belum konsisten. Sequence/identity dimulai setelah nilai terbesar di target.

-- ── rm_gladi_5.item_pesanan → item_pesanan

-- ── rm_gladi_5.pelanggan → pelanggan
-- CATATAN: Indeks email_1 ({"email":1}) memakai ekspresi atau kolom yang tidak dipetakan — buat sendiri bila perlu.

-- ── rm_gladi_5.pesanan → pesanan

-- ── rm_gladi_5.produk → produk
-- CATATAN: Indeks sku_1 ({"sku":1}) memakai ekspresi atau kolom yang tidak dipetakan — buat sendiri bila perlu.
