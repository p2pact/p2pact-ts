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
import { equal, fromBase64, toBase64 } from "./bytes.js";
import { ed25519, x25519 as curve25519 } from "@noble/curves/ed25519.js";
import { Identity } from "./store.js";
import { x25519Keypair, type Signer, type StaticKey } from "./crypto.js";
import { readText, type Storage } from "./storage.js";

/** KeyVault stores structured-clonable objects (CryptoKey) by name: IdbStorage. */
export interface KeyVault {
  getObject(name: string): Promise<unknown>;
  putObject(name: string, value: unknown): Promise<void>;
  /** store unless present, atomically; returns what is stored (two tabs agree on one key) */
  putObjectIfAbsent?(name: string, value: unknown): Promise<unknown>;
  /** blob + `sealed` record in one transaction, if the record is still `expect` (IdbStorage) */
  commitSealed?(name: string | null, blob: Uint8Array | null, expect: unknown, meta: unknown): Promise<boolean>;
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

/** WebKeysError: the keys cannot be used as they should (the device has a WebCrypto identity and
 * this runtime cannot use it): the application tells the person, it does not make a new identity. */
export class WebKeysError extends Error {
  override name = "WebKeysError";
}

/** SealedStorageError: a sealed blob cannot be trusted or opened (wrong key, a clear or older copy
 * put in its place). The UI can offer to forget the pairs ("reset pairs") and pair again. */
export class SealedStorageError extends Error {
  override name = "SealedStorageError";
}

/** probe: does this runtime's WebCrypto do X25519 and Ed25519, with keys that cannot be exported
 * and with raw keys imported as PKCS#8 (what moving an old identity needs)? */
async function probe(): Promise<boolean> {
  try {
    const s = subtle();
    if (!s) return false;
    const x = (await s.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
    const e = (await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const pub = new Uint8Array(await s.exportKey("raw", x.publicKey));
    if (pub.length !== 32) return false;
    await s.deriveBits({ name: "X25519", public: x.publicKey }, x.privateKey, 256);
    await s.sign({ name: "Ed25519" }, e.privateKey, new Uint8Array(1));
    const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
    await s.importKey("pkcs8", pkcs8(PKCS8_X25519, seed) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
    await s.importKey("pkcs8", pkcs8(PKCS8_ED25519, seed) as BufferSource, { name: "Ed25519" }, false, ["sign"]);
    return true;
  } catch {
    return false;
  }
}

/** resetWebCurves forgets a remembered pass (tests). */
export function resetWebCurves() {
  curvesOk = false;
}

/** webCurves reports whether the probe passes. Only a pass is remembered: a failure may be
 * temporary (a locked-down moment, a worker), so it is probed again next time. */
let curvesOk = false;
export async function webCurves(): Promise<boolean> {
  if (curvesOk) return true;
  curvesOk = await probe();
  return curvesOk;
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
 * the same public keys — so the device keeps its address. An X25519 key without a usable Ed25519
 * seed keeps its X25519 (the address) and gets a new signing key. It throws when what was
 * imported does not behave as the original (the caller then keeps the old bytes untouched);
 * null — there is no old key. The caller wipes the old bytes. */
async function importLegacy(f: { private?: string; public?: string; sign?: string }): Promise<StoredIdentity | null> {
  const xp = f.private ? fromBase64(f.private) : new Uint8Array(0);
  if (xp.length !== 32) return null;
  const es = f.sign ? fromBase64(f.sign) : new Uint8Array(0);
  const s = subtle();
  const xpub = curve25519.getPublicKey(xp);
  if (f.public && !equal(fromBase64(f.public), xpub)) throw new Error("net-key.json: private and public keys do not match");
  const xk = await s.importKey("pkcs8", pkcs8(PKCS8_X25519, xp) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
  // the imported key must do what the bytes do
  const other = x25519Keypair();
  const got = new Uint8Array(await s.deriveBits({ name: "X25519", public: await s.importKey("raw", other.public as BufferSource, { name: "X25519" }, false, []) }, xk, 256));
  if (!equal(got, curve25519.getSharedSecret(xp, other.public))) throw new Error("imported X25519 key differs from the original");
  let e: { priv: CryptoKey; pub: Uint8Array };
  if (es.length === 32) {
    const ek = await s.importKey("pkcs8", pkcs8(PKCS8_ED25519, es) as BufferSource, { name: "Ed25519" }, false, ["sign"]);
    const epub = ed25519.getPublicKey(es);
    const msg = globalThis.crypto.getRandomValues(new Uint8Array(32));
    if (!ed25519.verify(new Uint8Array(await s.sign({ name: "Ed25519" }, ek, msg as BufferSource)), msg, epub)) throw new Error("imported Ed25519 key differs from the original");
    e = { priv: ek, pub: epub };
  } else {
    e = (await generate()).e; // no usable signing key in the old file: only the address matters
  }
  xp.fill(0);
  es.fill(0);
  return { v: 1, x: { priv: xk, pub: xpub }, e };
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

/** withLock runs fn under a Web Lock when the runtime has them, so that two tabs opening one
 * database do not each make an identity. */
async function withLock<T>(name: string | undefined, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request<R>(n: string, f: () => Promise<R>): Promise<R> } } }).navigator?.locks;
  return name && locks ? locks.request(name, fn) : fn();
}

/** loadWebIdentity opens (or makes) the device's non-extractable keys in the vault. An old
 * net-key.json is imported once (same address) and wiped only after the import is checked. If
 * the runtime cannot do WebCrypto X25519/Ed25519 (or an import fails), a device that has no
 * WebCrypto identity yet keeps the bytes in net-key.json (the noble path, protection "bytes");
 * one that has it throws WebKeysError — it never silently gets a new identity. */
export async function loadWebIdentity(vault: KeyVault, st: Storage, o: { curves?: boolean; lock?: string } = {}): Promise<Identity> {
  return withLock(o.lock, async () => {
    const have = (await vault.getObject("identity")) as StoredIdentity | undefined;
    const stored = have && have.v === 1 && sanePair(have.x) && sanePair(have.e) ? have : undefined;
    if (!(o.curves ?? (await webCurves()))) {
      if (have) throw new WebKeysError("this browser cannot use the device's WebCrypto keys (X25519/Ed25519): not making a new identity");
      return Identity.load(st); // the fallback: noble, raw key, marked "bytes"
    }
    if (stored) {
      await wipe(st, "net-key.json"); // left over from an interrupted move
      return toIdentity(stored);
    }
    if (have) throw new WebKeysError("the stored device keys are damaged: not making a new identity");
    let legacy: { private?: string; public?: string; sign?: string } = {};
    try {
      legacy = JSON.parse(readText(st, "net-key.json") ?? "");
    } catch {
      /* new device */
    }
    let made: StoredIdentity | null;
    try {
      made = await importLegacy(legacy);
    } catch {
      return Identity.load(st); // the import did not check out: the old bytes stay, nothing is lost
    }
    made ??= await generate();
    await vault.putObject("identity", made); // durable before the old bytes go
    await wipe(st, "net-key.json");
    return toIdentity(made);
  });
}

// --- sealed blobs: pair secrets at rest ---

const MAGIC = Uint8Array.of(0x50, 0x32, 0x53, 0x31); // "P2S1"
const HEAD = MAGIC.length + 4 + 12; // magic, generation (u32 BE), IV

/** wrapKey is the non-extractable AES-GCM key that seals secrets at rest. */
export async function loadWrapKey(vault: KeyVault): Promise<CryptoKey> {
  const have = (await vault.getObject("wrap")) as CryptoKey | undefined;
  if (have && typeof have === "object" && have.extractable === false) return have;
  const k = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  if (vault.putObjectIfAbsent) {
    const got = (await vault.putObjectIfAbsent("wrap", k)) as CryptoKey;
    if (got && typeof got === "object" && got.extractable === false) return got; // another tab may have won
  }
  await vault.putObject("wrap", k);
  return k;
}

/** the non-extractable HMAC key that signs the `sealed` record */
async function loadMacKey(vault: KeyVault): Promise<CryptoKey> {
  const have = (await vault.getObject("mac")) as CryptoKey | undefined;
  if (have && typeof have === "object" && have.extractable === false) return have;
  const k = await subtle().generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  if (vault.putObjectIfAbsent) {
    const got = (await vault.putObjectIfAbsent("mac", k)) as CryptoKey;
    if (got && typeof got === "object" && got.extractable === false) return got;
  }
  await vault.putObject("mac", k);
  return k;
}

const utf8 = new TextEncoder();
const aad = (name: string, gen: number) => utf8.encode(`${name}\0${gen}`);

async function sealBlob(key: CryptoKey, name: string, gen: number, data: Uint8Array): Promise<Uint8Array> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: aad(name, gen) }, key, data as BufferSource));
  const out = new Uint8Array(HEAD + ct.length);
  out.set(MAGIC);
  new DataView(out.buffer).setUint32(MAGIC.length, gen);
  out.set(iv, MAGIC.length + 4);
  out.set(ct, HEAD);
  return out;
}

