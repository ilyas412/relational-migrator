-- Hak akses per pengguna: pengguna "terbatas" hanya melihat dan memakai koneksi yang diberikan kepadanya,
-- beserta pipeline dan job yang sumber DAN targetnya termasuk koneksi itu. Peran (admin/operator/viewer)
-- tetap menentukan apa yang boleh dilakukan; cakupan menentukan pada apa. Admin selalu melihat semuanya.

ALTER TABLE users ADD COLUMN access_scope text NOT NULL DEFAULT 'all' CHECK (access_scope IN ('all', 'limited'));

CREATE TABLE user_connection_access (
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  granted_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  granted_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, connection_id)
);
CREATE INDEX user_connection_access_conn_idx ON user_connection_access(connection_id);
