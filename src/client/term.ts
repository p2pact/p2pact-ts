// Tool 5 `p2pact.term` (spec term.md): shells on a computer. JSON-RPC over `5.1 rpc`; answers to the
// calls come as events (`term/opened`, `term/list`, `term/out`, `term/exit`).
import type { CborValue } from "../cbor.js";
import { decode } from "../cbor.js";
import type { StreamId } from "../delivery.js";
import type { Computer } from "./client.js";
import { Tools } from "./names.js";
import { asList, asMap, bool, Events, num, str, streamOf, type JsonMap } from "./support.js";

/** A terminal of a computer (`Term`, spec §1). */
export interface TermInfo {
  id: string;
  cwd: string;
  title: string;
  /** milliseconds since 1970 */
  created: number;
  cols: number;
  rows: number;
  /** how many bytes it has printed so far */
  seq: number;
  /** the chat it was opened from */
  chat?: string;
  /** it runs that chat's agent instead of a shell */
  cli: boolean;
  raw: JsonMap;
}

/** `term/opened`: a terminal opened for us (with our `mid`), or by the computer itself. */
export interface TermOpened {
  id: string;
  mid?: string;
  cwd: string;
  chat?: string;
  cli: boolean;
}

/** `term/out`: bytes a terminal printed, from byte `seq` of its output. `tail` — a part of the
 * catch-up after `attach`. */
export interface TermOut {
  id: string;
  seq: number;
  data: Uint8Array;
  tail: boolean;
}

/** `term/exit`: the terminal ended with `code` (-1: no such terminal, or it failed). */
export interface TermExit {
  id: string;
  code: number;
}

/** Event of the terminal tool, one stream for all four kinds: the events `opened`, `list`, `out`, `exit`. */
export type TermEvent =
  | { type: "opened"; opened: TermOpened }
  | { type: "list"; list: TermInfo[] }
  | { type: "out"; out: TermOut }
  | { type: "exit"; exit: TermExit };

/** A CBOR tree as a JSON-like tree, byte strings kept as they are (`data` fields are bytes). */
function plain(v: CborValue): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), plain(x)]));
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof Uint8Array) return v;
  if (typeof v === "bigint") return Number(v);
  if (v === undefined) return null;
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

function parseTerm(m: JsonMap): TermInfo {
  const cwd = str(m, "cwd") ?? "";
  return {
    id: str(m, "id") ?? "", cwd, title: str(m, "title") ?? cwd, created: num(m, "created") ?? 0, cols: num(m, "cols") ?? 0, rows: num(m, "rows") ?? 0,
    seq: num(m, "seq") ?? 0, chat: str(m, "chat") || undefined, cli: bool(m, "cli") ?? false, raw: m,
  };
}

/** What we watch of a terminal: the seq after the last byte we have, and the window we told. */
interface Watch {
  next: number;
  cols?: number;
  rows?: number;
}

/**
 * TermClient is tool 5 `p2pact.term` of one computer. `list` and `attach` need level 1 on the
 * tool, `open`, `input`, `resize` and `close` level 2 (a shell of the computer's user: the
 * computer grants it only to its owner's devices). A method the grants refuse rejects with
 * ForbiddenError.
 *
 * The methods answer at once; what they produce comes as events: `events` (all) or the typed
 * `opened`, `lists`, `output`, `exits`. A terminal we opened or attached to is watched: after the
 * computer's hello comes anew (a reconnect, a restart) it is attached again from the `seq` after
 * the last byte received, so nothing the computer still keeps is lost. Bytes of `out` come in
 * order, none twice.
 */
export class TermClient {
  /** Every event of the tool, in order. */
  readonly events = new Events<TermEvent>();
  /** `term/opened`: the answer to `open` (match by `mid`), or a terminal the computer opened itself. */
  readonly opened = new Events<TermOpened>();
  /** `term/list`: the terminals now (the answer to `list`, and again when one opens or ends). */
  readonly lists = new Events<TermInfo[]>();
  /** `term/out`: output of watched terminals; `tail` marks the catch-up after an attach. */
  readonly output = new Events<TermOut>();
  /** `term/exit`: a terminal ended (or there is none such). */
  readonly exits = new Events<TermExit>();

  private watched = new Map<string, Watch>();
  private opens = 0;

  /** @internal */
  constructor(private readonly computer: Computer) {}

  private call(method: string, params: JsonMap, stream: StreamId = 0) {
    return this.computer.rpcByName(Tools.TERM, method, params, stream);
  }

  /** The ids of the terminals being watched. */
  get watching(): string[] {
    return [...this.watched.keys()];
  }

  /** list is `term/list`: the answer is the event `lists` (this resolves when the call went). */
  async list(): Promise<void> {
    await this.call("term/list", { at: Date.now() });
  }

  /** open is `term/open`: a shell in folder `dir`. `mid` is the mark of this open, returned in the
   * event `opened` (default: a new one); the method returns it. The terminal is watched from the
   * moment `opened` arrives. */
  async open(dir: string, cols: number, rows: number, mid = this.newMid()): Promise<string> {
    this.pendingOpens.set(mid, { cols, rows });
    try {
      await this.call("term/open", { dir, cols, rows, mid, at: Date.now() });
    } catch (e) {
      this.pendingOpens.delete(mid);
      throw e;
    }
    return mid;
  }