const isSealed = (b: Uint8Array) => b.length >= MAGIC.length && equal(b.subarray(0, MAGIC.length), MAGIC);

async function openBlob(key: CryptoKey, name: string, blob: Uint8Array): Promise<{ gen: number; data: Uint8Array } | null> {
  if (blob.length < HEAD + 16 || !isSealed(blob)) return null;
  const gen = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(MAGIC.length);
  try {
    const iv = blob.slice(MAGIC.length + 4, HEAD);
    const data = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv, additionalData: aad(name, gen) }, key, blob.slice(HEAD)));
    return { gen, data };
  } catch {
    return null;
  }
}

interface SealMeta {
  v: 1;
  gens: Record<string, number>;
  mac: string; // base64 HMAC of the counters under a non-extractable key
}

const macInput = (gens: Record<string, number>) =>
  utf8.encode("p2pact-sealed\0" + JSON.stringify(Object.keys(gens).sort().map((k) => [k, gens[k]])));

/** SealedStorage keeps the named blobs encrypted in the inner storage; the node reads and writes
 * them synchronously from memory, and the encrypted copy follows behind (flush() waits). The
 * rest passes straight through.
 *
 * Once anything is sealed, a `sealed` record in the vault says so, with a generation counter per
 * blob (also in the blob's AAD) signed with a non-extractable HMAC key: a blob in the clear is
 * then refused (no downgrade), and so is one older than the counter (no rollback to a copy with a
 * revoked pair); a sealed blob with no record, or a record whose signature fails, is refused too.
 * Blob and record are written in one IndexedDB transaction, and a generation is max(stored, own)
 * + 1 read before the write, so two tabs on one database do not fall out of step. A blob found
 * in the clear before any sealing (an old database) is sealed on open. Failures throw
 * SealedStorageError. */
