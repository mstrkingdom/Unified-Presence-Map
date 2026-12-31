import assert from "node:assert/strict";
import test from "node:test";
import { Blinker, BLINK, Meter, Spotter } from "../presence_map/web/detect.js";

const ids = ["a", "b", "c"];
/** Readings every 15 seconds: rows of [a, b, c]. */
const feed = (spotter, rows, from = 0) => rows.forEach((w, i) => spotter.read({ t: from + i * 15, w: Object.fromEntries(ids.map((id, n) => [id, w[n]])) }));

test("a burst of sensor changes becomes one reading, with double breakers added up", () => {
  const meter = new Meter([{ id: "a", entities: ["x"] }, { id: "b", entities: ["y", "z"] }, { id: "c", entities: [] }]);
  meter.push({ x: 5, y: 10 }, 100);
  meter.push({ z: 20 }, 100.3);
  assert.equal(meter.settle(100.6), null);
  assert.deepEqual(meter.settle(101.1), { t: 100, w: { a: 5, b: 30, c: null } });
  assert.equal(meter.settle(102), null);
  for (const t of [115, 131, 146]) { meter.push({ x: t }, t); meter.settle(t + 1); }
  assert.equal(meter.gap, 15);
  assert.ok(!meter.stale(170) && meter.stale(250));
  meter.push({ y: null }, 260);
  assert.equal(meter.settle(262).w.b, null);
});

test("a hair dryer is seen at its first reading and proven when it goes off", () => {
  const s = new Spotter(1500);
  feed(s, [[400, 3, 0], [430, 3, 0], [410, 3, 0]]);
  assert.ok(s.ready(ids) && !s.jumps(30, ids).length);
  feed(s, [[405, 1100, 0]], 45);
  assert.deepEqual(s.jumps(30, ids).map((j) => [j.id, j.off]), [["b", null]]);
  feed(s, [[480, 1483, 0], [400, 4, 0]], 60);
  const [j] = s.jumps(30, ids);
  assert.deepEqual([j.id, j.watts, j.off], ["b", 1480, 75]);
  assert.equal(s.jumps(50, ids).length, 0, "it does not count for an outlet picked afterwards");
  assert.equal(s.busy(ids).length, 0);
});

test("a furnace that starts by itself neither hides nor passes for the dryer", () => {
  const s = new Spotter(1500);
  feed(s, [[0, 0, 0], [0, 0, 0], [350, 0, 0], [350, 1450, 0], [350, 0, 0]]);
  assert.deepEqual(s.jumps(20, ids).map((j) => j.id), ["b"]);
  const big = new Spotter(1500);
  feed(big, [[0, 0, 0], [0, 0, 0], [3200, 1450, 0], [3200, 0, 0]]);
  assert.deepEqual(big.jumps(20, ids).map((j) => j.id), ["b", "a"], "the one that also went off comes first");
});

test("something left on is normal again after a while", () => {
  const s = new Spotter(1500);
  feed(s, [[0, 0, 0], [0, 0, 0], ...Array(20).fill([2000, 0, 0])]);
  assert.equal(s.busy(ids).length, 0);
  feed(s, [[3500, 0, 0]], 400);
  assert.equal(s.busy(ids)[0], "a");
});

function blink(row) {
  const b = new Blinker();
  let t = 0;
  BLINK.forEach((on, i) => {
    if (i) b.flip(t);
    b.read({ t: t + 1, w: { a: 9999, b: 0, c: 0 } }); // too close to the flip to count, except at the start
    if (!i) b.phases[0] = [];
    b.read({ t: (t += 15), w: row(on, i) });
  });
  assert.ok(b.done);
  return b.result(ids);
}

test("a small light is found by switching it twice, and noise is not", () => {
  const noise = [400, 455, 390, 430, 470];
  const seen = blink((on, i) => ({ a: noise[i], b: 12 + (on ? 11 : 0) + (i % 2), c: 0 }));
  assert.deepEqual([seen.found.map((x) => x.id), seen.sure], [["b"], true]);
  assert.equal(blink((on, i) => ({ a: noise[i], b: 12, c: 0 })).found.length, 0);
  assert.equal(blink((on, i) => ({ a: i === 1 ? 60 : 0, b: null, c: 0 })).found.length, 0, "one rise is not enough");
});
