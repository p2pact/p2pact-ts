// Tool 5 `p2pact.term` of the client SDK against the engine's reference messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LevelRead, LevelWrite } from "../src/index.js";
import { DEFAULT_WANTS, ForbiddenError, Tools, type JsonMap, type TermOut } from "../src/client/index.js";
import { fromBase64 } from "../src/bytes.js";
import { Fixtures, Harness } from "./client-util.js";
import { eventually } from "./util.js";

const WANTS = [...DEFAULT_WANTS, { tool: Tools.TERM, level: LevelWrite }];

async function run(body: (h: Harness) => Promise<void>, h = new Harness()) {
  try {
    await body(h);
  } finally {
    h.close();
  }
}

/** The fixture's notification with fields replaced; `data` is bytes on the wire. */
const note = (name: string, over: JsonMap = {}): JsonMap => {
  const m = Fixtures.read("p2pact.term", name + ".notification");
  const params = { ...(m.params as JsonMap), ...over };
  if (typeof params.data === "string") params.data = fromBase64(params.data);
  return { ...m, params };
};
const noAt = (p: JsonMap): JsonMap => {
  const { at, ...rest } = p;
  assert.equal(typeof at, "number", "at is set");
  return rest;
};
const sentIs = (h: Harness, method: string, fixture: string, withAt = false) => {
  const p = h.sent(5, method);
  assert.deepEqual(withAt ? noAt(p) : p, withAt ? noAt(Fixtures.params("p2pact.term", fixture)) : Fixtures.params("p2pact.term", fixture), method);
};
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("requests match the contract", () => run(async (h) => {
  const term = (await h.connect(WANTS)).term;
  await term.list();
  sentIs(h, "term/list", "term.list.request", true);
  const mid = await term.open("/work/repo", 80, 24, "t1");
  assert.equal(mid, "t1");
  sentIs(h, "term/open", "term.open.request", true);
  await term.attach("t-1", 0, 80, 24);
  sentIs(h, "term/attach", "term.attach.request");
  await term.input("t-1", new TextEncoder().encode("ls\n"));
  sentIs(h, "term/input", "term.input.request", true);
  await term.resize("t-1", 100, 30);
  sentIs(h, "term/resize", "term.resize.request");
  await term.detach("t-1");
  sentIs(h, "term/detach", "term.detach.request");
  await term.close("t-1");
  sentIs(h, "term/close", "term.close.request");
}));

test("events: opened, list, out, exit", () => run(async (h) => {
  const computer = await h.connect(WANTS);
  const term = computer.term;
  const seen: string[] = [];
  term.events.subscribe((e) => seen.push(e.type));

  const opened = term.opened.next();
  h.engine.notify(5, note("term.opened"));
  const o = await opened;
  assert.deepEqual(o, { id: "t-1", mid: "t1", cwd: "/work/repo", chat: undefined, cli: false });

  const lists = term.lists.next();
  h.engine.notify(5, { jsonrpc: "2.0", method: "term/list", params: { list: [{ id: "t-1", cwd: "/work/repo", title: "repo", created: 5, cols: 80, rows: 24, seq: 3, chat: "c1", cli: true }] } });
  const l = (await lists)[0];
  assert.equal(l.title, "repo");
  assert.equal(l.chat, "c1");
  assert.equal(l.cli, true);

  await term.attach("t-1", 0);
  const out = term.output.next();
  h.engine.notify(5, note("term.out"));
  const got = await out;
  assert.equal(text(got.data), "ls\n");
  assert.equal(got.seq, 0);
  assert.equal(got.tail, false);

  const exit = term.exits.next();
  h.engine.notify(5, note("term.exit"));
  assert.deepEqual(await exit, { id: "t-1", code: 0 });
  assert.deepEqual(term.watching, []);
  assert.deepEqual(seen, ["opened", "list", "out", "exit"]);
}));

