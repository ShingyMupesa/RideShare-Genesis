import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

// At-rest encryption for sensitive payout destinations (mobile-money
// numbers, bank account numbers) — these must never be stored in plain
// text (a DB dump or a stray log line would otherwise leak them directly).
// AES-256-GCM with a random IV per call; PAYOUT_ENCRYPTION_KEY can be any
// length/shape (a passphrase or a hex secret) since it's hashed down to a
// fixed 32-byte key rather than used directly.
function keyFromEnv() {
  const raw = process.env.PAYOUT_ENCRYPTION_KEY;
  if (!raw) return null;
  return createHash('sha256').update(raw).digest();
}

export function isPayoutEncryptionConfigured() {
  return !!process.env.PAYOUT_ENCRYPTION_KEY;
}

export function encryptSecret(plaintext) {
  const key = keyFromEnv();
  if (!key) throw new Error('PAYOUT_ENCRYPTION_KEY is not configured on this server');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

export function decryptSecret(encoded) {
  const key = keyFromEnv();
  if (!key) throw new Error('PAYOUT_ENCRYPTION_KEY is not configured on this server');
  const buf = Buffer.from(encoded, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