  /** openAndWait is `open` and waiting for its `opened` (the computer may never answer: it rejects after `timeoutMs`, default 10 s). */
  async openAndWait(dir: string, cols: number, rows: number, timeoutMs = 10_000): Promise<TermOpened> {
    const mid = this.newMid();
    const got = this.opened.next({ filter: (o) => o.mid === mid, timeoutMs });
    got.catch(() => {});
    await this.open(dir, cols, rows, mid);
    return got;
  }

  /** attach is `term/attach`: the computer sends what it printed from byte `since` that it still
   * keeps (`out` with `tail`), then the output as it comes. `since` is the `seq` after the last
   * byte we have; default — what this client has received of the terminal (0 for a new one). */
  async attach(id: string, since?: number, cols?: number, rows?: number): Promise<void> {
    const w = this.watched.get(id) ?? { next: 0 };
    if (since !== undefined) w.next = since;
    if (cols !== undefined) w.cols = cols;
    if (rows !== undefined) w.rows = rows;
    this.watched.set(id, w);
    try {
      await this.call("term/attach", { id, since: w.next, cols: w.cols, rows: w.rows });
    } catch (e) {
      this.watched.delete(id);
      throw e;
    }
  }

  /** input is `term/input`: bytes to type, as they are (keys, pasted text, control bytes). It
   * rides the terminal's own stream, in order. */
  async input(id: string, data: Uint8Array): Promise<void> {
    await this.call("term/input", { id, data, at: Date.now() }, streamOf(id));
  }

  /** resize is `term/resize`: our window. */
  async resize(id: string, cols: number, rows: number): Promise<void> {
    const w = this.watched.get(id);
    if (w) [w.cols, w.rows] = [cols, rows];
    await this.call("term/resize", { id, cols, rows });
  }

  /** detach is `term/detach`: stop watching (the terminal lives on). */
  async detach(id: string): Promise<void> {
    this.watched.delete(id);
    await this.call("term/detach", { id });
  }

  /** close is `term/close`: end the terminal; everyone watching gets `exit`. */
  async close(id: string): Promise<void> {
    await this.call("term/close", { id });
  }

  // --- from the computer ---

  private pendingOpens = new Map<string, { cols: number; rows: number }>();

  private newMid(): string {
    return `t${Date.now().toString(36)}${(++this.opens).toString(36)}`;
  }

  /** @internal The events of the tool: `term/*` notifications. */
  notified(args: CborValue[]) {
    const msg = args.length ? asMap(plain(args[0])) : undefined;
    const method = msg && str(msg, "method");
    const p = (msg && asMap(msg.params)) ?? {};
    switch (method) {
      case "term/opened": {
        const id = str(p, "id");
        if (!id) return;
        const o: TermOpened = { id, mid: str(p, "mid"), cwd: str(p, "cwd") ?? "", chat: str(p, "chat") || undefined, cli: bool(p, "cli") ?? false };
        const mine = o.mid !== undefined ? this.pendingOpens.get(o.mid) : undefined;
        if (o.mid !== undefined) this.pendingOpens.delete(o.mid);
        // the computer watches it for us (the opener); one it opened on its own we only see
        if (mine) this.watched.set(id, { next: 0, ...mine });
        this.opened.emit(o);
        this.events.emit({ type: "opened", opened: o });
        break;
      }
      case "term/list": {
        const list = (asList(p.list) ?? []).map(asMap).filter((x): x is JsonMap => x !== undefined).map(parseTerm);
        this.lists.emit(list);
        this.events.emit({ type: "list", list });
        break;
      }
      case "term/out": {
        const id = str(p, "id");
        const data = p.data;
        if (!id || !(data instanceof Uint8Array)) return;
        const seq = num(p, "seq") ?? 0;
        const w = this.watched.get(id);
        let start = seq, chunk = data;
        if (w) {
          // bytes of a reattach may overlap what we have: pass each byte once
          if (seq + data.length <= w.next) return;
          if (seq < w.next) {
            chunk = data.subarray(w.next - seq);
            start = w.next;
          }
          w.next = start + chunk.length;
        }
        const out: TermOut = { id, seq: start, data: chunk, tail: bool(p, "tail") ?? false };
        this.output.emit(out);
        this.events.emit({ type: "out", out });
        break;
      }
      case "term/exit": {
        const id = str(p, "id");
        if (!id) return;
        this.watched.delete(id);
        const exit: TermExit = { id, code: num(p, "code") ?? -1 };
        this.exits.emit(exit);
        this.events.emit({ type: "exit", exit });
        break;
      }
    }
  }

  /** @internal The computer's hello came anew: attach again to what we watch, from the `seq` we have. */
  reconnected() {
    for (const [id, w] of [...this.watched]) {
      this.call("term/attach", { id, since: w.next, cols: w.cols, rows: w.rows }).catch(() => {
        // not delivered: the next hello tries again; the terminal stays watched
      });
    }
  }
}
