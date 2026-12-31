import test from "node:test";
import assert from "node:assert/strict";
import * as G from "../presence_map/web/geometry.js";
import { CATALOG, modelOf, ownSettings, partsOf, setOwn, shownParts, techLine, techOf } from "../presence_map/web/catalog.js";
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
  assert.deepEqual(G.snapSensor([12, 4], [r], 20, false), { x: 12, y: 0, heading: 90, corner: false }, "an outlet beside a corner stays on its wall");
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
  // 6 x 5 m from 3 m up, and in proportion from a lower ceiling
  for (const [top, w, h] of [[300, 600, 500], [234, 468, 390]]) {
    const box = G.bounds(G.coverage(place, { fov: 79.6, vfov: 90, range: 1000, ceiling: true, top }, []));
    near([box.w, box.h], [w, h], 2);
  }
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

test("the view and its floor area match the cone, tilted any way", () => {
  const place = { x: 0, y: 0, heading: 30 }, tan = (d) => Math.tan(G.rad(d));
  // Independent check: the angle from the beam's middle to a point, across and up-down
  const sees = (shape, [mx, my], z) => {
    const c = Math.cos(G.rad(30)), s = Math.sin(G.rad(30)), x = mx - 4 * c, y = my - 4 * s, up = z - shape.height;
    const f = x * c + y * s, r = y * c - x * s, t = G.rad(shape.tilt), deep = f * Math.cos(t) - up * Math.sin(t), over = f * Math.sin(t) + up * Math.cos(t);
    return deep > 0 && (r / deep / tan(shape.fov / 2)) ** 2 + (over / deep / tan(shape.vfov / 2)) ** 2 < 1 && Math.hypot(f, r, up) < shape.range;
  };
  for (const tilt of [-40, -10, 0, 15, 40, 60, 90]) {
    for (const [fov, vfov] of [[120, 70], [80, 100], [60, 60]]) {
      const shape = { fov, vfov, tilt, range: 600, height: 180, top: 244 };
      const ground = G.footprint(place, shape, []), whole = G.coverage(place, shape, []);
      let wrongFloor = 0, wrongView = 0, onFloor = 0;
      for (let x = -595; x < 600; x += 17) for (let y = -595; y < 600; y += 17) {
        const floor = sees(shape, [x, y], 0);
        onFloor += floor;
        wrongFloor += floor !== ground.areas.some((a) => G.inside([x, y], a));
        const any = Array.from({ length: 123 }, (_, i) => i * 2).some((z) => sees(shape, [x, y], z));
        if (any && !G.inside([x, y], whole)) wrongView++;
      }
      assert.ok(wrongFloor <= 12, `floor, tilt ${tilt}, ${fov}x${vfov}: ${wrongFloor} of ${onFloor} differ`);
      assert.ok(wrongView <= 12, `view, tilt ${tilt}, ${fov}x${vfov}: ${wrongView} missing`);
      assert.equal(onFloor > 0, ground.areas.length > 0);
    }
  }
});

test("the dashed line is the conic section, cut by range and walls", () => {
  const place = { x: 0, y: 0, heading: 0 };
  // Straight down: a whole oval of height x tangent
  const [ring, ...rest] = G.footprint(place, { fov: 90, vfov: 60, range: 900, ceiling: true, top: 200 }, []).lines;
  assert.equal(rest.length, 0);
  near([G.bounds(ring).w, G.bounds(ring).h], [2 * 200 * Math.tan(G.rad(30)), 400], 0.1);
  near(ring[0], ring.at(-1));
  // Level on a wall: the lower edge of the view, a hyperbola that opens away and ends at the range
  const level = G.footprint(place, { fov: 120, vfov: 70, range: 600, height: 150, tilt: 0 }, []);
  assert.equal(level.lines.length, 1);
  near(level.ahead, [150 / Math.tan(G.rad(35)), Math.sqrt(600 ** 2 - 150 ** 2)], 0.01);
  assert.ok(Math.abs(Math.min(...level.lines[0].map((p) => p[0])) - 4 - level.ahead[0]) < 0.1);
  assert.ok(Math.max(...level.lines[0].map((p) => Math.hypot(p[0] - 4, p[1]))) > 575);
  // Tilting down brings it nearer; looking up it never gets there
  assert.ok(G.footprint(place, { fov: 120, vfov: 70, range: 600, height: 150, tilt: 20 }, []).ahead[0] < level.ahead[0]);
  assert.deepEqual(G.footprint(place, { fov: 60, vfov: 60, range: 600, height: 150, tilt: -45 }, []), { areas: [], lines: [], ahead: null });
  // A wall in front of the near edge hides the floor
  assert.equal(G.footprint(place, { fov: 60, vfov: 60, range: 600, height: 150, tilt: 0 }, [[[100, -900], [100, 900]]]).areas.length, 0);
});

