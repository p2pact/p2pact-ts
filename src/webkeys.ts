// Keys a page's script cannot read out. A browser node's X25519 and Ed25519 private keys are
// WebCrypto keys with extractable:false, kept in IndexedDB as CryptoKey objects (structured
// clone): a copy of the database, or a script that reads it, gets keys it can neither export nor
// use outside this origin's page. Diffie-Hellman and signatures go through crypto.subtle; the
// handshake is async for that. The pair secrets (net-peers.json) are sealed with a
// non-extractable AES-GCM key, so the database holds no secret in the clear. This does not stop
// script running in the page (XSS) from *using* the keys — CSP and Trusted Types stay.
//
// Without WebCrypto X25519/Ed25519 (older browsers) the node falls back to the noble libraries
// with the raw key in the database, as before, and says so: Identity.protection === "bytes".
import { equal, fromBase64 } from "./bytes.js";
import { ed25519, x25519 as curve25519 } from "@noble/curves/ed25519.js";
import { Identity } from "./store.js";
import { type Signer, type StaticKey } from "./crypto.js";
import { readText, type Storage } from "./storage.js";

/** KeyVault stores structured-clonable objects (CryptoKey) by name: IdbStorage. */
export interface KeyVault {
  getObject(name: string): Promise<unknown>;
  putObject(name: string, value: unknown): Promise<void>;
}

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;

// PKCS#8 headers for a 32-byte private key (RFC 8410): the way raw seeds go into WebCrypto.
const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

function pkcs8(head: Uint8Array, key: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + 32);
  out.set(head);
  out.set(key, head.length);
  return out;
}

/** webCurves reports whether this runtime's WebCrypto does X25519 and Ed25519 with keys that
 * cannot be exported. Cached. */
let curves: Promise<boolean> | undefined;
export function webCurves(): Promise<boolean> {
  curves ??= (async () => {
    try {
      const s = subtle();
      if (!s) return false;
      const x = (await s.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
      const e = (await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
      const pub = new Uint8Array(await s.exportKey("raw", x.publicKey));
      if (pub.length !== 32) return false;
      await s.deriveBits({ name: "X25519", public: x.publicKey }, x.privateKey, 256);
      await s.sign({ name: "Ed25519" }, e.privateKey, new Uint8Array(1));
      return true;
    } catch {
      return false;
    }
  })();
  return curves;
}

export class WebStaticKey implements StaticKey {
  readonly public: Uint8Array;
  constructor(pub: Uint8Array, private priv: CryptoKey) {
    this.public = pub;
  }

  async dh(pub: Uint8Array): Promise<Uint8Array> {
    const k = await subtle().importKey("raw", pub as BufferSource, { name: "X25519" }, false, []);
    return new Uint8Array(await subtle().deriveBits({ name: "X25519", public: k }, this.priv, 256));
  }
}

export class WebSigner implements Signer {
  readonly public: Uint8Array;
  constructor(pub: Uint8Array, private priv: CryptoKey) {
    this.public = pub;
  }

  async sign(msg: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await subtle().sign({ name: "Ed25519" }, this.priv, msg as BufferSource));
  }
}

interface StoredIdentity {
  v: 1;
  x: { priv: CryptoKey; pub: Uint8Array };
  e: { priv: CryptoKey; pub: Uint8Array };
}

const sanePair = (p: unknown): p is { priv: CryptoKey; pub: Uint8Array } => {
  const o = p as { priv?: CryptoKey; pub?: Uint8Array } | undefined;
  return !!o && typeof o.priv === "object" && o.priv !== null && o.priv.extractable === false && o.pub instanceof Uint8Array && o.pub.length === 32;
};

function toIdentity(s: StoredIdentity): Identity {
  return new Identity(new WebStaticKey(s.x.pub, s.x.priv), new WebSigner(s.e.pub, s.e.priv), "webcrypto");
}

async function generate(): Promise<StoredIdentity> {
  const s = subtle();
  const x = (await s.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const e = (await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  return {
    v: 1,
    x: { priv: x.privateKey, pub: new Uint8Array(await s.exportKey("raw", x.publicKey)) },
    e: { priv: e.privateKey, pub: new Uint8Array(await s.exportKey("raw", e.publicKey)) },
  };
}

/** importLegacy turns the old net-key.json (base64 raw keys) into non-extractable keys, with
 * the same public keys — so the device keeps its address. The caller wipes the old bytes. */
async function importLegacy(f: { private?: string; sign?: string }): Promise<StoredIdentity | null> {
  if (!f.private || !f.sign) return null;
  const xp = fromBase64(f.private);
  const es = fromBase64(f.sign);
  if (xp.length !== 32 || es.length !== 32) return null;
  const s = subtle();
  const xk = await s.importKey("pkcs8", pkcs8(PKCS8_X25519, xp) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
  const ek = await s.importKey("pkcs8", pkcs8(PKCS8_ED25519, es) as BufferSource, { name: "Ed25519" }, false, ["sign"]);
  const out: StoredIdentity = {
    v: 1,
    x: { priv: xk, pub: curve25519.getPublicKey(xp) },
    e: { priv: ek, pub: ed25519.getPublicKey(es) },
  };
  xp.fill(0);
  es.fill(0);
  return out;
}

/** wipe overwrites a blob with random bytes before removing it, so that the old key does not stay
 * in a database page that is not yet reused. */
async function wipe(st: Storage, name: string): Promise<void> {
  const old = st.read(name);
  if (!old) return;
  const junk = new Uint8Array(old.length);
  globalThis.crypto.getRandomValues(junk);
  st.write(name, junk);
  await st.flush?.();
  st.remove(name);
  await st.flush?.();
}

/** loadWebIdentity opens (or makes) the device's non-extractable keys in the vault. An old
 * net-key.json is imported once (same address) and wiped. Without WebCrypto X25519/Ed25519 it
 * falls back to the bytes in net-key.json. */
export async function loadWebIdentity(vault: KeyVault, st: Storage, o: { curves?: boolean } = {}): Promise<Identity> {
  if (!(o.curves ?? (await webCurves()))) return Identity.load(st); // the fallback: noble, raw key, marked "bytes"
  const have = (await vault.getObject("identity")) as StoredIdentity | undefined;
  if (have && have.v === 1 && sanePair(have.x) && sanePair(have.e)) {
    await wipe(st, "net-key.json"); // left over from an interrupted move
    return toIdentity(have);
  }
  let legacy: { private?: string; sign?: string } = {};
  try {
    legacy = JSON.parse(readText(st, "net-key.json") ?? "");
  } catch {
    /* new device */
  }
  const made = (await importLegacy(legacy)) ?? (await generate());
  await vault.putObject("identity", made); // durable before the old bytes go
  await wipe(st, "net-key.json");
  return toIdentity(made);
}

// --- sealed blobs: pair secrets at rest ---

const MAGIC = Uint8Array.of(0x50, 0x32, 0x53, 0x31); // "P2S1"

/** wrapKey is the non-extractable AES-GCM key that seals secrets at rest. */
export async function loadWrapKey(vault: KeyVault): Promise<CryptoKey> {
  const have = (await vault.getObject("wrap")) as CryptoKey | undefined;
  if (have && typeof have === "object" && have.extractable === false) return have;
  const k = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await vault.putObject("wrap", k);
  return k;
}

const utf8 = new TextEncoder();

async function sealBlob(key: CryptoKey, name: string, data: Uint8Array): Promise<Uint8Array> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) }, key, data as BufferSource));
  const out = new Uint8Array(MAGIC.length + 12 + ct.length);
  out.set(MAGIC);
  out.set(iv, MAGIC.length);
  out.set(ct, MAGIC.length + 12);
  return out;
}