export class SealedStorage implements Storage {
  private plain = new Map<string, Uint8Array>();
  private gens: Record<string, number> = {};
  private chain: Promise<void> = Promise.resolve();
  private failed?: unknown;
  private mac!: CryptoKey;

  private constructor(private inner: Storage, private key: CryptoKey, private names: Set<string>, private vault: KeyVault) {}

  private async readMeta(): Promise<SealMeta | undefined> {
    const m = (await this.vault.getObject("sealed")) as SealMeta | undefined;
    if (m === undefined) return undefined;
    if (!m || m.v !== 1 || !m.gens || typeof m.gens !== "object" || typeof m.mac !== "string") throw new SealedStorageError("the sealed-blob record is damaged");
    const ok = await subtle().verify("HMAC", this.mac, fromBase64(m.mac) as BufferSource, macInput(m.gens) as BufferSource);
    if (!ok) throw new SealedStorageError("the sealed-blob record does not verify: it was changed or does not belong to this key");
    return m;
  }

  private async signMeta(gens: Record<string, number>): Promise<SealMeta> {
    const sig = new Uint8Array(await subtle().sign("HMAC", this.mac, macInput(gens) as BufferSource));
    return { v: 1, gens, mac: toBase64(sig) };
  }

  static async open(inner: Storage, key: CryptoKey, names: string[], vault: KeyVault): Promise<SealedStorage> {
    const s = new SealedStorage(inner, key, new Set(names), vault);
    s.mac = await loadMacKey(vault);
    let meta: SealMeta | undefined;
    for (let attempt = 0; ; attempt++) {
      meta = await s.readMeta();
      s.gens = meta ? { ...meta.gens } : {};
      s.plain.clear();
      try {
        await s.load(meta);
        break;
      } catch (e) {
        // another tab may have sealed a newer blob between our read of the files and of the record
        const r = inner as { reload?: () => Promise<void> };
        if (attempt < 2 && e instanceof SealedStorageError && /rolled back/.test(e.message) && r.reload) {
          await r.reload();
          continue;
        }
        throw e;
      }
    }
    if (!meta) s.chain = s.chain.then(() => s.commit(null, null));
    await s.flush();
    return s;
  }

