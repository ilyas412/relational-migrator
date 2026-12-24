/**
 * A connector used after close(): its pools were ended and must not be opened again. Without this check a request
 * still in flight at cleanup (e.g. a CDC backlog probe that started just before the job ended) opened a new pool
 * that nobody closed, and its connection stayed on the database server (QA Tahap 4: SQL Server session left behind).
 */
export class ConnectorClosedError extends Error {
  constructor() {
    super("Koneksi database sudah ditutup (job selesai atau dihentikan)")
  }
}
