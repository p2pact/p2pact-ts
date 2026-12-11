// Device identity, known devices and invites (spec §1, §2). Blobs use the same format as the
// Go implementation: net-key.json and net-peers.json (in a directory, with FileStorage).
import { fromBase64, hex, toBase64, toBase64Url } from "./bytes.js";
import { decode, encode, type CborValue } from "./cbor.js";
import { readText, writeText, type Storage } from "./storage.js";
import { cleanGrants, defaultGrants, type Grant } from "./grants.js";
import { address, ed25519Keypair, mac, randomBytes, softKey, softSigner, x25519Keypair, type KeyPair, type Signer, type StaticKey } from "./crypto.js";

export const Prologue = "p2pact/1";
const invitePrefix = "p2pact1.";

const b64 = toBase64;
const unb64 = fromBase64;


/** Identity is a device's long-term keys. `key` (X25519) and `sign` (Ed25519) expose the public
 * half and the operations; the private halves are bytes only in `Identity.load` (Node, files,
 * Go-compatible) and in the fallback; in a browser they are non-extractable WebCrypto keys
 * (webkeys.ts), so reading the database does not give the identity away. */
export class Identity {
  /** protection: where the private halves live — "bytes" (a file or the noble fallback) or
   * "webcrypto" (non-extractable keys, never readable) */
  constructor(readonly key: StaticKey, readonly sign: Signer, readonly protection: "bytes" | "webcrypto" = "bytes") {}

  get addr(): string {
    return address(this.key.public);
  }

  /** shared derives a pair secret with pub without pairing (devices known from the family book). */
  async shared(pub: Uint8Array, label: string): Promise<Uint8Array> {
    return mac(await this.key.dh(pub), label);
  }

  /** fromBytes makes an identity over raw private keys. */
  static fromBytes(key: KeyPair, signSeed: Uint8Array): Identity {
    return new Identity(softKey(key), softSigner(ed25519Keypair(signSeed)));
  }

  /** load reads net-key.json, creating keys when missing. */
  static load(st: Storage): Identity {
    let f: { private?: string; public?: string; sign?: string } = {};
    try {
      f = JSON.parse(readText(st, "net-key.json") ?? "");
    } catch {
      /* new device */
    }
    let changed = false;
    if (!f.private) {
      const k = x25519Keypair();
      f.private = b64(k.private);
      f.public = b64(k.public);
      changed = true;
    }
    if (!f.sign) {
      f.sign = b64(randomBytes(32));
      changed = true;
    }
    if (changed) writeText(st, "net-key.json", JSON.stringify(f));
    return Identity.fromBytes(x25519Keypair(unb64(f.private)), unb64(f.sign));
  }
}

export interface RelayHint {
  addr: string;
  fp: string;
}

export interface Hints {
  udp?: string[];
  tcp?: string[];
  relay?: RelayHint;
  /** WebSocket URLs of a relay (wss://…): what a browser dials */
  ws?: string[];
}

export interface Peer {
  addr: string;
  key: Uint8Array;
  name: string;
  pairSecret: Uint8Array;
  hints: Hints;
  added: number;
  signKey?: Uint8Array;
  os?: string;
  via?: string;
  /** what the device is for (KindComputer…); 0 or undefined — not said */
  kind?: number;
  /** what we let this device use of ours (spec §8.1); undefined — never set, which is ["*", 2]:
   * a person's own device uses everything. An empty list grants nothing. */
  grants?: Grant[];
  /** what the device lets us use of its tools (its event 0.6); undefined — not told, ["*", 2] too; joined with wants: [] until the first 0.6 */
  granted?: Grant[];
  /** we reach the device over our local socket (a plugin's host, spec §3) */
  local?: boolean;
  /** the devices we forward to for this one (spec §3, Node.allowForward); the consent is for the
   * pair, so each of the two lists the other */
  forward?: string[];
}

/** allowed is what we let the device use of ours (spec §8.1); the default if never set. */
export const allowed = (p: Peer): Grant[] => (p.grants ? p.grants.map((g) => ({ ...g })) : defaultGrants());

/** offered is what the device lets us use of its tools, as it told us; the default if it never did. */
export const offered = (p: Peer): Grant[] => (p.granted ? p.granted.map((g) => ({ ...g })) : defaultGrants());

/** phone reports a phone OS: a phone is never the family parent. */
export const phone = (os?: string) => os === "android" || os === "ios";

export function relayChannel(p: Peer): string {
  return hex(mac(p.pairSecret, "relay").subarray(0, 16));
}

/** hintsWire is [UDP addresses, [relay address, fingerprint], TCP addresses, WebSocket URLs of a
 * relay]; the fourth element only when there are URLs (older devices read three). */
export function hintsToWire(h: Hints): CborValue {
  const a: CborValue[] = [h.udp ?? null, h.relay ? [h.relay.addr, h.relay.fp] : null, h.tcp ?? null];
  if (h.ws?.length) a.push(h.ws);
  return a;
}

export function hintsFromWire(v: CborValue): Hints {
  const a = Array.isArray(v) ? v : [];
  const strs = (x: CborValue) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : undefined);
  const h: Hints = {};
  const udp = strs(a[0]);
  if (udp?.length) h.udp = udp;
  const r = strs(a[1]);
  if (r && r.length === 2 && r[0]) h.relay = { addr: r[0], fp: r[1] };
  const tcp = strs(a[2]);
  if (tcp?.length) h.tcp = tcp;
  const ws = strs(a[3]);
  if (ws?.length) h.ws = ws;
  return h;
}

/** Trust is the set of known devices in net-peers.json. */
export class Trust {
  private peers = new Map<string, Peer>();

