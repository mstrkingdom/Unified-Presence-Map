import assert from "node:assert/strict";
import test from "node:test";
import { directory, mergePanel, panelFile, slotsOf, spacesOf } from "../presence_map/web/panel.js";

let n = 0;
const uid = () => `new${n++}`;
const meter = { mains: [], circuits: [
  { id: "a", name: "Oven", entities: ["s.4"] }, { id: "b", name: "Plugs", entities: ["s.2"] }, { id: "c", name: "Shed", entities: [] }] };
const file = { kind: "presence-map-panel", panel: { spaces: 8, main: 100 }, breakers: [
  { name: "Range", breaker: "2/4", amps: 40, entities: ["s.4"] }, { name: "Dryer", breaker: "6B/8A", amps: 30, entities: ["s.9"] },
  { name: "Heat <pump>", breaker: "6A/8B", amps: 30, entities: ["s.missing"] }, { name: "Plugs 2", breaker: "1", amps: 20, entities: ["s.2"], shares: "3" }, { name: "shed", breaker: "3", label: "SHED" }] };

test("places are read, and nonsense is not a place", () => {
  assert.deepEqual(slotsOf({ breaker: "6a/8B" }), [{ n: 6, half: "A" }, { n: 8, half: "B" }]);
  assert.deepEqual([slotsOf({}), slotsOf({ breaker: "main" }), slotsOf({ breaker: "0" })], [[], [], []]);
});

test("a panel file lands on the breakers that are there, by sensor and then by name", () => {
  const got = mergePanel(meter, file, ["s.2", "s.4", "s.9"], uid), by = (name) => got.circuits.find((c) => c.name === name);
  assert.deepEqual([by("Oven").id, by("Oven").breaker, by("Plugs").breaker, by("Shed").id, by("Shed").label], ["a", "2/4", "1", "c", "SHED"]);
  assert.deepEqual([by("Dryer").entities, by("Heat <pump>").entities], [["s.9"], []]);
  assert.deepEqual([by("Plugs").shares, by("Shed").shares], ["c", "b"]);
  assert.equal(got.circuits.length, 5);
  assert.equal(meter.circuits[0].breaker, undefined);
  assert.deepEqual(mergePanel(got, panelFile(got), ["s.2", "s.4", "s.9"], uid), got, "loading its own file changes nothing");
  const { rows, loose } = spacesOf(got.circuits, 8);
  assert.deepEqual(rows.map((r) => r.map((s) => s.circuits.map((c) => c.name).join("+"))), [["Plugs", "Oven"], ["Shed", "Oven"], ["", "Heat <pump>+Dryer"], ["", "Dryer+Heat <pump>"]]);
  assert.equal(loose.length, 0);
  const page = directory(got, (id) => (id === "b" ? ["Den: <b>"] : []));
  assert.ok(page.includes("Heat &lt;pump&gt;") && page.includes("Den: &lt;b&gt;") && !page.includes("<pump>"));
});

test("another file is refused", () => {
  for (const bad of [null, {}, { floors: [] }, { kind: "presence-map-panel", breakers: [{}] }]) assert.throws(() => mergePanel(meter, bad, [], uid));
});
