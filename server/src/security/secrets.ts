import crypto from "node:crypto"
import { config } from "../config.js"

const VERSION = "v1"

/** Encrypts a secret (e.g. a connection password) with AES-256-GCM. */
export function encryptSecret(plain: string, key: Buffer = config.secretKey): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return [VERSION, iv.toString("base64"), tag.toString("base64"), enc.toString("base64")].join(":")
}

export function decryptSecret(payload: string, key: Buffer = config.secretKey): string {
  const parts = payload.split(":")
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("Format secret tidak dikenal")
  const [, ivB64, tagB64, dataB64] = parts
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"))
  decipher.setAuthTag(Buffer.from(tagB64, "base64"))
  try {
    return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8")
  } catch {
    throw new Error("Gagal membuka password koneksi: kunci RM_SECRET_KEY berbeda dari saat disimpan")
  }
}
