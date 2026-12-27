-- Skrip "Siap pindah": jalankan sendiri di database target SETELAH data selesai disalin dan
-- SEBELUM aplikasi dialihkan. Aplikasi ini tidak menjalankannya. Periksa dulu; foreign key dan unik
-- gagal bila data target belum konsisten. Sequence/identity dimulai setelah nilai terbesar di target.

-- ── public.item_pesanan → item_pesanan
ALTER TABLE `rm_gladi_2`.`item_pesanan` MODIFY `id` BIGINT NOT NULL AUTO_INCREMENT;

-- ── public.pelanggan → pelanggan
ALTER TABLE `rm_gladi_2`.`pelanggan` MODIFY `id` BIGINT NOT NULL AUTO_INCREMENT;
ALTER TABLE `rm_gladi_2`.`pelanggan` ALTER COLUMN `dibuat` SET DEFAULT (CURRENT_TIMESTAMP(6));
CREATE UNIQUE INDEX `pelanggan_email_key` ON `rm_gladi_2`.`pelanggan` (`email`);

-- ── public.pesanan → pesanan
ALTER TABLE `rm_gladi_2`.`pesanan` MODIFY `id` BIGINT NOT NULL AUTO_INCREMENT;
ALTER TABLE `rm_gladi_2`.`pesanan` ALTER COLUMN `tanggal` SET DEFAULT (CURRENT_TIMESTAMP(6));
ALTER TABLE `rm_gladi_2`.`pesanan` ALTER COLUMN `status` SET DEFAULT 'baru';
ALTER TABLE `rm_gladi_2`.`pesanan` ALTER COLUMN `total` SET DEFAULT 0;

-- ── public.produk → produk
ALTER TABLE `rm_gladi_2`.`produk` MODIFY `id` BIGINT NOT NULL AUTO_INCREMENT;
ALTER TABLE `rm_gladi_2`.`produk` ALTER COLUMN `stok` SET DEFAULT 0;
CREATE UNIQUE INDEX `produk_sku_key` ON `rm_gladi_2`.`produk` (`sku`);

-- ── foreign key (setelah semua tabel di atas)
ALTER TABLE `rm_gladi_2`.`item_pesanan` ADD CONSTRAINT `item_pesanan_pesanan_id_fkey` FOREIGN KEY (`pesanan_id`) REFERENCES `rm_gladi_2`.`pesanan` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE `rm_gladi_2`.`item_pesanan` ADD CONSTRAINT `item_pesanan_produk_id_fkey` FOREIGN KEY (`produk_id`) REFERENCES `rm_gladi_2`.`produk` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE `rm_gladi_2`.`pesanan` ADD CONSTRAINT `pesanan_pelanggan_id_fkey` FOREIGN KEY (`pelanggan_id`) REFERENCES `rm_gladi_2`.`pelanggan` (`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