  constructor(private st: Storage) {
    try {
      const list = JSON.parse(readText(st, "net-peers.json") ?? "") as Record<string, unknown>[];
      for (const j of list) {
        const p: Peer = {
          addr: j.addr as string, key: unb64(j.key as string), name: (j.name as string) ?? "",
          pairSecret: unb64((j.pair_secret as string) ?? ""), hints: (j.hints as Hints) ?? {}, added: (j.added as number) ?? 0,
          signKey: j.sign_key ? unb64(j.sign_key as string) : undefined, os: j.os as string | undefined,
          via: j.via as string | undefined, kind: (j.kind as number | undefined) || undefined,
          grants: Array.isArray(j.grants) ? cleanGrants(j.grants as Grant[]) : undefined,
          granted: Array.isArray(j.granted) ? cleanGrants(j.granted as Grant[]) : undefined,
          local: j.local ? true : undefined,
          forward: Array.isArray(j.forward) && j.forward.length ? (j.forward as string[]).filter((a) => typeof a === "string") : undefined,
        };
        if (p.key.length === 32 && address(p.key) === p.addr) this.peers.set(p.addr, p);
      }
    } catch {
      /* none yet */
    }
  }

  get(addr: string): Peer | undefined {
    return this.peers.get(addr);
  }

  list(): Peer[] {
    return [...this.peers.values()].sort((a, b) => (a.addr < b.addr ? -1 : 1));
  }

  put(p: Peer) {
    if (!p.added) p.added = Date.now();
    this.peers.set(p.addr, p);
    this.save();
  }

  setHints(addr: string, name: string, os: string, h: Hints) {
    const p = this.peers.get(addr);
    if (!p) return;
    if (name) p.name = name;
    if (os) p.os = os;
    if (h.udp?.length) p.hints.udp = h.udp;
    if (h.tcp?.length) p.hints.tcp = h.tcp;
    if (h.relay) p.hints.relay = h.relay;
    if (h.ws?.length) p.hints.ws = h.ws;
    this.save();
  }

  /** setKind stores the kind a device told in its hello. */
  setKind(addr: string, kind: number) {
    const p = this.peers.get(addr);
    if (p && (p.kind ?? 0) !== kind) {
      p.kind = kind || undefined;
      this.save();
    }
  }

  /** setGrants stores what we let a known device use; false — no such device. */
  setGrants(addr: string, g: Grant[]): boolean {
    const p = this.peers.get(addr);
    if (!p) return false;
    p.grants = g.map((x) => ({ ...x }));
    this.save();
    return true;
  }

  /** setGranted stores what a known device told us we may use of its tools. */
  setGranted(addr: string, g: Grant[]) {
    const p = this.peers.get(addr);
    if (!p) return;
    p.granted = g.map((x) => ({ ...x }));
    this.save();
  }

  remove(addr: string): boolean {
    const had = this.peers.delete(addr);
    if (!had) return false;
    for (const p of this.peers.values()) { // forgetting a device withdraws forwarding to it
      if (p.forward?.includes(addr)) {
        const l = p.forward.filter((a) => a !== addr);
        p.forward = l.length ? l : undefined;
      }
    }
    this.save();
    return true;
  }

  /** setForward stores the devices we forward to for a known device. */
  setForward(addr: string, list: string[]) {
    const p = this.peers.get(addr);
    if (!p) return;
    p.forward = list.length ? [...list] : undefined;
    this.save();
  }

  private save() {
    const list = this.list().map((p) => ({
      addr: p.addr, key: b64(p.key), name: p.name, pair_secret: b64(p.pairSecret), hints: p.hints, added: p.added,
      ...(p.signKey ? { sign_key: b64(p.signKey) } : {}), ...(p.os ? { os: p.os } : {}), ...(p.via ? { via: p.via } : {}),
      ...(p.kind ? { kind: p.kind } : {}), ...(p.grants ? { grants: p.grants } : {}),
      ...(p.granted ? { granted: p.granted } : {}), ...(p.local ? { local: true } : {}),
      ...(p.forward?.length ? { forward: p.forward } : {}),
    }));
    writeText(this.st, "net-peers.json", JSON.stringify(list, null, 2));
  }
}

/** Invite is an invitation to pair (spec §2): `p2pact1.<base64url(CBOR)>`. */
export class Invite {
  constructor(
    readonly key: Uint8Array,
    readonly name: string,
    readonly secret: Uint8Array,
    readonly exp: Date,
    readonly hints: Hints,
  ) {}

  /** id is the invite id in pairing packets and its relay channel. */
  get id(): Uint8Array {
    return mac(this.secret, "invite").subarray(0, 16);
  }

  toString(): string {
    const b = encode([1, this.key, this.name, this.secret, Math.floor(this.exp.getTime() / 1000), hintsToWire(this.hints)]);
    return invitePrefix + toBase64Url(b);
  }

  static parse(s: string): Invite {
    s = s.trim();
    if (!s.startsWith(invitePrefix)) throw new Error("not an invite");
    let v: CborValue;
    try {
      v = decode(fromBase64(s.slice(invitePrefix.length)));
    } catch {
      throw new Error("invite is corrupt");
    }
    if (!Array.isArray(v) || v[0] !== 1 || !(v[1] instanceof Uint8Array) || v[1].length !== 32 ||
      !(v[3] instanceof Uint8Array) || v[3].length !== 32) {
      throw new Error("invite is corrupt");
    }
    const inv = new Invite(v[1], String(v[2] ?? ""), v[3], new Date(Number(v[4]) * 1000), hintsFromWire(v[5]));
    if (Date.now() > inv.exp.getTime()) throw new Error("invite expired");
    return inv;
  }
}