test("a ceiling is lower where another floor lies on top", () => {
  const upper = { rooms: [room("u", 0, 0, 400, 300)] }, lower = { ceilingUnder: 234, rooms: [room("a", 0, 0, 800, 300), { ...room("b", 0, 300, 800, 300), ceiling: 500 }] };
  const at = (p) => G.ceilingAt(p, lower, [lower, upper]);
  assert.deepEqual([at([100, 100]), at([600, 100]), at([100, 400])], [234, 244, 500]);
  assert.equal(G.ceilingAt([100, 100], lower, [upper, lower]), 244);
  // Known heights win over the order in the list
  assert.equal(G.ceilingAt([100, 100], { ...lower, elevation: 0 }, [{ ...upper, elevation: 0 }]), 244);
});

test("every catalogue sensor can be drawn, on a wall and on a ceiling", () => {
  assert.equal(new Set(CATALOG.map((m) => m.id)).size, CATALOG.length);
  for (const model of CATALOG) {
    assert.equal(new Set(model.parts.map((p) => p.id)).size, model.parts.length);
    for (const part of model.parts) {
      assert.ok(["radar", "pir"].includes(part.kind) && part.fov >= 10 && part.fov <= 180 && part.vfov >= 10 && part.range >= 300, `${model.name} ${part.name}`);
      for (const ceiling of [false, true]) {
        const shape = { ...part, halfWidth: part.half_width, ceiling, top: 244, height: 150, tilt: 0 };
        const place = { x: 0, y: 0, heading: 0 };
        assert.ok(G.area(G.coverage(place, shape, [])) > 10000 && G.footprint(place, shape, []).lines.length, `${model.name} ${part.name}`);
      }
    }
  }
});

test("a sensor shows its main part until others are chosen, and keeps its old settings", () => {
  const info = { product: "epp" }, placed = { id: "x", range: 450 };
  assert.deepEqual(shownParts(placed, info).map((p) => p.id), ["tracking"]);
  assert.deepEqual(shownParts({ ...placed, show: ["pir", "static"] }, info).map((p) => p.id), ["static", "pir"]);
  assert.deepEqual(shownParts({ ...placed, show: [] }, info), []);
  const [main, still] = partsOf(placed, info);
  setOwn(placed, still, info, "range", 800);
  assert.deepEqual([ownSettings(placed, main, info).range, ownSettings(placed, still, info).range], [450, 800]);
  // Placed before the app remembered the product, and now offline
  assert.equal(modelOf({ profile: { label: "Aqara FP300" } }, undefined).id, "fp300");
  assert.equal(partsOf({ profile: { fov: 100, range: 500 } }, { product: "presence", profile: { fov: 100, range: 500 } })[0].range, 500);
});

test("a sunken room shows a step at its openings and nowhere else", () => {
  const low = { ...room("low", 0, 0, 400, 300), drop: 18 }, rooms = [low, room("b", 400, 0, 300, 300), room("c", 0, 300, 400, 200)];
  assert.deepEqual(G.steps(rooms, []), []);
  const opening = { room: "b", seg: 3, t: 0.5, width: 200, kind: "opening" };
  const [step, ...more] = G.steps(rooms, [opening, { room: "c", seg: 0, t: 0.5, width: 80, kind: "door" }]);
  assert.equal(more.length, 0);
  near([step.a[0], Math.min(step.a[1], step.b[1]), Math.max(step.a[1], step.b[1])], [400, 50, 250]);
  near(step.low, [-1, 0]);
  assert.deepEqual(G.steps(rooms.map((r) => ({ ...r, drop: 18 })), [opening]), [], "level with each other");
});