test("open: the opener watches what it opened, and the events keep order across terminals", () => run(async (h) => {
  const term = (await h.connect(WANTS)).term;
  const o = term.openAndWait("/work/repo", 80, 24);
  await eventually("open sent", () => h.engine.seen.some((s) => s.method === "term/open"));
  const mid = h.engine.seen.find((s) => s.method === "term/open")!.params.mid as string;
  h.engine.notify(5, note("term.opened", { mid }));
  assert.equal((await o).id, "t-1");
  assert.deepEqual(term.watching, ["t-1"]);
  const chunks: TermOut[] = [];
  term.output.subscribe((c) => chunks.push(c));
  for (let i = 0; i < 5; i++) h.engine.notify(5, note("term.out", { seq: i, data: fromBase64("YQ==") }));
  await eventually("all out", () => chunks.length === 5);
  assert.deepEqual(chunks.map((c) => c.seq), [0, 1, 2, 3, 4]);
}));

test("input goes as bytes", () => run(async (h) => {
  const term = (await h.connect(WANTS)).term;
  await term.input("t-1", Uint8Array.of(3, 27, 255));
  assert.equal(h.sent(5, "term/input").data, "Axv/", "bytes on the wire (the fake reads them as base64)");
}));

test("reconnect: attach again from the seq received", () => run(async (h) => {
  const computer = await h.connect(WANTS);
  const term = computer.term;
  await term.attach("t-1", 0, 80, 24);
  const chunks: TermOut[] = [];
  term.output.subscribe((c) => chunks.push(c));
  h.engine.notify(5, note("term.out", { seq: 0, data: new TextEncoder().encode("hello") }));
  h.engine.notify(5, note("term.out", { seq: 5, data: new TextEncoder().encode(" world") }));
  await eventually("second chunk", () => chunks.length === 2);
  h.engine.seen.length = 0;
  computer.helloArrived();
  await eventually("attach again", () => h.engine.seen.some((s) => s.method === "term/attach"));
  assert.deepEqual(h.engine.seen.find((s) => s.method === "term/attach")!.params, { id: "t-1", since: 11, cols: 80, rows: 24 });
  // the catch-up may overlap what we have: each byte once, in order
  h.engine.notify(5, note("term.out", { seq: 8, data: new TextEncoder().encode("rld!"), tail: true }));
  await eventually("tail", () => chunks.length === 3);
  assert.equal(text(chunks[2].data), "!");
  assert.equal(chunks[2].seq, 11);
  assert.equal(chunks[2].tail, true);
  // a terminal that ended is not attached again
  h.engine.notify(5, note("term.exit"));
  await eventually("exit", () => term.watching.length === 0);
}));

test("read grant: list and attach go, open and input are forbidden", () => run(async (h) => {
  const computer = await h.connect(WANTS, () => [...DEFAULT_WANTS, { tool: Tools.TERM, level: LevelRead }]);
  assert.equal(computer.level(Tools.TERM), LevelRead);
  await computer.term.list();
  await computer.term.attach("t-1", 0);
  await assert.rejects(computer.term.open("/w", 80, 24), ForbiddenError);
  await assert.rejects(computer.term.input("t-1", Uint8Array.of(1)), ForbiddenError);
  assert.deepEqual(computer.term.watching, ["t-1"]);
}));

test("no grant: forbidden, and a failed attach is not remembered", () => run(async (h) => {
  const computer = await h.connect(WANTS, () => [...DEFAULT_WANTS]);
  await assert.rejects(computer.term.attach("t-1", 0), ForbiddenError);
  assert.deepEqual(computer.term.watching, []);
}));

test("a computer that serves the terminal only under a former name", async () => {
  const FORMER = "dev.nomadcode.term";
  const h = new Harness();
  h.termAlias = FORMER;
  await run(async () => {
    const computer = await h.connect(WANTS);
    h.client.node.aliasTool(FORMER, Tools.TERM);
    const addr = h.engine.node.id.addr;
    await eventually("former name announced", () => h.client.node.peerHasTool(addr, FORMER));
    await computer.term.list();
    assert.equal(h.engine.seen.at(-1)!.method, "term/list");
    const number = h.client.node.toolNumber(addr, FORMER)!;
    assert.ok(number >= 64);
    const opened = computer.term.opened.next();
    h.engine.notify(number, note("term.opened"));
    assert.equal((await opened).id, "t-1");
  }, h);
});
