/**
 * Pure Web Crypto API implementation of Web Push:
 * - RFC 8292 (VAPID) JWT authentication
 * - RFC 8291 / RFC 8188 (`aes128gcm`) payload encryption
 * - AES-256-GCM wrapping of the stored VAPID private key using AUTH_SECRET
 *
 * Works in Cloudflare Workers and Node.js 22+ with zero external dependencies.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const VAPID_KEY_WRAP_INFO = encoder.encode('minsky:web-push:vapid-wrap:v1');
const WEBPUSH_INFO_PREFIX = encoder.encode('WebPush: info\0');
const CEK_INFO = encoder.encode('Content-Encoding: aes128gcm\0');
const NONCE_INFO = encoder.encode('Content-Encoding: nonce\0');
const RECORD_SIZE = 4096;

export interface VapidKeyPair {
  /** Uncompressed 65-byte P-256 public key encoded as base64url (no padding). */
  readonly publicKey: string;
  /** JWK of the P-256 private key. */
  readonly privateJwk: JsonWebKey;
}

export interface PushSubscriptionKeys {
  readonly endpoint: string;
  /** Base64url-encoded 65-byte uncompressed P-256 client public key. */
  readonly p256dh: string;
  /** Base64url-encoded 16-byte client auth secret. */
  readonly auth: string;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/u.test(text)) {
    throw new Error('Invalid base64url encoding.');
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hkdfBits(
  ikm: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  byteLength: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    byteLength * 8,
  );
  return new Uint8Array(bits);
}

/** Generate a fresh P-256 VAPID key pair. */
export async function generateVapidKeyPair(): Promise<VapidKeyPair> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: toBase64Url(rawPublic), privateJwk };
}

async function deriveWrapKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: VAPID_KEY_WRAP_INFO },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt the VAPID private JWK for storage in D1 using AUTH_SECRET. */
export async function encryptVapidPrivateKey(privateJwk: JsonWebKey, secret: string): Promise<string> {
  const key = await deriveWrapKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(privateJwk))),
  );
  return `${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;
}

/** Decrypt the stored VAPID private JWK using AUTH_SECRET. */
export async function decryptVapidPrivateKey(encrypted: string, secret: string): Promise<JsonWebKey> {
  const [ivText, bodyText] = encrypted.split('.');
  if (!ivText || !bodyText) throw new Error('Invalid encrypted VAPID key.');
  const key = await deriveWrapKey(secret);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(ivText) },
    key,
    fromBase64Url(bodyText),
  );
  return JSON.parse(decoder.decode(plaintext)) as JsonWebKey;
}

/** Build the RFC 8292 `Authorization` header value (`vapid t=..., k=...`). */
export async function buildVapidAuthorization(options: {
  readonly endpoint: string;
  readonly subject: string;
  readonly publicKey: string;
  readonly privateJwk: JsonWebKey;
  readonly nowSeconds?: number;
}): Promise<string> {
  const audience = new URL(options.endpoint).origin;
  const exp = (options.nowSeconds ?? Math.floor(Date.now() / 1000)) + 12 * 3600;
  const header = toBase64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(encoder.encode(JSON.stringify({ aud: audience, exp, sub: options.subject })));
  const signingInput = `${header}.${payload}`;
  const signingKey = await crypto.subtle.importKey(
    'jwk',
    options.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, encoder.encode(signingInput)),
  );
  const jwt = `${signingInput}.${toBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${options.publicKey}`;
}

/**
 * Encrypt a Web Push message using RFC 8291 (`aes128gcm`).
 * Returns the complete HTTP request body (86-byte header + ciphertext).
 */
export async function encryptPushPayload(
  subscription: Pick<PushSubscriptionKeys, 'p256dh' | 'auth'>,
  plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicBytes = fromBase64Url(subscription.p256dh);
  const authSecretBytes = fromBase64Url(subscription.auth);
  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid push subscription public key.');
  }
  if (authSecretBytes.length !== 16) {
    throw new Error('Invalid push subscription auth secret.');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, ephemeral.privateKey, 256),
  );

  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPublicBytes, asPublicBytes);
  const ikm = await hkdfBits(ecdhSecret, authSecretBytes, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cekBytes = await hkdfBits(ikm, salt, CEK_INFO, 16);
  const nonce = await hkdfBits(ikm, salt, NONCE_INFO, 12);

  const cek = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['encrypt']);
  const record = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, cek, record),
  );

  const header = new Uint8Array(new ArrayBuffer(16 + 4 + 1 + asPublicBytes.length));
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

export interface PushSendResult {
  readonly status: number;
  /** True when the push service permanently rejected the subscription (404 or 410). */
  readonly gone: boolean;
}

/** Encrypt and send one Web Push message to a push service endpoint. */
export async function sendWebPush(options: {
  readonly subscription: PushSubscriptionKeys;
  readonly payload: unknown;
  readonly vapid: VapidKeyPair;
  readonly subject: string;
  readonly ttlSeconds?: number;
  readonly fetch?: typeof fetch;
}): Promise<PushSendResult> {
  const body = await encryptPushPayload(
    options.subscription,
    encoder.encode(JSON.stringify(options.payload)),
  );
  const authorization = await buildVapidAuthorization({
    endpoint: options.subscription.endpoint,
    subject: options.subject,
    publicKey: options.vapid.publicKey,
    privateJwk: options.vapid.privateJwk,
  });
  const request = options.fetch ?? globalThis.fetch;
  const response = await request(options.subscription.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': authorization,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': String(options.ttlSeconds ?? 3600),
      'Urgency': 'high',
    },
    body,
  });
  return { status: response.status, gone: response.status === 404 || response.status === 410 };
}