test("a room's name moves clear of what is already there, but stays in the room", () => {
  const r = room("a", 0, 0, 600, 500), home = G.labelPoint(r.points);
  near(G.labelSpot(r.points, 100, 30, []), home);
  const at = G.labelSpot(r.points, 100, 30, [{ x: home[0], y: home[1], w: 60, h: 20 }]);
  assert.ok(Math.abs(at[0] - home[0]) >= 80 || Math.abs(at[1] - home[1]) >= 25);
  assert.ok(G.inside(at, r.points));
});

test("every catalogue part says what kind of sensor it is", () => {
  for (const m of CATALOG) for (const part of m.parts) assert.ok(techOf(part).type && techLine(part).length > 5, m.name);
  assert.equal(techLine(CATALOG[0].parts[0]), "mmWave radar, 24 GHz, Hi-Link LD2450");
  assert.match(techLine(CATALOG.find((m) => m.id === "snzb-06p").parts[0]), /^Microwave radar, 5.8 GHz/);
});

test("a sensor sees over a half wall except for the floor right behind it, and through a railing", () => {
  const place = { x: 0, y: 150, heading: 0 }, shape = { fov: 90, vfov: 90, range: 700, height: 200, top: 244 }, line = [[300, -900], [300, 900]];
  const seen = (item) => { const w = G.walls([item], []); return { g: G.footprint(place, shape, w), far: Math.max(...G.coverage(place, shape, w).map((p) => p[0])) }; };
  const on = (g, x) => g.areas.some((a) => G.inside([x, 150], a));
  const half = seen({ points: line, height: 100 }), full = seen({ points: line }), rail = seen({ points: line, height: 100, rail: true });
  // Eyes at 200, wall top at 100, 296 away: its shadow on the floor is as long again
  assert.deepEqual([280, 320, 570, 620].map((x) => on(half.g, x)), [true, false, false, true]);
  assert.deepEqual([280, 320, 620].map((x) => on(full.g, x)), [true, false, false]);
  assert.deepEqual([280, 320, 620].map((x) => on(rail.g, x)), [true, true, true]);
  assert.ok(half.far > 650 && full.far < 301 && rail.far > 650);
  const lowDown = G.walls([{ points: line, height: 220 }], []);
  assert.ok(Math.max(...G.coverage(place, shape, lowDown).map((p) => p[0])) < 301, "one higher than the sensor hides what is behind it");
});

test("a Sweet Home 3D file has no wall in an open side, and low walls and railings at their own height", async () => {
  const { writeSh3d } = await import("../presence_map/web/sh3d.js");
  const room = { id: "r", name: "Room", points: [[0, 0], [400, 0], [400, 300], [0, 300]] };
  const file = (opening, walls = []) => writeSh3d([{ name: "Lower", rooms: [room], walls, doors: [{ id: "d", room: "r", seg: 0, t: 0.5, width: 400, kind: "opening", ...opening }], furniture: [] }]).text();
  const walls = (text) => [...text.matchAll(/<wall .*?>/g)].map((m) => m[0]);
  const open = await file({}, [{ id: "a", points: [[0, 0], [200, 0]], height: 90 }, { id: "b", points: [[200, 0], [400, 0]], height: 95, rail: true }]);
  assert.deepEqual(walls(open).map((w) => w.match(/height="(\d+)"/)[1]).sort(), ["244", "244", "244", "90"]);
  assert.match(open, /name="Railing"[^>]* height="95"/);
  assert.ok(!open.includes("<doorOrWindow"));
  const plan = await writeSh3d([{ name: "Lower", rooms: [room], doors: [], furniture: [], electrics: [{ id: "a", ref: "r1", note: "L08, near" }, { id: "b", note: "L09, near" }, { id: "c" }].map((x) => ({ kind: "outlet", name: "Outlet", x: 9, y: 0, heading: 90, ...x })) }]).text();
  assert.deepEqual([...plan.matchAll(/presenceMapRef" value="(.*?)"/g)].map((m) => m[1]), ["r1", "L09", "c"]);
  const header = await file({ head: 210 });
  assert.equal(walls(header).length, 4);
  assert.match(header, /<doorOrWindow[^>]* height="210"/);
});
