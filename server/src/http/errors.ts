/** Error with an HTTP status and a message that is safe to show to the user. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message)
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, details)
export const unauthorized = (msg = "Silakan login terlebih dahulu") => new HttpError(401, msg)
export const forbidden = (msg = "Anda tidak punya izin untuk aksi ini") => new HttpError(403, msg)
export const notFound = (msg = "Data tidak ditemukan") => new HttpError(404, msg)
export const conflict = (msg: string, details?: unknown) => new HttpError(409, msg, details)