async function openBlob(key: CryptoKey, name: string, blob: Uint8Array): Promise<Uint8Array | null> {
  if (blob.length < MAGIC.length + 12 + 16 || !equal(blob.subarray(0, MAGIC.length), MAGIC)) return null;
  try {
    const iv = blob.slice(MAGIC.length, MAGIC.length + 12);
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) }, key, blob.slice(MAGIC.length + 12)));
  } catch {
    return null;
  }
}

/** SealedStorage keeps the named blobs encrypted in the inner storage; the node reads and writes
 * them synchronously from memory, and the encrypted copy follows behind (flush() waits). The
 * rest passes straight through. A blob found in the clear (an old database) is sealed on open. */
export class SealedStorage implements Storage {
  private plain = new Map<string, Uint8Array>();
  private chain: Promise<void> = Promise.resolve();
  private failed?: unknown;

  private constructor(private inner: Storage, private key: CryptoKey, private names: Set<string>) {}

  static async open(inner: Storage, key: CryptoKey, names: string[]): Promise<SealedStorage> {
    const s = new SealedStorage(inner, key, new Set(names));
    for (const name of names) {
      const raw = inner.read(name);
      if (!raw) continue;
      const pt = await openBlob(key, name, raw);
      if (pt) s.plain.set(name, pt);
      else if (raw.length >= MAGIC.length && equal(raw.subarray(0, MAGIC.length), MAGIC)) {
        throw new Error(`sealed blob ${name} cannot be opened: the key does not match`);
      } else {
        s.plain.set(name, raw); // old, in the clear: seal it now
        s.queue(name, raw);
      }
    }
    await s.flush();
    return s;
  }

  private queue(name: string, data: Uint8Array) {
    const copy = new Uint8Array(data);
    this.chain = this.chain.then(async () => {
      try {
        this.inner.write(name, await sealBlob(this.key, name, copy));
      } catch (e) {
        this.failed = e;
      }
    });
  }

  read(name: string): Uint8Array | undefined {
    if (!this.names.has(name)) return this.inner.read(name);
    const b = this.plain.get(name);
    return b && new Uint8Array(b);
  }

  write(name: string, data: Uint8Array): void {
    if (!this.names.has(name)) return this.inner.write(name, data);
    this.plain.set(name, new Uint8Array(data));
    this.queue(name, data);
  }

  remove(name: string): void {
    if (!this.names.has(name)) return this.inner.remove(name);
    this.plain.delete(name);
    this.chain = this.chain.then(() => this.inner.remove(name));
  }

  async flush(): Promise<void> {
    await this.chain;
    if (this.failed) {
      const e = this.failed;
      this.failed = undefined;
      throw e;
    }
    await this.inner.flush?.();
  }

  /** close releases the inner storage, if it has a close. */
  close(): void {
    (this.inner as { close?: () => void }).close?.();
  }
}
