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
import { IdbStorage } from "../src/storage-idb.js";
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
  const st = await SealedStorage.open(base, await loadWrapKey(base), ["net-peers.json"]);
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
  const sealed = await SealedStorage.open(base, await loadWrapKey(base), ["net-peers.json"]);
  assert.equal(JSON.parse(new TextDecoder().decode(sealed.read("net-peers.json")!))[0].pair_secret, toBase64(secret), "the node reads it as before");
  await sealed.flush();
  base.close();
  assert.equal(has((await dump(idb, "clear")).bytes, secret), false);
});

test("a sealed blob is bound to its name and to the key", async () => {
  const idb = new IDBFactory();
  const base = await IdbStorage.open("bound", idb);
  const key = await loadWrapKey(base);
  const s = await SealedStorage.open(base, key, ["net-peers.json", "other"]);
  s.write("net-peers.json", new TextEncoder().encode("[]"));
  await s.flush();
  base.write("other", base.read("net-peers.json")!); // a blob moved to another name
  await assert.rejects(SealedStorage.open(base, key, ["other"]), /cannot be opened/);
  const other = (await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
  await assert.rejects(SealedStorage.open(base, other, ["net-peers.json"]), /cannot be opened/);
  base.close();
});
