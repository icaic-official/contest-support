import { describe, expect, it } from 'vitest';
import {
  buildVapidAuthorization,
  decryptVapidPrivateKey,
  encryptPushPayload,
  encryptVapidPrivateKey,
  fromBase64Url,
  generateVapidKeyPair,
  sendWebPush,
  toBase64Url,
} from './webPush';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Decrypt an RFC 8291 aes128gcm body using the subscriber's private key and auth secret. */
async function decryptAes128Gcm(
  body: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicBytes: Uint8Array,
  authSecret: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const salt = new Uint8Array(body.slice(0, 16));
  const idlen = body[20]!;
  const asPublicBytes = new Uint8Array(body.slice(21, 21 + idlen));
  const ciphertext = new Uint8Array(body.slice(21 + idlen));

  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    asPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, uaPrivateKey, 256),
  );
  const prefix = encoder.encode('WebPush: info\0');
  const keyInfo = new Uint8Array(prefix.length + uaPublicBytes.length + asPublicBytes.length);
  keyInfo.set(prefix, 0);
  keyInfo.set(uaPublicBytes, prefix.length);
  keyInfo.set(asPublicBytes, prefix.length + uaPublicBytes.length);

  const ikmKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo }, ikmKey, 256),
  );
  const prkKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('Content-Encoding: aes128gcm\0') },
      prkKey,
      128,
    ),
  );
  const nonce = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('Content-Encoding: nonce\0') },
      prkKey,
      96,
    ),
  );
  const cek = await crypto.subtle.importKey('raw', cekBytes, 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, cek, ciphertext));
  expect(padded[padded.length - 1]).toBe(0x02);
  return decoder.decode(padded.slice(0, -1));
}

describe('webPush crypto', () => {
  it('wraps and unwraps a VAPID private key with AUTH_SECRET', async () => {
    const pair = await generateVapidKeyPair();
    expect(fromBase64Url(pair.publicKey)).toHaveLength(65);
    const wrapped = await encryptVapidPrivateKey(pair.privateJwk, 'test-auth-secret-value');
    const unwrapped = await decryptVapidPrivateKey(wrapped, 'test-auth-secret-value');
    expect(unwrapped).toEqual(pair.privateJwk);
    await expect(decryptVapidPrivateKey(wrapped, 'wrong-secret')).rejects.toThrow();
  });

  it('signs a verifiable RFC 8292 VAPID JWT', async () => {
    const pair = await generateVapidKeyPair();
    const headerValue = await buildVapidAuthorization({
      endpoint: 'https://push.example.com/v1/send/abc',
      subject: 'https://minsky.example.com',
      publicKey: pair.publicKey,
      privateJwk: pair.privateJwk,
      nowSeconds: 1_700_000_000,
    });
    const match = /^vapid t=([^,]+), k=(.+)$/u.exec(headerValue);
    expect(match).not.toBeNull();
    const [, jwt, key] = match!;
    expect(key).toBe(pair.publicKey);
    const [headB64, bodyB64, sigB64] = jwt!.split('.');
    expect(JSON.parse(decoder.decode(fromBase64Url(headB64!)))).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(decoder.decode(fromBase64Url(bodyB64!)))).toEqual({
      aud: 'https://push.example.com',
      exp: 1_700_000_000 + 12 * 3600,
      sub: 'https://minsky.example.com',
    });
    const verifyKey = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(pair.publicKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      fromBase64Url(sigB64!),
      encoder.encode(`${headB64}.${bodyB64}`),
    );
    expect(valid).toBe(true);
  });

  it('encrypts a payload with RFC 8291 aes128gcm that the subscriber can decrypt', async () => {
    const subscriber = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', subscriber.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const message = JSON.stringify({ title: 'New issue ISS-4', body: 'Hall A · Table 2 · Hardware: Mouse stopped' });

    const encrypted = await encryptPushPayload(
      { p256dh: toBase64Url(uaPublicBytes), auth: toBase64Url(authSecret) },
      encoder.encode(message),
    );
    const decrypted = await decryptAes128Gcm(encrypted, subscriber.privateKey, uaPublicBytes, authSecret);
    expect(decrypted).toBe(message);
  });

  it('sends aes128gcm request with VAPID headers and classifies 410 as gone', async () => {
    const vapid = await generateVapidKeyPair();
    const subscriber = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', subscriber.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(16));

    let capturedHeaders: Headers | undefined;
    const result = await sendWebPush({
      subscription: {
        endpoint: 'https://push.example.com/sub/1',
        p256dh: toBase64Url(uaPublicBytes),
        auth: toBase64Url(authSecret),
      },
      payload: { title: 'New issue ISS-1' },
      vapid,
      subject: 'https://minsky.example.com',
      fetch: async (_input, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(null, { status: 410 });
      },
    });
    expect(result).toEqual({ status: 410, gone: true });
    expect(capturedHeaders?.get('Content-Encoding')).toBe('aes128gcm');
    expect(capturedHeaders?.get('Urgency')).toBe('high');
    expect(capturedHeaders?.get('Authorization')).toMatch(/^vapid t=/);
  });
});