  private async load(meta: SealMeta | undefined) {
    for (const name of this.names) {
      const raw = this.inner.read(name);
      if (!raw) continue;
      if (isSealed(raw)) {
        if (!meta) throw new SealedStorageError(`sealed blob ${name} has no counter record: refusing it`);
        const o = await openBlob(this.key, name, raw);
        if (!o) throw new SealedStorageError(`sealed blob ${name} cannot be opened: the key does not match or the blob is damaged`);
        if (o.gen < (this.gens[name] ?? 0)) throw new SealedStorageError(`sealed blob ${name} is older than the last one written: rolled back`);
        this.gens[name] = o.gen;
        this.plain.set(name, o.data);
      } else if (meta) {
        throw new SealedStorageError(`blob ${name} is in the clear although it was sealed: refusing the downgrade`);
      } else {
        this.plain.set(name, raw); // old, in the clear, nothing sealed yet: seal it now
        this.queue(name, raw);
      }
    }
  }

  /** commit seals `data` under the next generation and writes it with the record, in one
   * transaction when the vault can; a tab that lost the race to another goes again. */
  private async commit(name: string | null, data: Uint8Array | null) {
    for (let i = 0; i < 20; i++) {
      const stored = await this.readMeta();
      const gens = { ...(stored?.gens ?? {}) };
      for (const [k, v] of Object.entries(this.gens)) gens[k] = Math.max(gens[k] ?? 0, v);
      let blob: Uint8Array | null = null;
      if (name !== null) {
        gens[name] = (gens[name] ?? 0) + 1;
        if (data) blob = await sealBlob(this.key, name, gens[name], data);
      }
      const meta = await this.signMeta(gens);
      if (this.vault.commitSealed && (this.inner as unknown) === this.vault) {
        if (!(await this.vault.commitSealed(name, blob, stored ?? null, meta))) continue;
      } else {
        // no transaction over both: the blob first, then the record; a crash between leaves a
        // blob newer than the record, which opens
        if (name !== null) {
          if (blob) this.inner.write(name, blob);
          else this.inner.remove(name);
        }
        await this.vault.putObject("sealed", meta);
      }
      this.gens = gens;
      return;
    }
    throw new SealedStorageError("could not write the sealed blob: the database keeps changing under us");
  }

  private queue(name: string, data: Uint8Array | null) {
    const copy = data && new Uint8Array(data);
    this.chain = this.chain.then(async () => {
      try {
        await this.commit(name, copy);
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
    this.queue(name, null);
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
