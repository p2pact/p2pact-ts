import { test } from "node:test";
import assert from "node:assert/strict";
import { LevelRead, LevelWrite, type Grant } from "../src/index.js";
import { eventually } from "./util.js";
import { DEFAULT_WANTS, type ScreenEvent, ForbiddenError, RpcError, Tools } from "../src/client/index.js";
import { Fixtures, Harness } from "./client-util.js";

async function run(body: (h: Harness) => Promise<void>) {
  const h = new Harness();
  try {
    await body(h);
  } finally {
    h.close();
  }
}

const wants = (level: number): Grant[] => [...DEFAULT_WANTS, { tool: Tools.SCREEN, level }];

test("screen: list, open, keyframe, close send the fixtures' params", () => run(async (h) => {
  const screen = (await h.connect(wants(LevelRead))).screen;
  const list = await screen.list();
  assert.deepEqual(list, [{ id: "1", name: "Built-in Retina Display", w: 3024, h: 1964, scale: 2, main: true }]);

  const s = await screen.open("1", { maxSize: 1920, fps: 30, control: true });
  assert.deepEqual(s, { id: "s-1", w: 1920, h: 1247, codec: "h264", fps: 30 });
  assert.deepEqual(h.sent(6, "screen/open"), Fixtures.params("p2pact.screen", "screen.open.request"));

  await screen.keyframe("s-1");
  assert.deepEqual(h.sent(6, "screen/keyframe"), Fixtures.params("p2pact.screen", "screen.keyframe.request"));
  await screen.close("s-1");
  assert.deepEqual(h.sent(6, "screen/close"), Fixtures.params("p2pact.screen", "screen.close.request"));
}));

test("screen: input needs write", () => run(async (h) => {
  const ro = (await h.connect(wants(LevelRead))).screen;
  await assert.rejects(ro.input("s-1", { kind: "down", x: 0.5, y: 0.25, button: "left" }), ForbiddenError);
  h.close();

  await run(async (h2) => {
    const screen = (await h2.connect(wants(LevelWrite))).screen;
    await screen.input("s-1", { kind: "down", x: 0.5, y: 0.25, button: "left", at: 1730000000000 });
    assert.deepEqual(h2.sent(6, "screen/input"), Fixtures.params("p2pact.screen", "screen.input.request"));
    await screen.input("s-1", { kind: "move", x: 0.1, y: 0.2 });
    const at = h2.sent(6, "screen/input").at as number;
    assert.ok(Math.abs(Date.now() - at) < 5000, "at is now by default");
  });
}));

test("screen: a refusal of the person is an RpcError", () => run(async (h) => {
  const screen = (await h.connect(wants(LevelRead))).screen;
  h.engine.overrides.set("6:screen/open", () => ({ jsonrpc: "2.0", error: { code: -32001, message: "refused" } }));
  await assert.rejects(screen.open("1"), (e: unknown) => e instanceof RpcError && e.code === -32001);
}));

test("screen: frame, road and stopped events", () => run(async (h) => {
  const screen = (await h.connect(wants(LevelRead))).screen;
  const events: ScreenEvent[] = [];
  screen.events.subscribe((e) => events.push(e));
  await screen.open("1");
  h.engine.notify(6, Fixtures.read("p2pact.screen", "screen.frame.notification"));
  h.engine.notify(6, Fixtures.read("p2pact.screen", "screen.road.notification"));
  h.engine.notify(6, Fixtures.read("p2pact.screen", "screen.stopped.notification"));
  await eventually("three events", () => events.length === 3);
  const f = events.find((e) => e.type === "frame");
  assert.ok(f && f.type === "frame");
  assert.equal(f.id, "s-1");
  assert.equal(f.n, 1);
  assert.ok(f.key);
  assert.ok(f.data instanceof Uint8Array);
  assert.deepEqual([...f.data.subarray(0, 5)], [0, 0, 0, 1, 0x67], "Annex B start code and SPS");
  assert.ok(events.some((e) => e.type === "road" && e.road === "relay"));
  assert.ok(events.some((e) => e.type === "stopped" && e.reason === "stop"));
}));
