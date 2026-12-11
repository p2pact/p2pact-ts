// Non-extractable keys in a browser node (webkeys.ts): the wire does not change, an old identity
// moves over with the same address, and the database holds no raw key bytes or pair secrets.
// WebCrypto X25519/Ed25519 is in Node (>= 22); the noble fallback is run by forcing it off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { ed25519 } from "@noble/curves/ed25519.js";
import { fromBase64, hex, toBase64 } from "../src/bytes.js";
import { decode } from "../src/cbor.js";
import { zlibCodec } from "../src/compress-node.js";
import { address, ed25519Sign, x25519, x25519Keypair } from "../src/crypto.js";
import { Handshake } from "../src/noise.js";
import { Node } from "../src/node-fs.js";
import { IdbBlockedError, IdbStorage } from "../src/storage-idb.js";
import { Identity, Invite } from "../src/store.js";
import { loadWebIdentity, loadWrapKey, SealedStorage, WebStaticKey, webCurves } from "../src/webkeys.js";
import { eventually, tmp } from "./util.js";

const subtle = globalThis.crypto.subtle;
const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

/** dump lists everything an IndexedDB database holds, as bytes and text, for a search for secrets. */
async function dump(idb: IDBFactory, name: string): Promise<{ bytes: Uint8Array[]; keys: CryptoKey[] }> {
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = idb.open(name);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const bytes: Uint8Array[] = [];
  const keys: CryptoKey[] = [];
  const visit = (v: unknown) => {
    if (v instanceof Uint8Array) bytes.push(v);
    else if (v instanceof ArrayBuffer) bytes.push(new Uint8Array(v));
    else if (typeof v === "string") bytes.push(new TextEncoder().encode(v));
    else if (v && typeof v === "object" && "algorithm" in v && "extractable" in v) keys.push(v as CryptoKey);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  for (const store of Array.from(db.objectStoreNames)) {
    const tx = db.transaction(store, "readonly").objectStore(store);
    const [ks, vs] = await Promise.all([
      new Promise<unknown[]>((r) => { const q = tx.getAllKeys(); q.onsuccess = () => r(q.result); }),
      new Promise<unknown[]>((r) => { const q = tx.getAll(); q.onsuccess = () => r(q.result); }),
    ]);
    ks.forEach(visit);
    vs.forEach(visit);
  }
  db.close();
  return { bytes, keys };
}

/** has: some record contains the needle, raw, as hex or as base64 (any alignment of a text hit). */
function has(haystack: Uint8Array[], needle: Uint8Array): boolean {
  const forms = [needle, new TextEncoder().encode(hex(needle)), new TextEncoder().encode(toBase64(needle)), new TextEncoder().encode(toBase64(needle).replace(/=+$/, ""))];
  return haystack.some((h) => forms.some((f) => Buffer.from(h).includes(Buffer.from(f))));
}

test("WebCrypto does X25519 and Ed25519 here, and a key made for it cannot be exported", async () => {
  assert.equal(await webCurves(), true);
  const k = (await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  await assert.rejects(subtle.exportKey("pkcs8", k.privateKey));
  await assert.rejects(subtle.exportKey("jwk", k.privateKey));
});

test("a non-extractable key does the same DH and signature as the noble bytes (the wire is the same)", async () => {
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const soft = x25519Keypair(seed);
  const pk = new Uint8Array(48);
  pk.set(PKCS8_X25519);
  pk.set(seed, PKCS8_X25519.length);
  const priv = await subtle.importKey("pkcs8", pk, { name: "X25519" }, false, ["deriveBits"]);
  const web = new WebStaticKey(soft.public, priv);
  for (let i = 0; i < 20; i++) {
    const other = x25519Keypair();
    assert.deepEqual(await web.dh(other.public), x25519(soft.private, other.public));
  }
  // Ed25519 is deterministic: the same seed gives the same signature
  const es = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const id = (await import("../src/webkeys.js")) as typeof import("../src/webkeys.js");
  const vault = new Map<string, unknown>();
  const st = new (await import("../src/storage.js")).MemoryStorage();
  st.write("net-key.json", new TextEncoder().encode(JSON.stringify({ private: toBase64(seed), public: toBase64(soft.public), sign: toBase64(es) })));
  const ident = await id.loadWebIdentity({ getObject: async (n) => vault.get(n), putObject: async (n, v) => void vault.set(n, v) }, st);
  assert.equal(ident.protection, "webcrypto");
  assert.equal(ident.addr, address(soft.public), "the same address after the move");
  assert.deepEqual(ident.sign.public, ed25519.getPublicKey(es));
  const msg = new TextEncoder().encode("hello");
  assert.deepEqual(await ident.sign.sign(msg), ed25519Sign(es, msg));
  assert.equal(st.read("net-key.json"), undefined, "the old bytes are gone");
});

test("a handshake with a non-extractable static key against one with bytes completes (IK and XXpsk2)", async () => {
  const a = x25519Keypair();
  const b = x25519Keypair();
  const k = (await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const w = new WebStaticKey(new Uint8Array(await subtle.exportKey("raw", k.publicKey)), k.privateKey);
  const soft = { public: b.public, dh: async (p: Uint8Array) => x25519(b.private, p) };
  void a;
  const prologue = new TextEncoder().encode("p2pact/1");
  for (const [web, init] of [[true, true], [true, false]] as const) {
    const ini = new Handshake({ pattern: "IK", initiator: true, prologue, s: web && init ? w : soft, rs: (web && init ? soft : w).public });
    const res = new Handshake({ pattern: "IK", initiator: false, prologue, s: web && init ? soft : w });
    const m1 = await ini.writeMessage(Uint8Array.of(1, 2, 3));
    assert.deepEqual(await res.readMessage(m1), Uint8Array.of(1, 2, 3));
    const m2 = await res.writeMessage(Uint8Array.of(9));
    assert.deepEqual(await ini.readMessage(m2), Uint8Array.of(9));
    const msg = Uint8Array.of(7, 7);
    assert.deepEqual(res.ciphers![0].decrypt(new Uint8Array(0), ini.ciphers![0].encrypt(new Uint8Array(0), msg)), msg);
  }
  const psk = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const ini = new Handshake({ pattern: "XXpsk2", initiator: true, prologue, s: w, psk });
  const res = new Handshake({ pattern: "XXpsk2", initiator: false, prologue, s: soft, psk });
  await res.readMessage(await ini.writeMessage());
  await ini.readMessage(await res.writeMessage(Uint8Array.of(1)));
  await res.readMessage(await ini.writeMessage(Uint8Array.of(2)));
  assert.deepEqual(res.rs, w.public);
  assert.deepEqual(ini.rs, b.public);
});

async function webNode(idb: IDBFactory, db: string, curves?: boolean) {
  const base = await IdbStorage.open(db, idb);
  const identity = await loadWebIdentity(base, base, { curves });
  const st = await SealedStorage.open(base, await loadWrapKey(base), ["net-peers.json"], base);
  const n = new Node(st, "Browser", { codec: zlibCodec, identity });
  await n.listenUDP("127.0.0.1:0");
  n.handle(64, 1, (_p, args) => [decode(args[0])]);
  n.start();
  return { n, st, base };
}

async function mac(): Promise<Node> {
  const m = new Node(tmp(), "Mac");
  await m.listenUDP("127.0.0.1:0");
  m.handle(64, 1, (_p, args) => [decode(args[0])]);
  m.start();
  return m;
}

for (const curves of [true, false]) {
  test(`${curves ? "WebCrypto" : "noble fallback"}: an old identity moves over with the same address; pairing, calls and a restart work; no raw key or pair secret in IndexedDB`, async () => {
    const idb = new IDBFactory();
    const db = "move-" + curves;
    // an old browser database: net-key.json with the raw keys, as it was
    const old = await IdbStorage.open(db, idb);
    const legacy = Identity.load(old);
    const oldAddr = legacy.addr;
    const f = JSON.parse(new TextDecoder().decode(old.read("net-key.json")!)) as { private: string; sign: string };
    const secrets = [fromBase64(f.private), fromBase64(f.sign)];
    await old.flush();
    old.close();
    assert.equal(has((await dump(idb, db)).bytes, secrets[0]), true, "the check finds a raw key where there is one");

    let { n, st, base } = await webNode(idb, db, curves);
    const m = await mac();
    try {
      assert.equal(n.id.addr, oldAddr, "the node keeps its address after the move");
      assert.equal(n.id.protection, curves ? "webcrypto" : "bytes");
      const inv = Invite.parse(m.invite(60_000).toString());
      const p = await n.join(inv, 10_000);
      assert.equal(p.addr, m.id.addr);
      await eventually("the Mac knows the browser", () => !!m.trust.get(n.id.addr));
      const data = new Uint8Array(3000).fill(5);
      assert.deepEqual(decode((await n.call(m.id.addr, 64, 1, data))[0]), data);
      assert.deepEqual(decode((await m.call(n.id.addr, 64, 1, data))[0]), data);

      const pairSecret = n.trust.get(m.id.addr)!.pairSecret;
      await st.flush();
      n.close();
      base.close();

      const dumped = await dump(idb, db);
      if (curves) {
        for (const s of secrets) assert.equal(has(dumped.bytes, s), false, "a raw private key is in IndexedDB");
        assert.ok(dumped.keys.length >= 3, "CryptoKeys are stored");
        for (const k of dumped.keys) if (k.type === "private" || k.type === "secret") assert.equal(k.extractable, false);
      }
      assert.equal(has(dumped.bytes, pairSecret), false, "a pair secret is in IndexedDB in the clear");

      // a restart: the same keys from IndexedDB, the pair secret unsealed, and the Mac still answers
      ({ n, st, base } = await webNode(idb, db, curves));
      assert.equal(n.id.addr, oldAddr);
      assert.deepEqual(n.trust.get(m.id.addr)!.pairSecret, pairSecret);
      const again = new Uint8Array(64).fill(3);
      assert.deepEqual(decode((await n.call(m.id.addr, 64, 1, again))[0]), again);
    } finally {
      n.close();
      m.close();
    }
  });
}

test("a pair secret stored in the clear by an old version is sealed when the database opens", async () => {
  const idb = new IDBFactory();
  const base = await IdbStorage.open("clear", idb);
  const secret = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const peers = [{ addr: "x", key: toBase64(new Uint8Array(32)), name: "m", pair_secret: toBase64(secret), hints: {}, added: 1 }];
  base.write("net-peers.json", new TextEncoder().encode(JSON.stringify(peers)));
  await base.flush();
  const sealed = await SealedStorage.open(base, await loadWrapKey(base), ["net-peers.json"], base);
  assert.equal(JSON.parse(new TextDecoder().decode(sealed.read("net-peers.json")!))[0].pair_secret, toBase64(secret), "the node reads it as before");
  await sealed.flush();
  base.close();
  assert.equal(has((await dump(idb, "clear")).bytes, secret), false);
});

test("a sealed blob is bound to its name and to the key", async () => {
  const idb = new IDBFactory();
  const base = await IdbStorage.open("bound", idb);
  const key = await loadWrapKey(base);
  const s = await SealedStorage.open(base, key, ["net-peers.json", "other"], base);
  s.write("net-peers.json", new TextEncoder().encode("[]"));
  await s.flush();
  base.write("other", base.read("net-peers.json")!); // a blob moved to another name
  await assert.rejects(SealedStorage.open(base, key, ["other"], base), /cannot be opened/);
  const other = (await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
  await assert.rejects(SealedStorage.open(base, other, ["net-peers.json"], base), /cannot be opened/);
  base.close();
});

// --- the audit's points ---

import { SealedStorageError, WebKeysError, resetWebCurves } from "../src/webkeys.js";
import { MemoryStorage } from "../src/storage.js";

const legacyFile = (o: Record<string, string>) => new TextEncoder().encode(JSON.stringify(o));
const vaultOf = () => {
  const m = new Map<string, unknown>();
  return { m, v: { getObject: async (n: string) => m.get(n), putObject: async (n: string, x: unknown) => void m.set(n, x) } };
};

test("1: a device with a WebCrypto identity never gets a new one by a silent fallback; a failed probe is not remembered", async () => {
  const { m, v } = vaultOf();
  const st = new MemoryStorage();
  const first = await loadWebIdentity(v, st);
  const kept = m.get("identity");
  await assert.rejects(loadWebIdentity(v, st, { curves: false }), WebKeysError);
  assert.equal(m.get("identity"), kept, "the stored identity is untouched");
  assert.equal(st.read("net-key.json"), undefined, "no new identity in the old file either");
  // the probe: a failure now does not stick
  resetWebCurves();
  const orig = subtle.generateKey;
  (subtle as unknown as { generateKey: unknown }).generateKey = async () => { throw new Error("locked"); };
  try {
    assert.equal(await webCurves(), false);
  } finally {
    delete (subtle as unknown as { generateKey?: unknown }).generateKey;
    assert.equal(subtle.generateKey, orig);
  }
  assert.equal(await webCurves(), true, "probed again, not cached as a failure");
  assert.equal((await loadWebIdentity(v, st)).addr, first.addr);
});

test("2: an old file with the X25519 key and no usable signing seed keeps its address; a failed check loses nothing", async () => {
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const pub = x25519Keypair(seed).public;
  for (const sign of [undefined, toBase64(new Uint8Array(16)), "!!"]) {
    const { m, v } = vaultOf();
    const st = new MemoryStorage();
    st.write("net-key.json", legacyFile({ private: toBase64(seed), public: toBase64(pub), ...(sign ? { sign } : {}) }));
    const id = await loadWebIdentity(v, st);
    assert.equal(id.addr, address(pub), "the address survives");
    assert.equal(id.protection, "webcrypto");
    assert.equal(id.sign.public.length, 32);
    assert.equal(ed25519.verify(await id.sign.sign(Uint8Array.of(1)), Uint8Array.of(1), id.sign.public), true);
    assert.ok(m.has("identity"));
    assert.equal(st.read("net-key.json"), undefined);
  }
  // the public key in the file does not match the private one: nothing is imported, nothing erased
  const { m, v } = vaultOf();
  const st = new MemoryStorage();
  const bad = legacyFile({ private: toBase64(seed), public: toBase64(new Uint8Array(32).fill(1)), sign: toBase64(seed) });
  st.write("net-key.json", bad);
  const id = await loadWebIdentity(v, st);
  assert.equal(id.protection, "bytes");
  assert.equal(m.has("identity"), false);
  assert.deepEqual(st.read("net-key.json"), bad, "the old file is untouched");
});

test("2: if WebCrypto cannot import PKCS#8 raw keys, the probe fails and the old key stays (noble path)", async () => {
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const { m, v } = vaultOf();
  const st = new MemoryStorage();
  st.write("net-key.json", legacyFile({ private: toBase64(seed), public: toBase64(x25519Keypair(seed).public), sign: toBase64(seed) }));
  resetWebCurves();
  const orig = subtle.importKey;
  (subtle as unknown as { importKey: unknown }).importKey = async (fmt: string, ...rest: unknown[]) => {
    if (fmt === "pkcs8") throw new Error("no pkcs8");
    return (orig as (...a: unknown[]) => unknown).call(subtle, fmt, ...rest);
  };
  try {
    const id = await loadWebIdentity(v, st);
    assert.equal(id.protection, "bytes");
    assert.equal(id.addr, address(x25519Keypair(seed).public), "same address, key kept");
    assert.equal(m.has("identity"), false);
    assert.ok(st.read("net-key.json"));
  } finally {
    delete (subtle as unknown as { importKey?: unknown }).importKey;
    resetWebCurves();
  }
});

test("4, 5: after sealing, a blob in the clear is refused; so is an older sealed copy; the error is SealedStorageError", async () => {
  const idb = new IDBFactory();
  const base = await IdbStorage.open("gen", idb);
  const key = await loadWrapKey(base);
  const t = (x: string) => new TextEncoder().encode(x);
  const s = await SealedStorage.open(base, key, ["net-peers.json"], base);
  s.write("net-peers.json", t("[peer1]"));
  await s.flush();
  const old = new Uint8Array(base.read("net-peers.json")!);
  s.write("net-peers.json", t("[]")); // the peer is revoked
  await s.flush();
  assert.deepEqual(await SealedStorage.open(base, key, ["net-peers.json"], base).then((x) => x.read("net-peers.json")), t("[]"), "the latest opens");
  base.write("net-peers.json", old); // a rollback to the copy with the revoked peer
  await base.flush();
  await assert.rejects(SealedStorage.open(base, key, ["net-peers.json"], base), (e: Error) => e instanceof SealedStorageError && /rolled back/.test(e.message));
  base.write("net-peers.json", t('[{"pair_secret":"x"}]')); // a downgrade to the clear
  await assert.rejects(SealedStorage.open(base, key, ["net-peers.json"], base), (e: Error) => e instanceof SealedStorageError && /downgrade/.test(e.message));
  const other = (await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
  await assert.rejects(SealedStorage.open(base, other, ["net-peers.json"], base), SealedStorageError);
  base.close();
});

test("6: handshake packets are checked before the queue and the queue is bounded", async () => {
  const n = new Node(tmp(), "N");
  const priv = n as unknown as { initQueued: number; knownQueued: number; hs: Map<number, unknown>; invites: Map<string, unknown> };
  try {
    const pkt = (type: number, len: number) => { const b = new Uint8Array(len); for (let o = 0; o < len; o += 32768) globalThis.crypto.getRandomValues(b.subarray(o, Math.min(len, o + 32768))); b[0] = type; return b; };
    const from = { road: { send() {}, close() {} }, addr: "x" } as never;
    for (let i = 0; i < 500; i++) {
      n.receive(pkt(1, 20), from); // too short for an init
      n.receive(pkt(2, 200), from); // a reply to nothing
      n.receive(pkt(3, 200), from); // an invite nobody made
      n.receive(pkt(4, 200), from);
      n.receive(pkt(5, 200), from);
      n.receive(pkt(1, 1 << 20), from); // too big
    }
    assert.equal(priv.initQueued + priv.knownQueued, 0, "nothing implausible is queued");
    for (let i = 0; i < 1000; i++) n.receive(pkt(1, 200), from);
    assert.ok(priv.initQueued > 0 && priv.initQueued <= 32, `pInit queue depth ${priv.initQueued}`);
    // junk pInit fills its own limit; a reply to a handshake we know still gets in
    priv.hs.set(77, { pair: false, hs: null, at: Date.now(), early: [] });
    const resp = pkt(2, 200);
    new DataView(resp.buffer).setUint32(1, 77);
    n.receive(resp, from);
    assert.equal(priv.knownQueued, 1, "a pResp to a known handshake is outside the pInit limit");
    priv.hs.delete(77);
    await eventually("the queue drains", () => priv.initQueued === 0 && priv.knownQueued === 0);
    // an invite that has expired is not queued, judged by the clock now
    const inv = n.invite(1);
    await new Promise((r) => setTimeout(r, 20));
    const p1 = pkt(3, 200);
    p1.set(inv.id, 1);
    n.receive(p1, from);
    assert.equal(priv.initQueued + priv.knownQueued, 0);
  } finally {
    n.close();
  }
});

test("7: starting a connection holds its handshake before the async DH, so at most 3 are pending", async () => {
  const a = new Node(tmp(), "A");
  const b = new Node(tmp(), "B");
  try {
    await a.befriend({ addr: b.id.addr, key: b.id.key.public, name: "B", pairSecret: new Uint8Array(32), hints: { udp: ["127.0.0.1:1"] }, added: 0 });
    const priv = a as unknown as { hs: Map<number, unknown>; peers: Map<string, { lastInit: number }>; startInit(now: number, peer: string, ps: unknown, f: null): void; peerState(p: string): { lastInit: number } };
    const ps = priv.peerState(b.id.addr);
    priv.startInit(Date.now(), b.id.addr, ps, null);
    assert.equal(priv.hs.size, 1, "held at once");
    for (let i = 0; i < 12; i++) {
      ps.lastInit = 0;
      priv.startInit(Date.now(), b.id.addr, ps, null); // all before any DH finishes
    }
    assert.ok(priv.hs.size <= 3, `${priv.hs.size} pending`);
  } finally {
    a.close();
    b.close();
  }
});

test("8: a newer version in another tab is not blocked by our connection", async () => {
  const idb = new IDBFactory();
  const a = await IdbStorage.open("ver", idb);
  const up = await new Promise<IDBDatabase>((res, rej) => {
    const r = idb.open("ver", 3);
    r.onupgradeneeded = () => {};
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error("blocked: our connection did not close"));
  });
  up.close();
  a.close();
});

test("8: two tabs opening one database under a Web Lock end up with one identity", async () => {
  const idb = new IDBFactory();
  const nav = globalThis.navigator as unknown as { locks?: unknown };
  let tail: Promise<unknown> = Promise.resolve();
  Object.defineProperty(nav, "locks", {
    configurable: true,
    value: { request: (_n: string, f: () => Promise<unknown>) => { const r = tail.then(f); tail = r.catch(() => {}); return r; } },
  });
  try {
    const [s1, s2] = await Promise.all([IdbStorage.open("tabs", idb), IdbStorage.open("tabs", idb)]);
    const [i1, i2] = await Promise.all([loadWebIdentity(s1, s1, { lock: "p2pact-id:tabs" }), loadWebIdentity(s2, s2, { lock: "p2pact-id:tabs" })]);
    assert.equal(i1.addr, i2.addr);
    s1.close();
    s2.close();
  } finally {
    delete (nav as { locks?: unknown }).locks;
  }
});

test("A: two tabs on one database keep sealing without losing the pairs", async () => {
  const idb = new IDBFactory();
  const t = (x: string) => new TextEncoder().encode(x);
  const a = await IdbStorage.open("tabs", idb);
  const b = await IdbStorage.open("tabs", idb);
  const key = await loadWrapKey(a);
  const sa = await SealedStorage.open(a, key, ["net-peers.json"], a);
  const sb = await SealedStorage.open(b, await loadWrapKey(b), ["net-peers.json"], b);
  for (let i = 0; i < 6; i++) {
    sa.write("net-peers.json", t("a" + i));
    sb.write("net-peers.json", t("b" + i)); // both write at once
  }
  await Promise.all([sa.flush(), sb.flush()]);
  const c = await IdbStorage.open("tabs", idb);
  const sc = await SealedStorage.open(c, await loadWrapKey(c), ["net-peers.json"], c); // no "rolled back"
  const got = new TextDecoder().decode(sc.read("net-peers.json")!);
  assert.match(got, /^[ab]5$/, "the last write of one tab");
  // and a tab that opened before the others wrote carries on with the newer counter
  sa.write("net-peers.json", t("late"));
  await sa.flush();
  await SealedStorage.open(c, await loadWrapKey(c), ["net-peers.json"], c).catch(() => {});
  const d = await IdbStorage.open("tabs", idb);
  const sd = await SealedStorage.open(d, await loadWrapKey(d), ["net-peers.json"], d);
  assert.equal(new TextDecoder().decode(sd.read("net-peers.json")!), "late");
  for (const x of [a, b, c, d]) x.close();
});

test("C: an upgrade blocked by an old tab fails with IdbBlockedError, not a hang", async () => {
  const idb = new IDBFactory();
  const old = idb.open("old", 1); // an old tab: version 1, no onversionchange handler
  old.onupgradeneeded = () => old.result.createObjectStore("files");
  const conn = await new Promise<IDBDatabase>((res) => (old.onsuccess = () => res(old.result)));
  await assert.rejects(IdbStorage.open("old", idb, { blockedMs: 50 }), IdbBlockedError);
  conn.close(); // the old tab goes away: opening works
  const ok = await IdbStorage.open("old", idb, { blockedMs: 2000 });
  ok.close();
});

test("D: the sealed record is signed; a sealed blob without it, or with a forged one, is refused", async () => {
  const idb = new IDBFactory();
  const t = (x: string) => new TextEncoder().encode(x);
  const base = await IdbStorage.open("mac", idb);
  const key = await loadWrapKey(base);
  const s = await SealedStorage.open(base, key, ["net-peers.json"], base);
  s.write("net-peers.json", t("[p]"));
  await s.flush();
  const rec = (await base.getObject("sealed")) as { v: number; gens: Record<string, number>; mac: string };
  await base.putObject("sealed", { ...rec, gens: { "net-peers.json": 0 } }); // counter wound back by hand
  await assert.rejects(SealedStorage.open(base, key, ["net-peers.json"], base), (e: Error) => e instanceof SealedStorageError && /verify/.test(e.message));
  await base.putObject("sealed", rec);
  await SealedStorage.open(base, key, ["net-peers.json"], base); // the real one opens
  base.close();
  // the record is gone (a wiped key store, a hand edit): the sealed blob is not taken on trust
  const raw = await IdbStorage.open("mac", idb);
  const blob = new Uint8Array(raw.read("net-peers.json")!);
  const idb2 = new IDBFactory();
  const fresh = await IdbStorage.open("mac2", idb2);
  fresh.write("net-peers.json", blob);
  await assert.rejects(SealedStorage.open(fresh, key, ["net-peers.json"], fresh), (e: Error) => e instanceof SealedStorageError && /no counter record/.test(e.message));
  raw.close();
  fresh.close();
});
