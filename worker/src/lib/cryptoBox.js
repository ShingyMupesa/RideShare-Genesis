// At-rest encryption for sensitive payout destinations (mobile-money
// numbers, bank account numbers) — these must never be stored in plain
// text. AES-256-GCM via WebCrypto, random IV per call; PAYOUT_ENCRYPTION_KEY
// can be any length/shape since it's hashed down to a fixed 32-byte key
// rather than used directly. Mirrors backend/src/utils/cryptoBox.js.
async function keyFromEnv(env) {
  const raw = env.PAYOUT_ENCRYPTION_KEY;
  if (!raw) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function isPayoutEncryptionConfigured(env) {
  return !!env.PAYOUT_ENCRYPTION_KEY;
}

function base64Encode(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function base64Decode(str) {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function encryptSecret(env, plaintext) {
  const key = await keyFromEnv(env);
  if (!key) throw new Error('PAYOUT_ENCRYPTION_KEY is not configured on this server');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // WebCrypto's AES-GCM appends the auth tag to the ciphertext itself, so
  // there's no separate tag to track the way Node's crypto module needs.
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(String(plaintext))));
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return base64Encode(combined);
}

export async function decryptSecret(env, encoded) {
  const key = await keyFromEnv(env);
  if (!key) throw new Error('PAYOUT_ENCRYPTION_KEY is not configured on this server');
  const combined = base64Decode(encoded);
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}
