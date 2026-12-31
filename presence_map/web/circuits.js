// The Circuits mode: walk from outlet to outlet, switch something big on, and see which breaker it shows up on.

import { Blinker, BLINK, Meter, Spotter } from "./detect.js";
import { inside, rad } from "./geometry.js";
import { directory, mergePanel, panelFile, slotsOf, spacesOf } from "./panel.js";
import { basisOf, refOf } from "./sh3d.js";

const KINDS = { outlet: "Outlet", switch: "Light switch", light: "Light", appliance: "Built-in appliance" };
const HOW = { load: "Big load", blink: "Switched on and off", breaker: "Breaker switched off", hand: "Chosen by hand" };
const watt = (n) => `${Math.round(n).toLocaleString()} W`;
const now = () => Date.now() / 1000;
const SIZES = [15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100];
const uid = () => Math.random().toString(36).slice(2, 10);

/** `app` is what this needs from the page: h, fill, notice, render, renderMap, show, layout(), floor(), go(id), move(x), remove(x). */
export function circuits(app) {
  const { h, fill } = app;
  const C = { data: null, sensors: [], tab: "test", pick: null, way: null, meter: null, spotter: null, blinker: null, since: 0, off: null, setup: null, slot: null, use: null, asking: false, socket: null, error: null, clock: 0, open: false, watts: 1500, half: "", suggested: null };
  const panel = document.getElementById("sidebar");

  // --- what there is to test ---

  const lines = () => C.data.meter.circuits, mains = () => C.data.meter.mains;
  const measured = () => lines().filter((c) => c.entities.length);
  const ids = (list) => list.map((c) => c.id);
  const line = (id) => lines().find((c) => c.id === id);
  const label = (c) => (c.breaker ? `${c.breaker} · ${c.name}` : c.name);

  function points() {
    const own = C.data.points.map((p) => ({ ...p, key: p.id, own: true }));
    const wall = app.layout().floors.flatMap((f) => f.electrics.map((x) => {
      const at = [x.x + Math.cos(rad(x.heading)) * 20, x.y + Math.sin(rad(x.heading)) * 20];
      return { key: refOf(x), kind: x.kind, name: x.name, floor: f.name, floorId: f.id, room: f.rooms.find((r) => inside(at, r.points))?.name || "Elsewhere", item: x };
    }));
    const all = [...wall, ...own], known = new Set(all.map((p) => p.key));
    // Results outlive a new floorplan, even if the outlet is no longer in it
    const lost = Object.entries(C.data.results).filter(([k, r]) => !known.has(k.split("/")[0]) && r.point).map(([k, r]) => [k.split("/")[0], r.point]);
    return [...all, ...[...new Map(lost)].map(([key, p]) => ({ ...p, key, lost: true }))];
  }

  const resultOf = (key) => C.data.results[key];
  const resultsOf = (p) => ["", "/top", "/bottom"].flatMap((half) => { const r = resultOf(p.key + half); return r ? [{ ...r, key: p.key + half, half }] : []; });
  const isDone = (p) => resultsOf(p).length > 0;
  const colour = (id) => { const i = lines().findIndex((c) => c.id === id); return i < 0 ? "var(--muted)" : `hsl(${Math.round(i * 137.5) % 360} 62% 46%)`; };
  const summary = (r) => (r.dead ? "No power" : `${line(r.circuit) ? label(line(r.circuit)) : "Removed breaker"}`);

  /** How the map draws an outlet in this mode: its breaker's number, or the start of its name while that is unknown. */
  function look(x) {
    if (!C.data) return null;
    const [first, second] = resultsOf({ key: refOf(x) }), c = first && line(first.circuit);
    return { colour: first ? colour(first.circuit) : "var(--muted)", text: !first ? "" : first.dead ? "×" : (c?.breaker?.split("/")[0] || c?.name.slice(0, 2) || "?") + (second && second.circuit !== first.circuit ? "+" : ""), selected: C.pick === refOf(x) };
  }

  // --- saving: every change is applied again on top of what another screen saved in the meantime ---

  async function load() {
    const response = await fetch("api/circuits");
    if (!response.ok) throw new Error("The circuit list could not be loaded");
    const { data, sensors } = await response.json();
    C.data = data; C.sensors = sensors;
    const all = [...lines(), ...mains()], what = (list) => JSON.stringify(list.map((c) => [c.id, c.entities])), same = C.meter && what(C.meter.lines) === what(all);
    if (!same) { const old = C.meter; C.meter = new Meter(all); if (old) { C.meter.values = old.values; C.meter.pending = C.meter.last = old.last; } C.spotter = new Spotter(C.watts); C.blinker = null; C.since = now(); }
  }

  let queue = Promise.resolve();
  function change(apply) {
    queue = queue.then(async () => {
      for (let i = 0; i < 4; i++) {
        const next = JSON.parse(JSON.stringify(C.data));
        apply(next);
        const response = await fetch("api/circuits", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ base: C.data.revision, data: next }) });
        if (response.status !== 409 && !response.ok) throw new Error((await response.json().catch(() => ({}))).error || `The server answered ${response.status}`);
        await load();
        if (response.ok) return true;
      }
      throw new Error("Another screen keeps changing the list");
    }).catch((error) => { app.notice(`Not saved: ${error.message}. Please do that again.`); return false; });
    return queue.then((ok) => { app.render(); return ok; });
  }

  function record(p, half, result) {
    const { name, kind, floor, room } = p;
    return change((d) => {
      // One answer for the whole outlet, or one for each half
      for (const k of half ? [p.key] : [`${p.key}/top`, `${p.key}/bottom`]) delete d.results[k];
      d.results[p.key + half] = { ...result, at: new Date().toISOString(), point: { name, kind, floor, room } };
    });
  }

  // --- live readings ---

  function listen() {
    const url = new URL("ws/circuits", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = (C.socket = new WebSocket(url));
    ws.onmessage = (event) => {
      if (C.socket !== ws) return;
      const message = JSON.parse(event.data);
      if (message.revision > C.data.revision) queue = queue.then(() => (message.revision > C.data.revision ? load().then(app.render) : null)).catch(() => {});
      if (message.w && Object.keys(message.w).length) C.meter.push(message.w, now());
    };
    ws.onclose = () => { if (C.socket === ws) { C.socket = null; if (C.open) setTimeout(() => C.open && !C.socket && listen(), 2000); } };
  }

  function tick() {
    if (!C.data) return;
    const row = C.meter.settle(now());
    if (row) { C.spotter.read(row); if (C.blinker && !C.blinker.done) C.blinker.read(row); }
    if (row || C.clock++ % 5 === 0) live();
  }

  let wake = null;
  const stayAwake = async () => { try { if (C.open && !document.hidden) wake = await navigator.wakeLock?.request("screen"); } catch { /* not allowed inside this page */ } };
  document.addEventListener("visibilitychange", () => stayAwake());

  async function enter() {
    C.open = true;
    try { await load(); } catch (error) { C.error = error.message; return app.render(); }
    if (!C.open) return;
    C.error = null;
    if (!lines().length) C.tab = "setup";
    listen(); stayAwake();
    clearInterval(C.timer);
    C.timer = setInterval(tick, 250);
    app.render();
  }

  function leave() {
    C.open = false;
    clearInterval(C.timer);
    const ws = C.socket;
    C.socket = null; ws?.close();
    wake?.release().catch(() => {}); wake = null;
  }

  // --- the panel ---

  const button = (text, onclick, className = "", more = {}) => h("button", { onclick, className, ...more }, text);
  const muted = (...text) => h("p", { className: "muted" }, ...text);
  const swatch = (id) => h("span", { className: "swatch on", style: `--c:${colour(id)}` });
  const go = (tab) => () => { C.tab = tab; C.off = null; C.setup = null; C.slot = null; app.render(); };

  function render() {
    if (C.error) return fill(panel, h("p", { className: "note" }, C.error), button("Try again", enter));
    if (!C.data) return fill(panel, muted("Loading…"));
    const top = panel.scrollTop, all = points();
    const p = C.pick && all.find((x) => x.key === C.pick);
    if (C.pick && !p) C.pick = null;
    fill(panel,
      p ? null : h("div", { className: "segmented tabs", role: "group", "aria-label": "Circuits" }, ...[["test", "Test"], ["list", "Breakers"], ["panel", "Panel"], ["setup", "Set up"]].map(([id, name]) => button(name, go(id), C.tab === id ? "on" : ""))),
      ...(p ? card(p) : C.off ? offCheck(all) : { test: testTab, list: listTab, panel: panelTab, setup: setupTab }[C.tab](all)));
    const view = `${C.pick}/${C.slot}/${C.tab}/${Boolean(C.off)}`;
    panel.scrollTop = render.view !== view ? 0 : top;
    render.view = view;
    live();
  }

  const safety = () => h("details", { open: !C.data.points.length && !Object.keys(C.data.results).length, className: "safety" }, h("summary", {}, "Before you start"),
    h("ul", {},
      h("li", {}, "A hair dryer nearly fills a 15 A breaker. Run it only until this page has seen it, usually 15 to 20 seconds, and only one at a time."),
      h("li", {}, "First switch off space heaters, kettles, irons and other big loads that might share the breaker."),
      h("li", {}, "Plug it straight into the wall, with no extension cord or power strip. Hold it, and don't cover it."),
      h("li", {}, "Stop using an outlet that feels warm, sparks, buzzes, smells, or holds the plug loosely, and have an electrician look at it."),
      h("li", {}, "If a breaker trips, switch the dryer off before you reset it. If it trips again, leave it off."),
      h("li", {}, "Only use the breaker handles. Keep the panel's cover on.")));

  const row = (p) => {
    const done = resultsOf(p);
    return h("button", { className: "sensor-row", "data-point": p.key, onclick: () => pick(p.key) },
      done.length ? swatch(done[0].circuit) : h("span", { className: "swatch", style: "--c:var(--muted)" }),
      h("span", {}, p.name, h("small", {}, done.length ? done.map((r) => `${r.half ? `${r.half.slice(1)}: ` : ""}${summary(r)}`).join(", ") : p.item && basisOf(p.item) !== "measured" ? `${KINDS[p.kind]}, not confirmed in this house` : KINDS[p.kind] || "")),
      h("span", { className: "tag" }, done.length ? "" : "Test"));
  };

  function testTab(all) {
    if (!lines().length) return [muted("First choose the breakers under Set up.")];
    const here = all.filter((p) => p.floor === app.floor().name), other = all.filter((p) => !app.layout().floors.some((f) => f.name === p.floor));
    const rooms = Map.groupBy([...here, ...other], (p) => p.room || "Elsewhere");
    return [
      h("p", {}, `${all.filter(isDone).length} of ${all.length} done in the whole house. Choose one here or on the map.`),
      safety(),
      ...[...rooms].sort(([a], [b]) => a.localeCompare(b)).flatMap(([room, list]) => [h("h2", {}, `${room} (${list.filter(isDone).length}/${list.length})`), ...list.map(row)]),
      h("h2", {}, "Something missing?"),
      muted("Add an outlet, light or appliance to this list. To show an outlet on the map as well, add it in Edit instead."),
      adder(),
    ];
  }

  function adder() {
    const kind = h("select", { "aria-label": "Kind" }, ...Object.entries(KINDS).map(([v, t]) => h("option", { value: v }, t)));
    const rooms = [...new Set([...app.floor().rooms.map((r) => r.name), "Closet", "Garage", "Outside"])];
    const room = h("input", { list: "circuit-rooms", maxLength: 60, placeholder: "Room", "aria-label": "Room" }), name = h("input", { maxLength: 60, placeholder: "Name, such as Left of the sink", "aria-label": "Name" });
    return h("div", {}, h("div", { className: "pair" }, kind, room), name, h("datalist", { id: "circuit-rooms" }, ...rooms.map((r) => h("option", { value: r }))),
      h("div", { className: "actions" }, button("Add", () => {
        const p = { id: `own-${uid()}`, kind: kind.value, floor: app.floor().name, room: room.value.trim() || "Elsewhere", name: name.value.trim() || KINDS[kind.value] };
        change((d) => d.points.push(p)).then((ok) => ok && pick(p.id));
      })));
  }

  /** Start on one outlet or light. Only what goes on from now counts for it. */
  function pick(key) {
    const p = points().find((x) => x.key === key);
    C.pick = p ? key : null; C.half = ""; C.saved = null; C.off = null; C.blinker = null; C.since = now();
    if (p) C.way = p.kind === "outlet" || p.kind === "appliance" ? "load" : "blink";
    if (p?.floorId && p.floorId !== app.floor().id) app.go(p.floorId); else app.render();
  }

  function next() {
    const all = points(), at = all.findIndex((p) => p.key === C.pick), here = all[at];
    const left = [...all.slice(at + 1), ...all.slice(0, at)].filter((p) => !isDone(p) && !p.lost);
    // Stay in the room first, then on the floor
    pick((left.find((p) => p.floor === here?.floor && p.room === here?.room) || left.find((p) => p.floor === here?.floor) || left[0])?.key || null);
  }

  function card(p) {
    const done = resultsOf(p), save = (circuit, how, watts) => record(p, C.half, { circuit, how, ...(watts ? { watts: Math.round(watts) } : {}) }).then((ok) => {
      if (ok) { C.saved = p.key + C.half; live(); }
      if (ok && watts && how === "load") { C.watts = Math.round(watts); C.spotter.expected = C.watts; }
    });
    card.save = save;
    const ways = measured().length ? [["load", "Big load"], ["blink", "Light"], ["breaker", "By breaker"]] : [["breaker", "By breaker"]];
    if (!ways.some(([w]) => w === C.way)) C.way = "breaker";
    return [
      h("div", { className: "actions back" }, button("‹ All", () => pick(null)), button("Next untested ›", next)),
      h("h2", {}, p.name), muted([KINDS[p.kind], p.room, p.floor].filter(Boolean).join(" · ") + (p.item?.height ? ` · ${app.show(p.item.height)} up` : "")),
      p.lost && h("p", { className: "note" }, "This one is no longer on the map. Its result is kept."),
      ...done.map((r) => h("div", { className: "note result" }, swatch(r.circuit), h("span", {}, h("b", {}, `${r.half ? `${r.half.slice(1)}: ` : ""}${summary(r)}`), h("small", { className: "muted" }, [r.dead ? "" : HOW[r.how], r.watts && watt(r.watts)].filter(Boolean).join(", "))),
        button("Clear", () => change((d) => { delete d.results[r.key]; }), "quiet"))),
      p.kind === "outlet" && h("label", {}, h("span", {}, "Which half are you testing?"), h("select", { onchange: (e) => { C.half = e.target.value; C.saved = null; C.since = now(); app.render(); } },
        ...[["", "Whole outlet"], ["/top", "Top only"], ["/bottom", "Bottom only"]].map(([v, t]) => h("option", { value: v, selected: C.half === v }, t)))),
      h("div", { className: "segmented tabs", role: "group", "aria-label": "How to test" }, ...ways.map(([w, t]) => button(t, () => { C.way = w; C.saved = null; C.blinker = null; C.since = now(); app.render(); }, C.way === w ? "on" : ""))),
      C.way === "load" && h("div", {}, h("div", { className: "readout", "data-spot": "" }),
        h("label", {}, h("span", {}, "Your device uses about (watts)"), h("input", { type: "number", min: 300, max: 5000, step: 50, value: C.watts, onchange: (e) => { const v = Number(e.target.value); if (v >= 300 && v <= 5000) { C.watts = C.spotter.expected = v; C.since = now(); } live(); } }))),
      C.way === "blink" && h("div", {}, h("div", { className: "readout", "data-blink": "" })),
      C.way === "breaker" && muted("Switch something on here so you can see or hear it. Switch breakers off one at a time until it stops, then choose that breaker below. To check a whole breaker at once, open Breakers and choose it there."),
      h("label", {}, h("span", {}, "Or choose the breaker yourself"), h("select", { onchange: (e) => { if (e.target.value) save(e.target.value, C.way === "breaker" ? "breaker" : "hand"); } },
        h("option", { value: "" }, "Choose…"), ...lines().map((c) => h("option", { value: c.id }, label(c))))),
      h("details", {}, h("summary", {}, "No power, or not as shown?"),
        muted("No power? Flip the wall switches in the room: one may control this outlet, sometimes only half of it. Then look for a tripped GFCI outlet (Test and Reset buttons) in bathrooms, the kitchen, the garage and outside, because one can feed others."),
        h("div", { className: "actions" }, button("Save as no power", () => record(p, C.half, { dead: true })),
          p.item && button("Move or change it in Edit", () => app.move(p)),
          (p.item || p.own) && button("It isn't there", () => { C.pick = null; if (p.own) change((d) => { d.points = d.points.filter((x) => x.id !== p.key); for (const k of ["", "/top", "/bottom"]) delete d.results[p.key + k]; }); else { app.remove(p); app.notice(`${p.name} was taken off the map. Undo in Edit brings it back.`); } }, "danger"),
          p.lost && button("Forget it", () => { C.pick = null; change((d) => { for (const k of ["", "/top", "/bottom"]) delete d.results[p.key + k]; }); }, "danger"))),
      done.length > 0 && extras(p, done),
    ];
  }

  /** Wiring worth knowing later: what a wall switch or a GFCI outlet cuts off. */
  function extras(p, done) {
    const set = (key, value) => change((d) => { for (const r of done) if (d.results[r.key]) { if (value) d.results[r.key][key] = value; else delete d.results[r.key][key]; } });
    const field = (key, text, hint) => h("label", {}, h("span", {}, text), h("input", { value: done[0][key] || "", placeholder: hint, maxLength: 80, onchange: (e) => set(key, e.target.value.trim()) }));
    return h("details", { open: Boolean(done[0].switched || done[0].gfci || done[0].note) }, h("summary", {}, "Notes"), p.kind === "outlet" && field("switched", "Wall switch that controls it", "None"), field("gfci", "GFCI outlet that protects it", "None, or itself"), field("note", "Note", ""));
  }

  const feed = () => {
    const t = now();
    if (!C.socket || C.socket.readyState > 1) return "Reconnecting to the app…";
    if (C.meter.last === null) return "Waiting for the first reading from the energy monitor…";
    if (C.meter.stale(t)) return "The energy monitor has gone quiet. Its last reading is old, so wait before testing.";
    return null;
  };
  const rhythm = () => { const gap = C.meter.gap, ago = Math.round(now() - C.meter.last); return `Last reading ${ago < 2 ? "just now" : `${ago} seconds ago`}${gap > 2 ? `. They come about every ${Math.round(gap)} seconds` : ""}.`; };

  /** Only the parts that follow the readings, so typing and scrolling are left alone. */
  function live() {
    if (!C.data || !C.open) return;
    const latest = C.meter.rows.at(-1);
    for (const node of panel.querySelectorAll("[data-line]")) { const w = latest?.w[node.dataset.line]; node.textContent = typeof w === "number" ? watt(w) : ""; }
    const spot = panel.querySelector("[data-spot]"), blink = panel.querySelector("[data-blink]");
    if (C.saved && (spot || blink)) return update(spot || blink, { key: `saved${C.saved}`, foot: "", body: () => [
      h("b", {}, "Saved. Switch it off before you go on."), button("Next untested ›", next, "primary"), button("Test this one again", () => { C.saved = null; C.blinker = null; C.since = now(); live(); }, "quiet")] });
    if (spot) update(spot, spotting());
    if (blink) update(blink, blinking());
  }

  /** Swapping a button while it is being pressed would lose the press, so only the age changes when nothing else did. */
  function update(node, { key, body, foot }) {
    if (node.dataset.key !== key) { node.dataset.key = key; fill(node, ...body(), h("p", { className: "muted", "data-foot": "" })); }
    node.querySelector("[data-foot]").textContent = foot;
  }

  function spotting() {
    const wait = feed(), here = ids(measured()), top = ids(mains()), key = [C.pick, C.half, C.watts];
    if (wait) return { key: `wait${wait}`, body: () => [h("b", {}, wait)], foot: "" };
    const found = C.spotter.jumps(C.since, here), whole = C.spotter.jumps(C.since, top)[0], early = C.spotter.busy([...here, ...top]).filter((id) => !(C.spotter.lines[id].up.on > C.since));
    if (found.length) {
      const sure = found.filter((j) => j.off), first = found[0], heavy = C.meter.rows.at(-1).w[first.id];
      const over = !first.off && heavy > (line(first.id).amps || 15) * 120;
      return { key: JSON.stringify([key, found.map((j) => [j.id, Math.round(j.watts / 20), Boolean(j.off)]), over, resultsOf({ key: C.pick }).map((r) => r.circuit)]), foot: rhythm(), body: () => [
        h("b", {}, over ? `Switch it off now: this breaker carries ${watt(heavy)}.` : first.off ? "It went on and off again there." : "Seen. You can switch it off now."),
        ...found.slice(0, 4).map((j) => button([label(line(j.id)), h("small", {}, `+${watt(j.watts)}${j.off ? ", went off again" : ""}`)], () => card.save(j.id, "load", j.watts), j === first ? "primary found" : "found")),
        muted(sure.length > 1 ? "More than one breaker did this. Something else may have switched on, or it is one double breaker. Try once more to be sure." : first.off ? "Tap to save it." : "Tap to save it now, or switch the device off and wait for the drop to be sure."),
        button("Try again", () => { C.since = now(); live(); }, "quiet")] };
    }
    if (whole && now() - whole.on > 1.5) return { key: JSON.stringify([key, "main", whole.id, Boolean(whole.off)]), foot: rhythm(), body: () => [
      h("b", {}, `${mains().find((m) => m.id === whole.id).name} rose by ${watt(whole.watts)}, but no breaker did.`),
      muted("This outlet is probably on a breaker the monitor has no sensor for. Switch the device off. Then find the breaker under By breaker; if it isn't in the list, add it in Set up without a sensor."), button("Try again", () => { C.since = now(); live(); }, "quiet")] };
    if (early.length) return { key: `early${key}${early}`, foot: rhythm(), body: () => [h("b", {}, "Leave the device off for a moment."), muted(`${early.map((id) => line(id)?.name || mains().find((m) => m.id === id)?.name).join(" and ")} is still high from before.`)] };
    if (!C.spotter.ready(here)) return { key: "ready?", foot: rhythm(), body: () => [h("b", {}, "Keep the device off. Learning what is normal…")] };
    return { key: `go${key}`, foot: rhythm(), body: () => [h("b", {}, "Ready. Switch it on, at its highest setting."), muted("Leave it on until its breaker shows up here, then switch it off.")] };
  }

  function blinking() {
    const wait = feed(), b = C.blinker, foot = wait ? "" : rhythm();
    if (wait) return { key: `wait${wait}`, body: () => [h("b", {}, wait)], foot };
    const start = () => { C.blinker = new Blinker(); live(); };
    if (!b) return { key: "start", foot, body: () => [h("p", {}, "This finds small loads by switching them on and off twice in step with the readings. It works from about 10 W on a quiet breaker, and takes a minute or two."), muted("Switch off everything else on this switch's circuit that comes and goes. If it can't tell, use By breaker."), button("The light is off. Start", start, "primary")] };
    const step = b.phases.length;
    if (!b.done) return { key: `step${step}${b.seen}`, foot, body: () => [h("b", {}, b.seen ? `Now switch the light ${BLINK[step] ? "on" : "off"}, then tap.` : `Leave it ${BLINK[step - 1] ? "on" : "off"} until the next reading…`),
      muted(`Step ${step} of ${BLINK.length}`), b.seen && button(`It is ${BLINK[step] ? "on" : "off"}`, () => { b.flip(now()); live(); }, "primary")] };
    const { found, sure } = b.result(ids(measured()));
    return { key: `end${found.map((x) => x.id)}`, foot, body: () => [
      h("b", {}, !found.length ? "No breaker followed the light." : sure ? "This breaker followed the light." : "More than one breaker followed it."),
      ...found.slice(0, 3).map((x, i) => button([label(line(x.id)), h("small", {}, `+${watt(x.watts)}`)], () => card.save(x.id, "blink", x.watts), i ? "found" : "primary found")),
      !found.length && muted("The light may use too little power to stand out. Use By breaker."), button("Try again", start, "quiet")] };
  }

  // --- the breakers and what is on them ---

  function listTab(all) {
    if (!lines().length) return [muted("First choose the breakers under Set up.")];
    const on = (id) => all.flatMap((p) => resultsOf(p).filter((r) => r.circuit === id).map((r) => ({ p, r })));
    const dead = all.filter((p) => resultsOf(p).some((r) => r.dead));
    return [
      muted("Lights are quickest here: switch every light on, switch one breaker off, open it below and tick everything that went dark."),
      ...lines().map((c) => h("details", { className: "breaker" }, h("summary", {}, swatch(c.id), h("span", {}, label(c), h("small", { className: "muted" }, `${on(c.id).length} found${c.entities.length ? "" : ", no sensor"}`)), h("span", { className: "muted", "data-line": c.id })),
        ...on(c.id).map(({ p, r }) => h("button", { className: "sensor-row plain", onclick: () => pick(p.key) }, h("span", {}, `${p.name}${r.half ? ` (${r.half.slice(1)})` : ""}`, h("small", {}, [p.room, r.switched && `switched by ${r.switched}`, r.gfci && `GFCI: ${r.gfci}`, r.note].filter(Boolean).join(" · "))))),
        h("div", { className: "actions" }, button("This breaker is off: tick what went dead", () => { C.off = { id: c.id, ticked: new Set() }; app.render(); })))),
      dead.length && h("h2", {}, "No power"), ...dead.map(row),
      h("div", { className: "actions" }, button("Download the list", download)),
    ];
  }

  function offCheck(all) {
    const c = line(C.off.id), ticked = C.off.ticked;
    if (!c) { C.off = null; return listTab(all); }
    const rooms = Map.groupBy(all.filter((p) => !p.lost && !isDone(p)), (p) => `${p.floor}, ${p.room}`);
    return [
      h("h2", {}, `${label(c)} is off`),
      h("p", { className: "note" }, "Before you switch a breaker off: save work on computers, and leave fridges, freezers and medical devices off only briefly. If it also feeds your router or Home Assistant, this page stops until it is back on, so note the results on paper for that one."),
      muted("Tick everything that has no power now, and is fine with the breaker on. Things already matched are left out."),
      ...[...rooms].flatMap(([room, list]) => [h("h3", {}, room), ...list.map((p) => h("label", { className: "check" }, h("input", { type: "checkbox", checked: ticked.has(p.key), onchange: (e) => { if (e.target.checked) ticked.add(p.key); else ticked.delete(p.key); } }), h("span", {}, p.name, p.kind === "outlet" ? "" : ` (${KINDS[p.kind].toLowerCase()})`)))]),
      h("div", { className: "actions sticky" }, button("Save", () => {
        const at = new Date().toISOString();
        const chosen = all.filter((p) => ticked.has(p.key));
        change((d) => { for (const { key, name, kind, floor, room } of chosen) d.results[key] = { circuit: c.id, how: "breaker", at, point: { name, kind, floor, room } }; }).then((ok) => { if (ok) { C.off = null; app.render(); } });
      }, "primary"), button("Cancel", () => { C.off = null; app.render(); })),
    ];
  }

  function download() {
    // A leading = + - @ would be run as a formula by a spreadsheet
    const cell = (v) => `"${String(v ?? "").replace(/^[=+\-@\t]/, "'$&").replaceAll('"', '""')}"`;
    const rows = [["Breaker", "Circuit", "Floor", "Room", "Name", "Half", "Kind", "How it was found", "Watts", "Wall switch", "GFCI", "Note"]];
    for (const p of points()) for (const r of resultsOf(p).length ? resultsOf(p) : [{}]) {
      const c = line(r.circuit);
      rows.push([c?.breaker, r.dead ? "No power" : c?.name || "Not tested", p.floor, p.room, p.name, r.half?.slice(1), KINDS[p.kind], HOW[r.how], r.watts, r.switched, r.gfci, r.note]);
    }
    const link = h("a", { href: URL.createObjectURL(new Blob(["\ufeff", rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" })), download: "breakers.csv" });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  // --- the panel, space by space ---

  /** Over how long, and how much. Several sensors on one breaker are added up. */
  function useOf(c) {
    const parts = c.entities.map((e) => C.use?.use[e]);
    if (!parts.length || !parts.every(Boolean)) return null;
    return { days: Math.min(...parts.map((p) => p.days)), used: Math.max(...parts.map((p) => p.used)), mean: parts.reduce((n, p) => n + p.mean, 0), max: parts.reduce((n, p) => n + p.max, 0) };
  }
  const useText = (u) => `${watt(u.mean)} on average, ${watt(u.max)} at most, in use on ${u.used} of ${u.days} ${u.days === 1 ? "day" : "days"}`;
  const foundOn = (all, id) => all.flatMap((p) => resultsOf(p).filter((r) => r.circuit === id).map((r) => ({ ...p, half: r.half })));

  function panelTab(all) {
    if (C.slot) return slotCard(all);
    const panelInfo = C.data.meter.panel || {}, { rows, loose } = spacesOf(lines(), panelInfo.spaces);
    const cell = (space) => h("div", { className: "space" }, h("b", {}, space.n), ...(space.circuits.length ? space.circuits.map((c) => h("button", { style: `--c:${colour(c.id)}`, onclick: () => { C.slot = c.id; app.render(); } },
      c.name, h("small", {}, [c.amps ? `${c.amps} A` : "? A", slotsOf(c).length > 1 && "double", c.note && "note"].filter(Boolean).join(", ")), h("small", { "data-line": c.id }))) : [h("small", { className: "muted" }, "Empty or not filled in")]));
    const idle = lines().filter((c) => { const u = useOf(c); return u && u.used === 0; });
    return [
      rows.length ? muted(`${panelInfo.main ? `${panelInfo.main} A main. ` : ""}Facing the panel. Choose a breaker to see or change it.`) : muted("Give each breaker its space number under Set up, or load a panel file. Odd numbers are on the left, even on the right. A double breaker is 2/4. For two breakers sharing a space, add A or B, as in 6A."),
      rows.length > 0 && h("div", { className: "spaces" }, ...rows.flat().map(cell)),
      loose.length > 0 && h("h2", {}, "Without a space number"), ...loose.map((c) => h("button", { className: "sensor-row plain", onclick: () => { C.slot = c.id; app.render(); } }, c.name)),
      h("h2", {}, "Which breakers are hardly used?"),
      muted("Home Assistant keeps daily figures for each sensor. This reads up to 90 days of them, one breaker at a time, and changes nothing."),
      button(C.asking ? "Reading…" : C.use ? "Read again" : "Look at past use", askUse, "", { disabled: C.asking }),
      C.use && !C.use.complete && h("p", { className: "note" }, "Home Assistant answered slowly or not at all, so this stopped early. Some breakers are missing."),
      C.use && (idle.length ? h("div", {}, h("h3", {}, "Never above 30 W in that time"), ...idle.map((c) => h("button", { className: "sensor-row plain", onclick: () => { C.slot = c.id; app.render(); } }, h("span", {}, label(c), h("small", {}, useText(useOf(c))))))) : muted("Every breaker with figures was used in that time.")),
      C.use && h("p", { className: "note" }, "Hardly used doesn't mean spare. It may feed something seasonal, a smoke alarm or an outlet that must have its own breaker, and a load that runs for a few seconds can fall between two readings. Find out what each one feeds, then let an electrician decide."),
      h("h2", {}, "Files"),
      h("div", { className: "actions" }, button("Load a panel file", loadPanel), rows.length > 0 && button("Save a panel file", () => save("panel.json", JSON.stringify(panelFile(C.data.meter), null, 1), "application/json")),
        rows.length > 0 && button("Directory to print", () => save("panel-directory.html", directory(C.data.meter, (id) => foundOn(all, id).map((p) => `${p.room}: ${p.name}${p.half ? ` (${p.half.slice(1)})` : ""}`)), "text/html"))),
    ];
  }

  function slotCard(all) {
    const c = line(C.slot);
    if (!c) { C.slot = null; return panelTab(all); }
    const set = (key, value) => change((d) => { const x = d.meter.circuits.find((y) => y.id === c.id); if (x) { if (value) x[key] = value; else delete x[key]; } });
    const field = (key, text, hint, more = {}) => h("label", {}, h("span", {}, text), h("input", { value: c[key] || "", placeholder: hint, maxLength: 200, onchange: (e) => set(key, e.target.value.trim()), ...more }));
    const u = useOf(c), here = foundOn(all, c.id), mate = c.shares && line(c.shares);
    const share = (id) => change((d) => { const by = (i) => d.meter.circuits.find((x) => x.id === i), x = by(c.id); if (!x) return;
      for (const other of d.meter.circuits) if (other.shares === c.id || (id && other.shares === id)) delete other.shares;
      if (id && by(id)) { x.shares = id; by(id).shares = c.id; } else delete x.shares; });
    return [
      h("div", { className: "actions back" }, button("‹ Panel", () => { C.slot = null; app.render(); })),
      h("h2", {}, label(c)), h("p", { className: "muted" }, c.entities.length ? "Now " : "No sensor on this breaker.", h("span", { "data-line": c.id })), u && muted(useText(u)),
      h("h3", {}, `Found on it (${here.length})`), ...here.map((p) => h("button", { className: "sensor-row plain", onclick: () => { C.slot = null; pick(p.key); } }, h("span", {}, p.name, h("small", {}, p.room)))),
      !here.length && muted("Nothing yet. Test outlets and lights to fill this in."),
      field("name", "Name", "", { maxLength: 60, onchange: (e) => (e.target.value.trim() ? set("name", e.target.value.trim()) : app.render()) }),
      h("div", { className: "pair" }, field("breaker", "Space", "Such as 5, 2/4 or 6A", { maxLength: 12, onchange: (e) => set("breaker", e.target.value.trim().toUpperCase()) }),
        h("label", {}, h("span", {}, "Size"), h("select", { onchange: (e) => set("amps", Number(e.target.value)) }, h("option", { value: "" }, "Not known"), ...SIZES.map((a) => h("option", { value: a, selected: c.amps === a }, `${a} A`))))),
      field("label", "Written on the panel", "Nothing"), field("note", "Note or still to check", ""),
      h("label", {}, h("span", {}, "May share a neutral wire with"), h("select", { onchange: (e) => share(e.target.value) }, h("option", { value: "" }, "None known"), ...lines().filter((x) => x !== c).map((x) => h("option", { value: x.id, selected: c.shares === x.id }, label(x))))),
      mate && h("p", { className: "note" }, `Switching this one off can leave ${label(mate)} live in the same cable or box. Such a pair must stay on opposite sides of the supply, so moving or joining either one is for an electrician.`),
    ];
  }

  async function askUse() {
    C.asking = true; app.render();
    try {
      const response = await fetch("api/circuits/use");
      if (!response.ok) throw new Error(`the server answered ${response.status}`);
      C.use = await response.json();
    } catch (error) { app.notice(`Past use could not be read: ${error.message}.`); }
    C.asking = false;
    if (C.open) app.render();
  }

  function loadPanel() {
    const input = h("input", { type: "file", accept: ".json,application/json", onchange: async () => {
      let data;
      try { data = mergePanel(C.data.meter, JSON.parse(await input.files[0].text()), C.sensors.map((x) => x.id), uid); } catch (error) { return app.notice(`${input.files[0].name} was not loaded. ${error instanceof SyntaxError ? "It is not a panel file." : error.message}`); }
      if (await change((d) => { d.meter = data; })) app.notice(`Loaded ${data.circuits.length} breakers.`);
    } });
    input.click();
  }

  function save(name, text, type) {
    const link = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  // --- set up ---

  function setupTab() {
    C.setup ??= JSON.parse(JSON.stringify(C.data.meter));
    const m = C.setup, used = new Set([...m.circuits, ...m.mains].flatMap((c) => c.entities)), edit = (action) => () => { action(); app.render(); };
    const sensorPick = (c) => h("select", { "aria-label": "Sensor", onchange: (e) => { c.entities = e.target.value ? [e.target.value] : []; app.render(); } },
      h("option", { value: "" }, "No sensor"),
      c.entities.length > 1 && h("option", { value: c.entities[0], selected: true }, `${c.entities.length} sensors together`),
      ...C.sensors.filter((s) => c.entities.includes(s.id) || !used.has(s.id)).map((s) => h("option", { value: s.id, selected: c.entities.length === 1 && c.entities[0] === s.id }, s.name)));
    const input = (c, key, text, more = {}) => h("input", { value: c[key] ?? "", placeholder: text, "aria-label": text, onchange: (e) => { c[key] = e.target.value.trim() || undefined; }, ...more });
    return [
      !C.sensors.length && h("p", { className: "note" }, "Home Assistant has no sensors in watts yet, so only By breaker will work."),
      muted("One entry for each breaker. The number is the one next to the breaker in the panel, if you know it."),
      C.sensors.length > 0 && button(m.circuits.length ? "Start again from the energy monitor" : "Fill in from my energy monitor", propose, m.circuits.length ? "" : "primary"),
      h("h2", {}, "Breakers"),
      ...m.circuits.map((c) => h("div", { className: "inner" }, h("div", { className: "trio breaker-edit" }, input(c, "breaker", "No.", { maxLength: 12, onchange: (e) => { c.breaker = e.target.value.trim().toUpperCase() || undefined; } }), input(c, "name", "Name", { maxLength: 60, onchange: (e) => { c.name = e.target.value.trim() || c.name; } }),
        h("select", { "aria-label": "Size", onchange: (e) => { c.amps = Number(e.target.value) || undefined; } }, h("option", { value: "" }, "? A"), ...SIZES.map((a) => h("option", { value: a, selected: c.amps === a }, `${a} A`)))),
        h("div", { className: "row" }, sensorPick(c), button("Remove", edit(() => { m.circuits = m.circuits.filter((x) => x !== c); }), "quiet")))),
      button("+ Breaker", edit(() => m.circuits.push({ id: uid(), name: `Breaker ${m.circuits.length + 1}`, entities: [] }))),
      h("h2", {}, "Whole house"), muted("The sensors on the main wires. They show when an outlet is on a breaker without a sensor."),
      ...m.mains.map((c) => h("div", { className: "row" }, sensorPick(c), button("Remove", edit(() => { m.mains = m.mains.filter((x) => x !== c); }), "quiet"))),
      button("+ Main", edit(() => m.mains.push({ id: uid(), name: `Main ${m.mains.length + 1}`, entities: [] }))),
      h("div", { className: "actions sticky" }, button("Save", () => change((d) => { d.meter = m; }).then((ok) => { if (ok) { C.setup = null; C.tab = "test"; app.render(); } }), "primary"), button("Cancel", go("test"))),
    ];
  }

  /** Names from the Energy dashboard if it has them, else every sensor of the device with the most of them. */
  async function propose() {
    const found = await fetch("api/circuits/names").then((r) => r.json()).catch(() => ({ circuits: [], mains: [] }));
    let { circuits: list, mains: top } = found;
    if (list.length < 2) {
      const groups = [...Map.groupBy(C.sensors, (s) => s.device || "?").entries()].filter(([d]) => d !== "?").sort((a, b) => b[1].length - a[1].length);
      const isMain = (s) => /\b(mains?|total|phase|leg|grid)\b/i.test(s.name), all = groups[0]?.[1] || [];
      list = all.filter((s) => !isMain(s)).map((s) => ({ name: s.name.slice(0, 60), entities: [s.id] }));
      top = all.filter(isMain).map((s) => ({ name: s.name.slice(0, 60), entities: [s.id] }));
    }
    if (!C.setup) return;
    const before = [...C.setup.circuits, ...C.setup.mains];
    // A breaker keeps its identity, number and size, so its results stay with it
    const keep = (c) => { const old = before.find((b) => b.entities.some((e) => c.entities.includes(e))); return { ...(old || { id: uid() }), name: c.name, entities: c.entities }; };
    C.setup = { circuits: [...list.map(keep), ...C.setup.circuits.filter((c) => !c.entities.length)], mains: top.map(keep) };
    if (!list.length) app.notice("No energy monitor with separate circuits was found. You can add breakers by hand.");
    app.render();
  }

  return { enter, leave, render, look, pick };
}
