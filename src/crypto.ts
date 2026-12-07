/**
 * Small Web Crypto helpers: Meta webhook signatures, token encryption at rest,
 * and signed admin sessions. Everything runs on the Workers runtime as is.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str: string): Uint8Array {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  return Uint8Array.from(atob(s + pad), (c) => c.charCodeAt(0));
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time compare of two byte arrays. Uses the Workers extension when present. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Compare two strings without leaking where (or whether their lengths) differ. */
export async function safeEqualText(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return timingSafeEqual(new Uint8Array(x), new Uint8Array(y));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/**
 * Check Meta's X-Hub-Signature-256 ("sha256=<hex>") over the raw request bytes.
 * Meta's docs only say "App Secret"; apps on the older Instagram Login sign with the
 * Instagram app secret instead, so every configured secret is tried.
 * Returns the label of the secret that matched, or null.
 */
export async function verifyMetaSignature(
  raw: ArrayBuffer,
  header: string | null,
  secrets: { label: string; value: string | undefined }[],
): Promise<string | null> {
  if (!header || !header.startsWith("sha256=")) return null;
  const given = header.slice(7).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return null;
  const givenBytes = enc.encode(given);
  for (const { label, value } of secrets) {
    if (!value) continue;
    const mac = await crypto.subtle.sign("HMAC", await hmacKey(value), raw);
    if (timingSafeEqual(enc.encode(toHex(mac)), givenBytes)) return label;
  }
  return null;
}

/* ---------------------------------------------------- keys from ENCRYPTION_KEY */

const keyCache = new Map<string, Promise<CryptoKey>>();

function masterBytes(master: string): Uint8Array {
  if (!master || master.length < 16) throw new Error("ENCRYPTION_KEY is missing or too short (use 32 random bytes, base64).");
  return enc.encode(master);
}

function derive(master: string, info: string, kind: "aes" | "hmac"): Promise<CryptoKey> {
  const id = `${kind}:${info}:${master}`;
  let p = keyCache.get(id);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", masterBytes(master), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("comment-dm"), info: enc.encode(info) },
        base,
        kind === "aes" ? { name: "AES-GCM", length: 256 } : { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        kind === "aes" ? ["encrypt", "decrypt"] : ["sign", "verify"],
      );
    })();
    keyCache.set(id, p);
  }
  return p;
}

/** Encrypt a secret (an access token) for storage. Format: v1.<iv>.<ciphertext>. */
export async function seal(master: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await derive(master, "token-v1", "aes");
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function unseal(master: string, boxed: string): Promise<string> {
  const [v, iv, ct] = boxed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("Unknown token format");
  const key = await derive(master, "token-v1", "aes");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(iv) }, key, b64urlDecode(ct));
  return dec.decode(pt);
}

/* ------------------------------------------------------------------ sessions */

export interface Session {
  sub: string; // who: "admin" in v1, a user id once there are users
  exp: number; // ms
}

async function sign(master: string, data: string): Promise<string> {
  const key = await derive(master, "session-v1", "hmac");
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

/** A short fingerprint of the admin password, so changing the password signs everyone out. */
async function passwordVersion(master: string, password: string): Promise<string> {
  return (await sign(master, `pv:${password}`)).slice(0, 16);
}

export async function createSession(master: string, password: string, sub: string, ttlMs: number): Promise<string> {
  const body = b64urlEncode(enc.encode(JSON.stringify({ sub, exp: Date.now() + ttlMs, pv: await passwordVersion(master, password) })));
  return `${body}.${await sign(master, body)}`;
}

export async function readSession(master: string, password: string, token: string | null | undefined): Promise<Session | null> {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = await sign(master, body);
  if (!timingSafeEqual(enc.encode(expected), enc.encode(sig))) return null;
  try {
    const data = JSON.parse(dec.decode(b64urlDecode(body))) as { sub?: string; exp?: number; pv?: string };
    if (!data.sub || !data.exp || data.exp < Date.now()) return null;
    if (data.pv !== (await passwordVersion(master, password))) return null;
    return { sub: data.sub, exp: data.exp };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------- known devices */

async function signDevice(master: string, data: string): Promise<string> {
  const key = await derive(master, "device-v1", "hmac");
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

/**
 * A browser that has signed in before. It isn't a session and opens nothing: it only lets
 * that browser keep trying the password while the overall sign-in limit is used up by
 * someone else. Signed with the encryption key alone, so changing the password keeps it.
 */
export async function createDeviceToken(master: string, ttlMs: number): Promise<string> {
  const body = b64urlEncode(enc.encode(JSON.stringify({ d: b64urlEncode(crypto.getRandomValues(new Uint8Array(12))), exp: Date.now() + ttlMs })));
  return `${body}.${await signDevice(master, body)}`;
}

export async function readDeviceToken(master: string, token: string | null | undefined): Promise<boolean> {
  if (!token) return false;
  const [body, sig] = token.split(".");
  if (!body || !sig) return false;
  if (!timingSafeEqual(enc.encode(await signDevice(master, body)), enc.encode(sig))) return false;
  try {
    const data = JSON.parse(dec.decode(b64urlDecode(body))) as { exp?: number };
    return typeof data.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}
