// Tool 6 `p2pact.screen` (spec screen.md): the screens of a computer, shown to this device.
// JSON-RPC over `6 rpc`; the picture comes as `screen/frame` events (H.264, Annex B). Seeing needs
// read, controlling (`control: true`, `input`) needs write; the person of the computer may refuse
// an `open` (RpcError -32001), and the application then waits for that answer.
import type { CborValue } from "../cbor.js";
import { fromBase64 } from "../bytes.js";
import type { StreamId } from "../delivery.js";
import type { Computer } from "./client.js";
import { Tools } from "./names.js";
import { asMap, bool, Events, normalize, num, obj, objs, str, streamOf, type JsonMap } from "./support.js";

export interface ScreenInfo {
  id: string;
  name: string;
  w: number;
  h: number;
  scale: number;
  main: boolean;
}

export interface ScreenOpenOptions {
  /** the longer side of the picture, in pixels */
  maxSize?: number;
  fps?: number;
  /** also send input (needs write) */
  control?: boolean;
  /** the codecs the viewer decodes; by default `["h264"]` */
  codecs?: string[];
}

/** What `screen/open` answered: the stream `id`, the size and codec of the picture. */
export interface ScreenSession {
  id: string;
  w: number;
  h: number;
  codec: string;
  fps: number;
}

/** One access unit; a key frame carries SPS/PPS. */
export interface ScreenFrame {
  id: string;
  n: number;
  ts: number;
  key: boolean;
  data: Uint8Array;
}

export type ScreenRoad = "lan" | "direct" | "relay" | string;
export type ScreenStopReason = "stop" | "permission" | "display" | "error" | string;

export type ScreenEvent =
  | ({ type: "frame" } & ScreenFrame)
  | { type: "road"; id: string; road: ScreenRoad }
  | { type: "stopped"; id: string; reason: ScreenStopReason };

export type ScreenInputKind = "move" | "down" | "up" | "scroll" | "key" | "text";

export interface ScreenInput {
  kind: ScreenInputKind;
  /** the place on the screen, 0..1 */
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle" | string;
  dx?: number;
  dy?: number;
  /** a W3C key code ("KeyA") */
  code?: string;
  mods?: string[];
  text?: string;
  /** when the input happened, ms since the epoch; older than 2 s is dropped by the computer. Now by default. */
  at?: number;
}

export class ScreenClient {
  /** `frame`, `road` and `stopped` of all the screens this device has open. */
  readonly events = new Events<ScreenEvent>();

  private readonly opened = new Map<string, JsonMap>();

  /** @internal */
  constructor(private readonly computer: Computer) {}

  private call(method: string, params?: JsonMap, stream: StreamId = 0) {
    return this.computer.rpc(Tools.SCREEN_NUMBER, method, params, stream);
  }

  /** list is `screen/list`: the displays of the computer. Read. */
  async list(): Promise<ScreenInfo[]> {
    return objs(await this.call("screen/list", {}), "screens").map((m) => ({
      id: str(m, "id") ?? "", name: str(m, "name") ?? "", w: num(m, "w") ?? 0, h: num(m, "h") ?? 0, scale: num(m, "scale") ?? 1, main: bool(m, "main") ?? false,
    }));
  }

  /** open is `screen/open`. It answers once the person of the computer allowed it (an
   * RpcError -32001 if not; -32002 the computer lacks the screen-recording right, -32003 no such
   * screen, -32004 no control for this device). Frames then come on `events`. */
  async open(screen: string, o: ScreenOpenOptions = {}): Promise<ScreenSession> {
    const params: JsonMap = { screen, max_size: o.maxSize, fps: o.fps, control: o.control, codecs: o.codecs ?? ["h264"] };
    const r = await this.call("screen/open", params);
    const s: ScreenSession = { id: str(r, "id") ?? "", w: num(r, "w") ?? 0, h: num(r, "h") ?? 0, codec: str(r, "codec") ?? "h264", fps: num(r, "fps") ?? 0 };
    this.opened.set(s.id, params);
    return s;
  }

  /** keyframe is `screen/keyframe`: asks for a key frame (after a lost one or a decoder reset). */
  async keyframe(id: string): Promise<void> {
    await this.call("screen/keyframe", { id });
  }

  /** input is `screen/input`: a move, click, scroll or key on the screen. Needs write and `control` in `open`. */
  async input(id: string, i: ScreenInput): Promise<void> {
    await this.call("screen/input", { id, ...i, at: i.at ?? Date.now() }, streamOf(id));
  }

  /** close is `screen/close`. */
  async close(id: string): Promise<void> {
    this.opened.delete(id);
    await this.call("screen/close", { id });
  }

  /** @internal */
  reconnected() {
    // the computer forgot its screens with its restart: say so instead of leaving a frozen picture
    const ids = [...this.opened.keys()];
    this.opened.clear();
    for (const id of ids) this.events.emit({ type: "stopped", id, reason: "error" });
  }

  /** @internal */
  notified(args: CborValue[]) {
    const msg = asMap(normalize(args[0]));
    const method = msg && str(msg, "method");
    if (!msg || !method) return;
    const p = obj(msg, "params") ?? {};
    const id = str(p, "id") ?? "";
    switch (method) {
      case "screen/frame": {
        const d = p.data;
        const data = typeof d === "string" ? fromBase64(d) : undefined;
        if (data) this.events.emit({ type: "frame", id, n: num(p, "n") ?? 0, ts: num(p, "ts") ?? 0, key: bool(p, "key") ?? false, data });
        break;
      }
      case "screen/road":
        this.events.emit({ type: "road", id, road: str(p, "road") ?? "" });
        break;
      case "screen/stopped":
        this.opened.delete(id);
        this.events.emit({ type: "stopped", id, reason: str(p, "reason") ?? "" });
        break;
    }
  }
}
