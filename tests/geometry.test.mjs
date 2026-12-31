import test from "node:test";
import assert from "node:assert/strict";
import * as G from "../presence_map/web/geometry.js";
import { format, parse } from "../presence_map/web/units.js";

const near = (a, b, by = 0.01) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < by, `${a} is not ${b}`));
const room = (id, x, y, w, h) => ({ id, points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] });

test("a sensor looking down the map has its right hand on the left of the map", () => {
  near(G.toMap({ x: 0, y: 0, heading: 90 }, 100, 0), [0, 100]);
  near(G.toMap({ x: 0, y: 0, heading: 90 }, 100, 30), [-30, 100]);
  near(G.toMap({ x: 0, y: 0, heading: 90, mirror: true }, 100, 30), [30, 100]);
  near(G.toMap({ x: 5, y: 5, heading: 0 }, 100, 30), [105, 35]);
});

test("sensors snap flat to walls and diagonally into corners, looking inwards", () => {
  const r = room("a", 0, 0, 400, 300);
  assert.deepEqual(G.snapSensor([200, 8], [r], 20), { x: 200, y: 0, heading: 90, corner: false });
  assert.equal(G.snapSensor([200, 292], [r], 20).heading, -90);
  const c = G.snapSensor([5, 6], [r], 20);
  assert.ok(c.corner && Math.abs(c.heading - 45) < 0.01);
  assert.equal(G.snapSensor([200, 150], [r], 20), null);
  // On a shared wall the pointer's own room decides which way it looks
  const other = room("b", 400, 0, 400, 300);
  assert.equal(Math.abs(G.snapSensor([392, 150], [r, other], 20).heading), 180);
  assert.equal(Math.abs(G.snapSensor([408, 150], [r, other], 20).heading), 0);
});

test("walls stop the view and doors let it through, also in the neighbour's wall", () => {
  const rooms = [room("a", 0, 0, 400, 300), room("b", 400, 0, 400, 300)];
  const place = { x: 0, y: 150, heading: 0 }, shape = { fov: 90, range: 700 };
  const reach = (doors) => Math.max(...G.coverage(place, shape, G.walls(rooms, doors)).map((p) => p[0]));
  assert.ok(Math.abs(reach([]) - 400) < 0.5);
  assert.ok(reach([{ room: "a", seg: 1, t: 0.5, width: 80 }]) > 690);
  assert.ok(Math.max(...G.coverage(place, shape, []).map((p) => p[0])) > 690);
});

test("doors elsewhere on the same line leave this wall's own doors open", () => {
  const rooms = [room("a", 0, 0, 300, 200), room("b", 400, 0, 300, 200), room("c", 800, 0, 300, 200)];
  const doors = rooms.map((r) => ({ room: r.id, seg: 0, t: 0.5, width: 80 }));
  const top = G.walls(rooms, doors).filter(([a, b]) => a[1] === 0 && b[1] === 0);
  assert.deepEqual(top.map(([a, b]) => [a[0], b[0]]), [[0, 110], [190, 300], [400, 510], [590, 700], [800, 910], [990, 1100]]);
});

test("coverage follows the range and the FP400's side limit", () => {
  const place = { x: 0, y: 0, heading: 0 };
  const wide = G.coverage(place, { fov: 120, range: 1000, halfWidth: 400 }, []);
  assert.ok(Math.max(...wide.map((p) => Math.abs(p[1]))) < 412);
  const top = G.bounds(G.coverage(place, { fov: 120, range: 1000, ceiling: { depth: 600, width: 500 } }, []));
  near([top.w, top.h], [600, 500], 15);
});

test("a door keeps to its wall", () => {
  const ends = G.doorEnds({ room: "a", seg: 0, t: 0, width: 80 }, [room("a", 0, 0, 400, 300)]);
  assert.deepEqual(ends, [[0, 0], [80, 0]]);
});

test("rooms light up for dots and for sensors without dots", () => {
  const rooms = [room("a", 0, 0, 100, 100), room("b", 100, 0, 100, 100), room("c", 200, 0, 100, 100)];
  assert.deepEqual([...G.occupiedShapes(rooms, [[50, 50]], [[150, 50]])], ["a", "b"]);
});

test("the name of an L-shaped room sits inside it", () => {
  const ell = [[0, 0], [600, 0], [600, 100], [100, 100], [100, 600], [0, 600]];
  assert.ok(G.inside(G.labelPoint(ell), ell));
});

test("lengths read the way people write them", () => {
  near([parse("12' 6\"", true), parse("12′ 6″", true), parse("12.5", true), parse("12ft 6in", true)], [381, 381, 381, 381]);
  near([parse("3.2", false), parse("3,2 m", true), parse("40 in", false)], [320, 320, 101.6]);
  assert.equal(parse("wide", true), null);
  assert.equal(format(381, true), "12′ 6″");
  assert.equal(format(320, false), "3.20 m");
});

test("a shaped piece fills its width and depth", () => {
  const size = { w: 200, d: 100 }, share = (shape, more) => G.area(G.outline({ ...size, shape, ...more })) / 20000;
  for (const shape of Object.keys(G.SHAPES)) {
    const box = G.bounds(G.outline({ ...size, shape }));
    near([box.x, box.y, box.w, box.h], [-100, -50, 200, 100], 0.5);
  }
  near([share("round"), share("capsule"), share("quarter")], [Math.PI / 4, (10000 + 2500 * Math.PI) / 20000, Math.PI / 4], 0.01);
  near([share("corner", { arm: 60 })], [(200 * 60 + 60 * 40 + (28 * 28) / 2) / 20000], 0.001);
});

test("a built-in piece reaches the wall it stands against, on either side of it", () => {
  const rooms = [room("a", 0, 0, 400, 300)];
  const inside = G.flush({ x: 370, y: 150, w: 46, d: 160 }, rooms), outside = G.flush({ x: 436, y: 150, w: 60, d: 120 }, rooms);
  near([inside.x + inside.w / 2, inside.x - inside.w / 2, inside.d], [400, 347, 160]);
  near([outside.x - outside.w / 2, outside.x + outside.w / 2], [400, 466]);
  const turned = G.flush({ x: 370, y: 150, w: 160, d: 46, turn: 90 }, rooms);
  near([turned.x + turned.d / 2, turned.w], [400, 160]);
  near([G.flush({ x: 200, y: 150, w: 50, d: 50 }, rooms).w], [50]);
});

test("triangles fill an outline with inner corners exactly", () => {
  const shapes = [[[0, 0], [6, 0], [6, 1], [1, 1], [1, 6], [0, 6]], [[0, 0], [4, 0], [4, 4], [2, 1], [0, 4]], G.outline({ shape: "corner", w: 200, d: 150, arm: 60 }), G.outline({ shape: "round", w: 90, d: 60 })];
  for (const points of [...shapes, ...shapes.map((p) => [...p].reverse())]) {
    const list = G.triangles(points);
    assert.equal(list.length, points.length - 2);
    near([list.reduce((sum, t) => sum + Math.abs(G.area(t.map((i) => points[i]))), 0)], [Math.abs(G.area(points))]);
  }
});
