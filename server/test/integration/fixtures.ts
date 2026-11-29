import { pgAdmin, myAdmin } from "./helpers.js"

export async function seedPgSource(db: string) {
  await pgAdmin(async (c) => {
    await c.query(`
      CREATE TYPE mood AS ENUM ('happy', 'sad', 'ok');
      CREATE TABLE customers (
        id integer PRIMARY KEY,
        name text NOT NULL,
        email varchar(120),
        tier mood,
        created_at timestamptz NOT NULL,
        balance numeric(12,2),
        vip boolean,
        meta jsonb,
        avatar bytea,
        uid uuid,
        tags text[],
        birth date,
        wake time,
        score real,
        ratio double precision,
        big bigint,
        naive timestamp(6),
        note text
      );
      INSERT INTO customers
      SELECT g, 'Customer ' || g, 'user' || g || '@mail.com', (ARRAY['happy','sad','ok'])[1 + g % 3]::mood,
             timestamptz '2024-01-01 00:00:00+00' + (g || ' minutes')::interval + interval '123456 microseconds',
             (g * 1.25)::numeric(12,2), g % 2 = 0,
             jsonb_build_object('n', g, 'arr', jsonb_build_array(g, 'x'), 'nested', jsonb_build_object('ok', true), 'f', 1.5),
             decode(lpad(to_hex(g), 8, '0'), 'hex'), md5(g::text)::uuid, ARRAY['a' || g, 'b'],
             date '1990-01-01' + g, time '08:30:15.123456', (g / 3.0)::real, g / 7.0, 9007199254740993 + g,
             timestamp '2020-02-29 23:59:59.999999', CASE WHEN g % 100 = 0 THEN NULL ELSE repeat('x', 10) END
        FROM generate_series(1, 5000) g;

      CREATE TABLE orders (id bigint PRIMARY KEY, customer_id integer NOT NULL REFERENCES customers(id),
                           total numeric(14,4), status text, placed_at timestamp);
      INSERT INTO orders SELECT g, 1 + g % 5000, g * 3.3333, CASE WHEN g % 10 = 0 THEN 'cancelled' ELSE 'paid' END,
                                timestamp '2024-06-01' + (g || ' seconds')::interval
        FROM generate_series(1, 6000) g;

      CREATE TABLE order_items (order_id bigint NOT NULL REFERENCES orders(id), line integer NOT NULL, sku text, qty integer,
                                PRIMARY KEY (order_id, line));
      INSERT INTO order_items SELECT o, l, 'SKU-' || o || '-' || l, l FROM generate_series(1, 2000) o, generate_series(1, 3) l;

      CREATE TABLE logs (msg text, level integer, at timestamptz);
      ALTER TABLE logs REPLICA IDENTITY FULL;
      INSERT INTO logs VALUES ('dup', 1, '2024-01-01Z'), ('dup', 1, '2024-01-01Z'), ('single', 2, '2024-01-02Z');

      CREATE TABLE bad (id integer PRIMARY KEY, code text);
      INSERT INTO bad VALUES (1, '10'), (2, '20'), (3, 'x');
    `)
  }, db)
}

export async function seedMySource(db: string) {
  await myAdmin(async (c) => {
    await c.query(`
      CREATE TABLE products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        price DECIMAL(10,2),
        stock SMALLINT UNSIGNED,
        active TINYINT(1),
        flag BIT(1),
        created DATETIME(6),
        updated TIMESTAMP(6) NULL,
        spec JSON,
        img BLOB,
        kind ENUM('a','b'),
        tagset SET('x','y'),
        yr YEAR,
        weight FLOAT,
        ratio DOUBLE,
        big BIGINT UNSIGNED,
        d DATE,
        t TIME(3),
        bits BIT(10),
        note TEXT
      ) ENGINE=InnoDB;
      CREATE TABLE events (code VARCHAR(20) NOT NULL, payload VARCHAR(100), UNIQUE KEY uk_code (code)) ENGINE=InnoDB;
      CREATE TABLE audit (who VARCHAR(20), what VARCHAR(50)) ENGINE=InnoDB;
    `)
    const values: unknown[] = []
    const tuples: string[] = []
    for (let i = 1; i <= 3000; i++) {
      tuples.push("(?, ?, ?, ?, b'1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, b'1010101010', ?)")
      values.push(
        `Produk ${i} ✓`,
        (i * 2.5).toFixed(2),
        i % 60000,
        i % 2,
        `2023-05-0${(i % 9) + 1} 10:11:12.${String(i).padStart(6, "0")}`,
        `2023-06-01 00:00:00.${String(i).padStart(6, "0")}`,
        JSON.stringify({ i, tags: ["x", i], deep: { ok: i % 2 === 0 } }),
        Buffer.from([i % 256, 1, 2, 3]),
        i % 2 ? "a" : "b",
        i % 3 ? "x,y" : "x",
        2000 + (i % 50),
        i / 3,
        i / 7,
        "18446744073709551" + String(i % 600).padStart(3, "0"),
        `2024-02-${String((i % 28) + 1).padStart(2, "0")}`,
        `12:34:56.${String(i % 1000).padStart(3, "0")}`,
        i % 50 === 0 ? null : "note " + i
      )
    }
    await c.query(
      `INSERT INTO products (name, price, stock, active, flag, created, updated, spec, img, kind, tagset, yr, weight, ratio, big, d, t, bits, note) VALUES ${tuples.join(", ")}`,
      values
    )
    await c.query(`INSERT INTO events VALUES ('E1', 'one'), ('E2', 'two'), ('E3', 'three')`)
    await c.query(`INSERT INTO audit VALUES ('ana', 'login'), ('ana', 'login'), ('budi', 'logout')`)
  }, db)
}
