-- Skrip "Siap pindah": jalankan sendiri di database target SETELAH data selesai disalin dan
-- SEBELUM aplikasi dialihkan. Aplikasi ini tidak menjalankannya. Periksa dulu; foreign key dan unik
-- gagal bila data target belum konsisten. Sequence/identity dimulai setelah nilai terbesar di target.

-- ── RM_GLADI_4.ITEM_PESANAN → item_pesanan
-- kolom id bertipe numeric(19,0): IDENTITY hanya untuk bilangan bulat, jadi dipakai sequence sebagai default
DO $$ BEGIN IF pg_get_serial_sequence('"public"."item_pesanan"', 'id') IS NULL THEN CREATE SEQUENCE IF NOT EXISTS "public"."item_pesanan_id_seq" AS bigint OWNED BY "public"."item_pesanan"."id"; ALTER TABLE "public"."item_pesanan" ALTER COLUMN "id" SET DEFAULT nextval('"public"."item_pesanan_id_seq"'); END IF; END $$;
SELECT setval(pg_get_serial_sequence('"public"."item_pesanan"', 'id'), COALESCE((SELECT max("id") FROM "public"."item_pesanan"), 0)::bigint + 1, false);

-- ── RM_GLADI_4.PELANGGAN → pelanggan
-- kolom id bertipe numeric(19,0): IDENTITY hanya untuk bilangan bulat, jadi dipakai sequence sebagai default
DO $$ BEGIN IF pg_get_serial_sequence('"public"."pelanggan"', 'id') IS NULL THEN CREATE SEQUENCE IF NOT EXISTS "public"."pelanggan_id_seq" AS bigint OWNED BY "public"."pelanggan"."id"; ALTER TABLE "public"."pelanggan" ALTER COLUMN "id" SET DEFAULT nextval('"public"."pelanggan_id_seq"'); END IF; END $$;
SELECT setval(pg_get_serial_sequence('"public"."pelanggan"', 'id'), COALESCE((SELECT max("id") FROM "public"."pelanggan"), 0)::bigint + 1, false);
ALTER TABLE "public"."pelanggan" ALTER COLUMN "dibuat" SET DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS "SYS_C0012535" ON "public"."pelanggan" ("email");

-- ── RM_GLADI_4.PESANAN → pesanan
-- kolom id bertipe numeric(19,0): IDENTITY hanya untuk bilangan bulat, jadi dipakai sequence sebagai default
DO $$ BEGIN IF pg_get_serial_sequence('"public"."pesanan"', 'id') IS NULL THEN CREATE SEQUENCE IF NOT EXISTS "public"."pesanan_id_seq" AS bigint OWNED BY "public"."pesanan"."id"; ALTER TABLE "public"."pesanan" ALTER COLUMN "id" SET DEFAULT nextval('"public"."pesanan_id_seq"'); END IF; END $$;
SELECT setval(pg_get_serial_sequence('"public"."pesanan"', 'id'), COALESCE((SELECT max("id") FROM "public"."pesanan"), 0)::bigint + 1, false);
ALTER TABLE "public"."pesanan" ALTER COLUMN "tanggal" SET DEFAULT now();
ALTER TABLE "public"."pesanan" ALTER COLUMN "status" SET DEFAULT 'baru';
ALTER TABLE "public"."pesanan" ALTER COLUMN "total" SET DEFAULT 0;

-- ── RM_GLADI_4.PRODUK → produk
-- kolom id bertipe numeric(19,0): IDENTITY hanya untuk bilangan bulat, jadi dipakai sequence sebagai default
DO $$ BEGIN IF pg_get_serial_sequence('"public"."produk"', 'id') IS NULL THEN CREATE SEQUENCE IF NOT EXISTS "public"."produk_id_seq" AS bigint OWNED BY "public"."produk"."id"; ALTER TABLE "public"."produk" ALTER COLUMN "id" SET DEFAULT nextval('"public"."produk_id_seq"'); END IF; END $$;
SELECT setval(pg_get_serial_sequence('"public"."produk"', 'id'), COALESCE((SELECT max("id") FROM "public"."produk"), 0)::bigint + 1, false);
ALTER TABLE "public"."produk" ALTER COLUMN "stok" SET DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS "SYS_C0012542" ON "public"."produk" ("sku");

-- ── foreign key (setelah semua tabel di atas)
ALTER TABLE "public"."item_pesanan" ADD CONSTRAINT "SYS_C0012556" FOREIGN KEY ("pesanan_id") REFERENCES "public"."pesanan" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "public"."item_pesanan" ADD CONSTRAINT "SYS_C0012557" FOREIGN KEY ("produk_id") REFERENCES "public"."produk" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "public"."pesanan" ADD CONSTRAINT "SYS_C0012549" FOREIGN KEY ("pelanggan_id") REFERENCES "public"."pelanggan" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
