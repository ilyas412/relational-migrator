-- SQL Server as a connection type (fase2/sqlserver)
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_type_check;
ALTER TABLE connections ADD CONSTRAINT connections_type_check CHECK (type IN ('postgresql', 'mysql', 'mongodb', 'oracle', 'sqlserver'));
