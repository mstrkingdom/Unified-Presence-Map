import * as G from "./geometry.js";
import { circuits } from "./circuits.js";
import { CATALOG, modelOf, ownSettings, partsOf, setOwn, shownParts, techLine, techOf } from "./catalog.js";
import { BASES, basisOf, ELECTRICS, readSh3d, refOf, writeSh3d } from "./sh3d.js";
import { format, parse } from "./units.js";

const COLORS = ["#0f8a5f", "#d9622b", "#2f6fd0", "#b8349a", "#a07c00", "#0a8fa3", "#c93545", "#6a58d6"];
const PEOPLE = new Set(["person", "child", "unknown"]);
const LISTS = ["rooms", "walls", "doors", "furniture", "zones", "sensors", "planned", "electrics"];
const $ = (id) => document.getElementById(id);
const svg = $("map");

const S = {
  layout: null, floor: null, mode: "live", tool: "select", placing: null, selected: null, draft: null, showReal: true,
  sensors: new Map(), live: new Map(), areas: [], floors: [], imperial: false, connected: false, error: null, socket: false,
  view: { x: 0, y: 0, scale: 0.8 }, undo: [], redo: [], saving: false, unsaved: false, problem: null, shapes: "",
};

// --- small helpers ---------------------------------------------------------

/** Text always goes in as text, so names from Home Assistant can never become markup. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "style") node.style.cssText = value;
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function s(tag, attrs = {}, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) if (value !== null && value !== undefined) node.setAttribute(key, value);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** replaceChildren, minus the parts that do not apply right now. */
const fill = (node, ...children) => node.replaceChildren(...children.flat().filter((c) => c || c === ""));

const word = (type) => type.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
const uid = () => Math.random().toString(36).slice(2, 10);
const path = (points) => points.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
const show = (cm) => format(cm, S.imperial);
const floor = () => S.layout.floors.find((f) => f.id === S.floor) || S.layout.floors[0];
const emptyFloor = (name) => ({ id: uid(), name, rooms: [], walls: [], doors: [], furniture: [], zones: [], sensors: [], planned: [], electrics: [] });
const item = (sel = S.selected) => sel && floor()[sel.kind]?.find((i) => i.id === sel.id);
/** Everything with a wall in it: rooms and loose walls. */
const built = (f = floor()) => [...f.rooms, ...f.walls];
const px = (n) => n / S.view.scale;
const editing = () => S.mode === "edit" || S.mode === "plan";
/** Usual heights of outlets and switches, to the middle, in cm. */
const HEIGHTS = { outlet: 38, switch: 122 };
const isSensor = (kind) => kind === "sensors" || kind === "planned";
/** The real sensors to draw. Planned ones only show in Plan mode, where the real ones can be left out. */
const realSensors = (f = floor()) => ((S.mode === "plan" && !S.showReal) || S.mode === "circuits" ? [] : f.sensors);
const plannedSensors = (f = floor()) => (S.mode === "plan" ? f.planned : []);

// --- changes, undo and saving ----------------------------------------------

function remember() {
  S.undo.push(JSON.stringify(S.layout.floors));
  if (S.undo.length > 100) S.undo.shift();
  S.redo = [];
}

function change(action) {
  remember();
  action();
  changed();
}

function changed() {
  S.unsaved = true;
  render();
  clearTimeout(changed.timer);
  changed.timer = setTimeout(save, 500);
}

function step(from, to) {
  if (!S[from].length) return;
  S[to].push(JSON.stringify(S.layout.floors));
  S.layout.floors = JSON.parse(S[from].pop());
  if (!item()) S.selected = null;
  changed();
}

async function save() {
  if (S.saving || !S.unsaved || S.problem?.conflict) return;
  S.saving = true;
  S.unsaved = false;
  try {
    const response = await fetch("api/layout", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base: S.layout.revision, layout: S.layout }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 409) {
      S.unsaved = true;
      S.problem = { conflict: true, text: "This map was changed in another window. Your last changes here are not saved." };
    } else if (!response.ok) {
      throw new Error(body.error || `The server answered ${response.status}`);
    } else {
      S.layout.revision = body.revision;
      S.problem = null;
    }
  } catch (error) {
    S.unsaved = true;
    S.problem = { text: `Not saved yet: ${error.message}. Trying again.` };
    setTimeout(save, 4000);
  }
  S.saving = false;
  renderStatus();
  if (S.unsaved && !S.problem) save();
}

async function loadLayout() {
  const response = await fetch("api/layout");
  if (!response.ok) throw new Error("The map could not be loaded");
  S.layout = await response.json();
  normalise();
  Object.assign(S, { undo: [], redo: [], unsaved: false, problem: null, selected: null, draft: null });
  if (!S.layout.floors.some((f) => f.id === S.floor)) S.floor = (S.layout.floors.find((f) => f.start) || S.layout.floors[0]).id;
  seedFloors();
  adoptAliases();
}

/** A brand new map starts with the floors Home Assistant already knows. */
function seedFloors() {
  if (!S.layout || S.layout.revision || S.unsaved || !S.floors.length) return;
  const used = S.floors.filter((f) => S.areas.some((a) => a.floor === f.id));
  if (!used.length || S.layout.floors.some((f) => LISTS.some((k) => f[k].length))) return;
  S.layout.floors = used.sort((a, b) => (a.level ?? 0) - (b.level ?? 0)).map((f) => ({ ...emptyFloor(f.name), ha: f.id }));
  S.floor = S.layout.floors[0].id;
}

// --- live connection -------------------------------------------------------

function connect() {
  const url = new URL("ws", location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  ws.onopen = () => { S.socket = true; renderStatus(); };
  ws.onclose = () => {
    S.socket = false;
    S.live.clear(); // old positions would look like people who are still there
    if (S.layout) render();
    setTimeout(connect, 2000);
  };
  ws.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.type === "sensors") {
      Object.assign(S, { areas: data.areas, floors: data.floors, imperial: data.imperial, connected: data.connected, error: data.error });
      S.sensors = new Map(data.sensors.map((x) => [x.id, x]));
      S.live = new Map(data.connected ? data.live.map((x) => [x.id, x]) : []);
      if (S.layout) { seedFloors(); adoptAliases(); render(); if (!fit.done) fit(); }
    } else if (data.type === "live") {
      for (const x of data.live) S.live.set(x.id, x);
      if (S.layout) renderLive();
    } else if (data.type === "layout" && data.revision > S.layout?.revision && !S.saving && !S.unsaved) {
      loadLayout().then(render).catch(() => {});
    }
  };
}

// Home Assistant can hold one sensor several times. If the map has one of the other entries, move it to the one that measures.
function adoptAliases() {
  const placed = new Set(S.layout.floors.flatMap((f) => f.sensors.map((p) => p.id)));
  for (const info of S.sensors.values()) {
    for (const p of S.layout.floors.flatMap((f) => f.sensors)) {
      if (!info.aliases.includes(p.id) || placed.has(info.id)) continue;
      if (S.selected?.kind === "sensors" && S.selected.id === p.id) S.selected.id = info.id;
      p.id = info.id;
      placed.add(info.id);
    }
  }
}

// --- sensors ---------------------------------------------------------------

const findPlaced = (id) => {
  for (const f of S.layout.floors) {
    const placed = f.sensors.find((x) => x.id === id);
    if (placed) return { floor: f, placed };
  }
  return null;
};

const infoOf = (placed) => (placed.model ? null : S.sensors.get(placed.id));

/** How one part of a sensor sees: its main one unless another is given. */
function shapeOf(placed, part = partsOf(placed, infoOf(placed))[0]) {
  const info = infoOf(placed), live = placed.model ? null : S.live.get(placed.id), own = ownSettings(placed, part, info);
  const mount = placed.mount || (live?.mount === "ceiling" ? "ceiling" : "wall");
  const ceiling = mount === "ceiling", usual = { ...part, ...(ceiling && part.ceiling) };
  // The range limits set on the device itself
  const limit = { tracking: live?.range, main: live?.range, radar: live?.range, static: live?.static_range }[part.id];
  // A wall sensor sits right on the edge of its room, so look a little into it
  const on = S.layout.floors.find((f) => f.sensors.includes(placed) || f.planned.includes(placed)) || floor();
  const top = G.ceilingAt(G.toMap(placed, ceiling ? 0 : 20, 0), on, S.layout.floors);
  return {
    fov: own.fov || usual.fov, vfov: own.vfov || usual.vfov || 70,
    range: own.range || (limit > 0 ? limit : part.range),
    halfWidth: part.half_width, cone: live?.cone || 0, mount, ceiling, top,
    height: ceiling ? top : Math.min(top, placed.height || 150), tilt: ceiling ? 90 : placed.tilt || 0,
  };
}

/** Walls that stop a view. Doors count as closed; radar can be set to see through them, infrared can't. */
function blockers(placed, part) {
  if (placed.through) return [];
  const open = (d) => d.kind === "opening" || (d.kind !== "window" && placed.doors && part.kind !== "pir");
  return G.walls(built(), floor().doors.filter(open));
}
const viewOf = (placed, part) => [placed, shapeOf(placed, part), blockers(placed, part), (placed.model ? 0 : S.live.get(placed.id)?.angle) || 0];

function stateText(info, live) {
  if (!live || !live.online) return "Offline";
  const people = live.targets.filter((t) => PEOPLE.has(t.type)).length;
  if (people) return people === 1 ? "1 person tracked" : `${people} people tracked`;
  if (info.can_track_live && live.live_tracking === false) return "Live tracking is off";
  if (live.present) return info.tracks ? "Someone there, position unknown" : "Someone there";
  return "Clear";
}

function dotsOf(placed) {
  const live = S.live.get(placed.id);
  if (!live?.online) return [];
  return live.targets.map((t) => ({ ...t, key: `${placed.id}/${t.id}`, color: placed.color, at: G.toMap(placed, t.f, t.r, live.angle) }));
}

// --- drawing the map -------------------------------------------------------

const layers = {}, labels = new Map(); // labels: how far each room's name now sits from the middle of the room
const root = s("g");
for (const name of ["grid", "rooms", "furniture", "zones", "coverage", "native", "walls", "doors", "electrics", "names", "trails", "sensors", "dots", "handles"]) {
  root.append((layers[name] = s("g")));
}
svg.append(root);

function place() {
  const v = S.view;
  root.setAttribute("transform", `translate(${-v.x * v.scale} ${-v.y * v.scale}) scale(${v.scale})`);
}

function renderMap() {
  const f = floor(), edit = S.mode === "edit";
  svg.classList.toggle("edit", editing());
  svg.classList.toggle("drawing", editing() && S.tool !== "select");
  place();
  drawGrid();
  // A long name on a narrow, tall piece reads better along it
  const upright = (x) => {
    const [across, down] = Math.abs(Math.sin(G.rad(x.turn || 0))) > 0.7 ? [x.d, x.w] : [x.w, x.d];
    return down > across && x.name.length * 6 > across * S.view.scale;
  };
  /** Zoomed out, a name that runs far past its piece only gets in the way. */
  const fitsName = (x) => !x.hideLabel && x.name && x.name.length * 6 < Math.max(x.w, x.d) * S.view.scale * 1.4;
  const isSelected = (kind, id) => S.selected?.kind === kind && S.selected.id === id;
  const mark = (kind, id) => `${edit ? " movable" : ""}${isSelected(kind, id) ? " selected" : ""}`;

  layers.rooms.replaceChildren(...f.rooms.map((r) =>
    s("polygon", { points: path(r.points), class: `room${r.drop > 0 ? " low" : ""}${mark("rooms", r.id)}`, "data-kind": "rooms", "data-id": r.id })),
    // A step down: a line along the edge with short strokes on the lower side, as on a map of hills
    ...G.steps(f.rooms, f.doors).map(({ a, b, low }) => {
      const count = Math.max(1, Math.round(G.dist(a, b) / px(12))), at = (t, out) => `${a[0] + (b[0] - a[0]) * t + low[0] * out} ${a[1] + (b[1] - a[1]) * t + low[1] * out}`;
      return s("path", { class: "drop", "stroke-width": px(1.5), d: `M${at(0, 0)}L${at(1, 0)}${Array.from({ length: count }, (_, i) => `M${at((i + 0.5) / count, 0)}L${at((i + 0.5) / count, px(6))}`).join("")}` });
    }));
  layers.furniture.replaceChildren(...f.furniture.map((piece) => {
    const x = piece.fixed ? G.flush(piece, built(f)) : piece;
    // Built-in pieces are drawn like the walls; the line stays inside, so the size is right
    const line = x.fixed && !x.lines ? Math.min(Math.max(3, px(1.5)), x.w / 3, x.d / 3) : 0;
    const look = { class: `${x.lines ? "steps" : x.fixed ? "fixture" : "furniture"}${x.fixed ? mark("furniture", x.id).replace(" movable", "") : mark("furniture", x.id)}`, "stroke-width": line || px(1), "data-kind": "furniture", "data-id": x.id };
    return s("g", { transform: `translate(${x.x} ${x.y}) rotate(${x.turn || 0})` },
      x.shape ? s("polygon", { points: path(G.outline({ ...x, w: x.w - line, d: x.d - line, arm: (x.arm || 66) - line })), "stroke-linejoin": "round", ...look })
        : s("rect", { x: (line - x.w) / 2, y: (line - x.d) / 2, width: x.w - line, height: x.d - line, rx: x.fixed ? 0 : 5, ...look }),
      ...(x.lines || []).map((l) => s("polyline", { points: path(l.map(([a, b]) => [(a - 0.5) * x.w, (b - 0.5) * x.d])), class: "step", "stroke-width": px(1) })),
      fitsName(x) && text(x.name, x.shape === "corner" ? [(Math.min(x.arm || 66, x.w) - x.w) / 2, 0] : [0, 0], 11, "name sub", -(x.turn || 0) - (upright(x) ? 90 : 0)));
  }));
  layers.zones.replaceChildren(...f.zones.map((z) =>
    s("polygon", { points: path(z.points), class: `zone${mark("zones", z.id)}`, "data-kind": "zones", "data-id": z.id })));

  // What you grab a wall by. A railing's is slim, so a low wall under it can still be picked
  const wallHold = (w) => s("line", { x1: w.points[0][0], y1: w.points[0][1], x2: w.points[1][0], y2: w.points[1][1], stroke: isSelected("walls", w.id) ? "" : "transparent", "stroke-width": w.rail ? Math.max(5, px(4)) : Math.max(16, px(12)), class: mark("walls", w.id).trim(), "data-kind": "walls", "data-id": w.id });
  const wallLines = G.walls(built(f), f.doors), wide = Math.max(9, px(2.5));
  layers.walls.replaceChildren(...wallLines.flatMap(([a, b], i) => {
    const line = { x1: a[0], y1: a[1], x2: b[0], y2: b[1], "pointer-events": "none" };
    // A half wall is hollow, a railing thin with posts
    return [s("line", { ...line, class: "wall", "stroke-width": wide }), wallLines[i].height && s("line", { ...line, class: "wall-top", "stroke-width": wide - Math.max(4, px(2)) })].filter(Boolean);
  }),
    ...f.walls.filter((w) => w.basis && w.basis !== "measured").map((w) => s("line", { x1: w.points[0][0], y1: w.points[0][1], x2: w.points[1][0], y2: w.points[1][1], "pointer-events": "none", class: "wall-top", "stroke-width": wide + 1, "stroke-dasharray": `${wide * 0.6} ${wide * 1.4}`, "stroke-linecap": "butt" })),
    ...f.walls.filter((w) => w.rail).flatMap((w) => {
      const line = { x1: w.points[0][0], y1: w.points[0][1], x2: w.points[1][0], y2: w.points[1][1], "pointer-events": "none" };
      return [s("line", { ...line, class: "wall", "stroke-width": wide / 4 }), s("line", { ...line, class: "wall", "stroke-width": wide * 0.7, "stroke-dasharray": `0.1 ${Math.max(18, px(8))}` })];
    }),
    ...f.walls.filter((w) => !G.isLow(w)).map(wallHold));
  layers.doors.replaceChildren(...f.doors.flatMap((d) => {
    const ends = G.doorEnds(d, built(f));
    if (!ends) return [];
    const line = { x1: ends[0][0], y1: ends[0][1], x2: ends[1][0], y2: ends[1][1] };
    return [
      d.kind === "window" && s("line", { ...line, class: "glass", "stroke-width": Math.max(5, px(1.5)) }),
      d.kind !== "opening" || isSelected("doors", d.id) ? s("line", { ...line, class: `door${isSelected("doors", d.id) ? " selected" : ""}`, "stroke-width": px(d.kind === "window" ? 0 : 2), "stroke-dasharray": `${px(3)} ${px(3)}` }) : null,
      s("line", { ...line, stroke: "transparent", "stroke-width": Math.max(24, px(16)), class: edit ? "movable" : "", "data-kind": "doors", "data-id": d.id }),
    ].filter(Boolean);
  }), ...f.walls.filter(G.isLow).sort((m, n) => Boolean(m.rail) - Boolean(n.rail)).map(wallHold));

  // Usual symbols, just off the wall in the room they serve. Dashed: from a photo. Dotted and faint: only in a similar house. A question mark: inferred
  layers.electrics.replaceChildren(...f.electrics.map((x) => {
    const r = Math.max(px(6), Math.min(8, px(9))), h = G.rad(x.heading), at = [x.x + Math.cos(h) * (r + 5), x.y + Math.sin(h) * (r + 5)], shape = { class: `${isSelected("electrics", x.id) ? "selected" : ""}` };
    const fed = S.mode === "circuits" && Circuits.look(x); // coloured by breaker, with its number
    if (fed) shape.class = fed.selected ? "selected" : "";
    const sign = (value) => s("text", { "font-size": r * (value.length > 2 ? 0.9 : value.length > 1 ? 1.2 : 1.5), dy: "0.35em" }, value);
    return s("g", { class: `electric ${basisOf(x)}${fed?.text ? " fed" : ""}${edit ? " movable" : ""}`, "stroke-width": r / 5, transform: `translate(${at[0]} ${at[1]})`, style: fed ? `--electric:${fed.colour}` : "", "data-kind": "electrics", "data-id": x.id },
      s("circle", { r: Math.max(r, px(fed ? 14 : edit ? 11 : 6)), fill: "transparent", stroke: "none" }),
      x.kind === "switch" ? [s("rect", { x: -r, y: -r, width: 2 * r, height: 2 * r, rx: r / 3, ...shape }), sign(fed?.text || (basisOf(x) === "inferred" ? "?" : "S"))]
        : [s("circle", { r, ...shape }), fed?.text || basisOf(x) === "inferred" ? sign(fed?.text || "?") : s("path", { d: `M${-r * 0.35} ${-r * 0.5}V${r * 0.5}M${r * 0.35} ${-r * 0.5}V${r * 0.5}`, fill: "none", "stroke-dasharray": "none" })],
      s("title", {}, `${x.name}, ${show(x.height ?? HEIGHTS[x.kind])} up\n${BASES[basisOf(x)]}${x.note ? `\n${x.note}` : ""}`));
  }));
  $("view-buttons").querySelector("[data-view=electrics]").hidden = !f.electrics.length;

  const nameScale = (points, name) => {
    const box = G.bounds(points);
    return Math.max(9, Math.min(15, (box.w * S.view.scale) / Math.max(4, name.length * 0.62)));
  };
  // Keep room names clear of the names, and where it can the shapes, of the furniture; a name that was dragged stays put
  const taken = f.furniture.flatMap((x) => {
    const up = upright(x), across = px(x.name.length * 6.2 + 6), sideways = Math.abs(Math.sin(G.rad(x.turn || 0))) > 0.7;
    return [fitsName(x) && { x: x.x, y: x.y, w: up ? px(15) : across, h: up ? across : px(15) },
      { x: x.x, y: x.y, w: sideways ? x.d : x.w, h: sideways ? x.w : x.d, soft: true }].filter(Boolean);
  });
  labels.clear();
  layers.names.replaceChildren(
    ...f.rooms.filter((r) => !r.hideLabel).map((r) => {
      const home = G.labelPoint(r.points), usual = nameScale(r.points, r.name), withArea = showArea(r.points);
      const box = (size, area) => ({ size, area, w: px(Math.max(r.name.length * size * 0.56, area.length * 6) + 6), h: px(area ? size + 19 : size + 5) });
      // In a cramped room the size goes first, then the letters shrink
      const tries = [usual > 11 && box(usual, withArea), box(usual, ""), box(9, "")].filter(Boolean);
      let at = r.label && [home[0] + r.label[0], home[1] + r.label[1]], use = tries[0];
      for (const t of at ? [] : tries) if ((at = G.labelSpot(r.points, t.w, t.h, taken, t === tries.at(-1)))) { use = t; break; }
      const { size, area, w, h } = use;
      taken.push({ x: at[0], y: at[1], w, h });
      labels.set(r.id, [at[0] - home[0], at[1] - home[1]]);
      const up = area ? px((size + 3) / 2) : 0;
      return s("g", {}, edit && S.tool === "select" && s("rect", { x: at[0] - w / 2, y: at[1] - h / 2, width: w, height: h, class: "label-hold movable", "data-kind": "label", "data-id": r.id }),
        text(r.name, [at[0], at[1] - up], size, "name"), area && text(area, [at[0], at[1] + up], 11, "name sub"));
    }),
    ...f.zones.map((z) => text(z.name, G.labelPoint(z.points), 11, "name sub")));

  layers.coverage.replaceChildren(...[...realSensors(f), ...plannedSensors(f)].map((p) => s("g", { class: `seen${p.model ? " planned" : ""}`, style: `--c:${p.color}`, "data-cover": p.id },
    ...shownParts(p, infoOf(p)).map((part) => {
      const view = viewOf(p, part), ground = G.footprint(...view);
      return s("g", { class: `part ${part.kind}`, "data-part": part.id },
        s("polygon", { points: path(G.coverage(...view)), class: "coverage" }),
        ...ground.areas.map((a) => s("polygon", { points: path(a), class: "ground" })),
        ...ground.lines.map((l) => s("polyline", { points: path(l), class: "ground-edge" })));
    }))));
  layers.native.replaceChildren(...realSensors(f).filter((p) => !p.hideZones).flatMap((p) => {
    const live = S.live.get(p.id);
    if (!live) return [];
    const at = (q) => G.toMap(p, q[0], q[1], live.angle);
    return live.zones.flatMap((z) => {
      const lines = s("path", { d: z.edges.map(([a, b]) => `M${at(a).join(" ")}L${at(b).join(" ")}`).join(""), class: `native-edge ${z.kind}`, style: `--c:${p.color}` });
      const fills = z.kind === "monitoring" ? [] : z.polys.map((q) => s("polygon", { points: path(q.map(at)), class: `native ${z.kind}${z.on ? " on" : ""}`, style: `--c:${p.color}` }));
      const spot = z.polys.length && z.kind !== "monitoring" ? at(z.polys[0].reduce((m, q) => [m[0] + q[0] / z.polys[0].length, m[1] + q[1] / z.polys[0].length], [0, 0])) : null;
      return [...fills, lines, spot && S.view.scale > 0.5 && text(z.name, spot, 10, "name sub")].filter(Boolean);
    });
  }));
  layers.sensors.replaceChildren(...[...realSensors(f), ...plannedSensors(f)].map((p) => {
    const size = px(9), kind = p.model ? "planned" : "sensors";
    const beak = p.mount === "ceiling" ? null : s("path", { d: `M${size * 0.9} ${-size * 0.6}L${size * 1.9} 0L${size * 0.9} ${size * 0.6}Z`, class: "sensor-beak" });
    return s("g", { transform: `translate(${p.x} ${p.y}) rotate(${p.heading})`, style: `--c:${p.color}; cursor:pointer`, class: kind === "planned" ? "movable" : "", "data-kind": kind, "data-id": p.id },
      s("circle", { r: size * 2, fill: "transparent" }), beak,
      s("circle", { r: size, class: `sensor-mark${p.model ? " planned" : ""}${isSelected(kind, p.id) ? " selected" : ""}`, "stroke-width": px(3) }),
      s("title", {}, infoOf(p)?.name || p.name));
  }));
  drawHandles();
  if (isSensor(S.selected?.kind) && item()) {
    const it = item(), parts = partsOf(it, infoOf(it));
    for (const node of $("inspector").querySelectorAll("[data-ground]")) node.textContent = groundText(it, parts.find((p) => p.id === node.dataset.ground));
  }
  S.shapes = liveShape();
  renderLive(true);
}

function text(value, at, size, cls, turn = 0) {
  return s("text", { transform: `translate(${at[0]} ${at[1]}) rotate(${turn}) scale(${px(1)})`, "font-size": size, dy: "0.35em", class: cls }, value || "");
}

function showArea(points) {
  const m2 = G.area(points) / 10000;
  return S.imperial ? `${Math.round(m2 * 10.7639)} sq ft` : `${m2.toFixed(1)} m²`;
}

function drawGrid() {
  const { width, height } = svg.getBoundingClientRect(), v = S.view;
  let gap = S.imperial ? 30.48 : 100;
  while (gap * v.scale < 14) gap *= S.imperial && gap < 100 ? 10 : 5;
  const lines = [];
  for (let x = Math.ceil(v.x / gap) * gap; x < v.x + width / v.scale; x += gap) lines.push(`M${x} ${v.y}V${v.y + height / v.scale}`);
  for (let y = Math.ceil(v.y / gap) * gap; y < v.y + height / v.scale; y += gap) lines.push(`M${v.x} ${y}H${v.x + width / v.scale}`);
  layers.grid.replaceChildren(s("path", { d: lines.join(""), stroke: "var(--grid)", "stroke-width": px(1), fill: "none" }));
}

function drawHandles() {
  const nodes = [], it = item(), kind = S.selected?.kind;
  if (editing() && it && S.tool === "select") {
    if (kind === "rooms" || kind === "zones") {
      G.edges(it.points).forEach(([a, b], i) => {
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const turn = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
        nodes.push(s("rect", { x: -px(13), y: -px(5), width: px(26), height: px(10), rx: px(4), class: "handle mid", transform: `translate(${mid[0]} ${mid[1]}) rotate(${turn})`, "data-handle": "side", "data-index": i }));
        nodes.push(measure(a, b));
      });
      it.points.forEach((p, i) => nodes.push(s("circle", { cx: p[0], cy: p[1], r: px(7), class: "handle", "stroke-width": px(2), "data-handle": "corner", "data-index": i })));
    } else if (kind === "walls") {
      nodes.push(measure(...it.points));
      it.points.forEach((p, i) => nodes.push(s("circle", { cx: p[0], cy: p[1], r: px(7), class: "handle", "stroke-width": px(2), "data-handle": "corner", "data-index": i })));
    } else if (isSensor(kind)) {
      const [x, y] = [it.x + Math.cos(G.rad(it.heading)) * px(52), it.y + Math.sin(G.rad(it.heading)) * px(52)];
      nodes.push(s("line", { x1: it.x, y1: it.y, x2: x, y2: y, stroke: "var(--accent)", "stroke-width": px(1.5), "pointer-events": "none" }));
      nodes.push(s("circle", { cx: x, cy: y, r: px(8), class: "handle", "stroke-width": px(2), "data-handle": "turn" }));
    } else if (kind === "furniture" && !it.fixed) {
      const turn = G.rad(it.turn || 0), c = Math.cos(turn), n = Math.sin(turn);
      const at = [it.x + (it.w / 2) * c - (it.d / 2) * n, it.y + (it.w / 2) * n + (it.d / 2) * c];
      nodes.push(s("circle", { cx: at[0], cy: at[1], r: px(7), class: "handle", "stroke-width": px(2), "data-handle": "size" }));
    }
  }
  const d = S.draft;
  if (d) {
    const points = d.box ? box(d.box[0], d.box[1]) : [...d.points, ...(d.hover ? [d.hover] : [])];
    nodes.push(s(d.box ? "polygon" : "polyline", { points: path(points), class: "draft" }));
    if (d.box) G.edges(points).slice(0, 2).forEach(([a, b]) => nodes.push(measure(a, b)));
    else {
      for (let i = 0; i + 1 < points.length; i++) nodes.push(measure(points[i], points[i + 1]));
      d.points.forEach((p) => nodes.push(s("circle", { cx: p[0], cy: p[1], r: px(6), class: "handle", "stroke-width": px(2) })));
    }
  }
  layers.handles.replaceChildren(...nodes);
}

function measure(a, b) {
  const length = G.dist(a, b);
  if (length * S.view.scale < 45) return s("g");
  const node = text(show(length), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - px(14)], 12, "measure");
  node.setAttribute("stroke-width", 4);
  return node;
}

const box = (a, b) => [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];

/** Everything about live values that changes shapes, not just dots. */
const liveShape = () => JSON.stringify(floor().sensors.map((p) => {
  const l = S.live.get(p.id);
  return l && [l.mount, l.cone, l.range, l.static_range, l.angle, l.zones];
}));

const dotNodes = new Map(), trails = new Map();

function renderLive(force = false) {
  if (!force && liveShape() !== S.shapes) return renderMap();
  const f = floor(), now = performance.now(), dots = realSensors(f).flatMap(dotsOf), seen = new Set();
  for (const d of dots) {
    seen.add(d.key);
    const person = PEOPLE.has(d.type);
    let node = dotNodes.get(d.key);
    if (!node) {
      node = s("g", {}, s("circle"), s("text", { class: "name sub" }));
      dotNodes.set(d.key, node);
    }
    if (!node.isConnected) layers.dots.append(node);
    node.setAttribute("class", `dot${d.still ? " still" : ""}${person ? "" : " thing"}`);
    node.style.cssText = `--c:${d.color}; transform: translate(${d.at[0].toFixed(1)}px, ${d.at[1].toFixed(1)}px)`;
    node.firstChild.setAttribute("r", px(person ? 9 : 6));
    node.firstChild.setAttribute("stroke-width", px(2.5));
    node.lastChild.setAttribute("transform", `translate(0 ${px(20)}) scale(${px(1)})`);
    node.lastChild.setAttribute("font-size", 11);
    node.lastChild.textContent = person ? "" : word(d.type);
    const trail = trails.get(d.key) || [];
    const last = trail.at(-1);
    if (!last || G.dist(last.at, d.at) > 4) trail.push({ at: d.at, time: now, color: d.color });
    trails.set(d.key, trail);
  }
  for (const [key, node] of dotNodes) if (!seen.has(key)) { node.remove(); dotNodes.delete(key); trails.delete(key); }
  drawTrails();

  const arcs = [];
  for (const p of realSensors(f)) {
    const live = S.live.get(p.id), info = S.sensors.get(p.id);
    const cover = layers.coverage.querySelector(`[data-cover="${CSS.escape(p.id)}"]`);
    cover?.classList.toggle("glow", Boolean(live?.online && live.present && !live.targets.length));
    cover?.classList.toggle("offline", !live?.online);
    if (live?.online && live.present && live.distance > 0 && info && !info.tracks) {
      const half = Math.min(80, shapeOf(p).fov / 2), points = [];
      for (let a = -half; a <= half; a += 5) points.push(G.toMap(p, live.distance * Math.cos(G.rad(a)), live.distance * Math.sin(G.rad(a))));
      arcs.push(s("polyline", { points: path(points), class: "arc", style: `--c:${p.color}` }));
    }
  }
  layers.trails.append(...arcs);

  const people = dots.filter((d) => PEOPLE.has(d.type)).map((d) => d.at);
  const plain = realSensors(f).filter((p) => { const l = S.live.get(p.id); return l?.online && l.present && !l.targets.length; })
    .map((p) => G.toMap(p, 15, 0)); // just off its wall, so it counts for the room it looks into
  const rooms = G.occupiedShapes(f.rooms, people, plain), zones = G.occupiedShapes(f.zones, people, []);
  for (const node of layers.rooms.children) node.classList.toggle("on", rooms.has(node.dataset.id));
  for (const node of layers.zones.children) node.classList.toggle("on", zones.has(node.dataset.id));
  renderSidebarLive();
  renderStatus();
}

function drawTrails() {
  const now = performance.now(), lines = [];
  for (const trail of trails.values()) {
    while (trail.length > 1 && now - trail[0].time > 3000) trail.shift();
    if (trail.length > 1) lines.push(s("polyline", { points: path(trail.map((t) => t.at)), class: "trail", style: `--c:${trail[0].color}`, "stroke-width": px(5) }));
  }
  layers.trails.replaceChildren(...lines);
}

// --- panels ----------------------------------------------------------------

function render() {
  renderFloors();
  renderTools();
  renderSidebar();
  renderInspector();
  renderMap();
}

function renderFloors() {
  fill($("floors"),
    ...S.layout.floors.map((f) => h("button", { className: f.id === floor().id ? "on" : "", onclick: () => go(f.id) }, f.name)),
    S.mode === "edit" && h("button", { className: "quiet", onclick: () => change(() => {
      const added = emptyFloor(`Floor ${S.layout.floors.length + 1}`);
      S.layout.floors.push(added); S.floor = added.id; S.selected = null;
    }) }, "+ Floor"));
  $("mode-live").classList.toggle("on", S.mode === "live");
  $("mode-edit").classList.toggle("on", S.mode === "edit");
  $("mode-plan").classList.toggle("on", S.mode === "plan");
  $("mode-circuits").classList.toggle("on", S.mode === "circuits");
  document.body.classList.toggle("circuits", S.mode === "circuits");
}

function go(id) {
  S.floor = id; S.selected = null; S.draft = null;
  render(); fit();
}

const TOOLS = [["select", "Select"], ["room", "Room"], ["door", "Door"], ["furniture", "Furniture"], ["zone", "Zone"], ["electric", "Outlet"]];
const HINTS = {
  room: "Drag to draw a rectangular room, or click each corner and finish on the first one.",
  zone: "Drag to draw a zone, or click each corner and finish on the first one.",
  door: "Click a wall to put a door or opening in it.",
  electric: "Click a wall to put an outlet or light switch on it, on the side of the room it serves.",
  furniture: "Drag to draw a piece of furniture.",
};

function renderTools() {
  $("tools").hidden = !editing();
  $("tools").replaceChildren(
    ...(S.mode === "plan" ? [] : TOOLS).map(([id, name]) => h("button", { className: S.tool === id ? "on" : "", onclick: () => pickTool(id) }, name)),
    h("button", { onclick: () => step("undo", "redo"), disabled: !S.undo.length }, "Undo"),
    h("button", { onclick: () => step("redo", "undo"), disabled: !S.redo.length }, "Redo"));
  let hint = "";
  if (S.tool === "place") hint = S.mode === "plan" ? `Click where you would put the ${CATALOG.find((m) => m.id === S.placing)?.name}. It snaps to walls and corners. Esc to cancel.` : `Click where ${S.sensors.get(S.placing)?.name || "the sensor"} is. It snaps to walls and corners.`;
  else if (S.mode === "plan") hint = floor().planned.length ? "" : `Pick a sensor ${narrow.matches ? "below" : "on the left"} to try it out. Nothing here changes your real sensors.`;
  else if (S.mode === "edit") hint = S.draft?.points?.length ? "Click the next corner. Click the first one or press Enter to finish, Esc to cancel." : HINTS[S.tool] || "";
  else if (!floor().rooms.length) hint = "Nothing drawn on this floor yet. Press Edit to draw the first room.";
  $("hint").textContent = hint;
}

// The same width at which style.css puts the lists under the map
const narrow = matchMedia("(max-width: 800px)");
narrow.addEventListener("change", () => S.layout && renderTools());

function pickTool(id) {
  S.tool = id; S.draft = null; S.placing = null;
  if (id !== "select") S.selected = null;
  render();
}

function setMode(mode) {
  if (S.mode === "circuits" && mode !== "circuits") Circuits.leave();
  const entering = mode === "circuits" && S.mode !== "circuits";
  S.mode = mode; S.tool = "select"; S.draft = null; S.placing = null;
  if (mode === "plan" || mode === "circuits" || S.selected?.kind !== "sensors") S.selected = null;
  if (entering) Circuits.enter();
  const before = svg.clientHeight;
  render();
  if (svg.clientHeight !== before) fit(); // the map gets less room on a phone while testing
}

function sensorRow(info) {
  const found = findPlaced(info.id);
  return h("button", {
    className: "sensor-row", style: `--c:${found ? found.placed.color : "var(--muted)"}`, "data-sensor": info.id,
    onclick: () => {
      if (!found) { S.mode = "edit"; S.tool = "place"; S.placing = info.id; S.selected = null; S.draft = null; return render(); }
      if (found.floor.id !== floor().id) go(found.floor.id);
      S.selected = { kind: "sensors", id: info.id }; S.tool = "select"; render();
    },
  }, h("span", { className: "swatch" }), h("span", {}, info.name, h("small", {}, [info.label === info.name ? null : info.label, info.area].filter(Boolean).join(" · ")), h("small", { className: "live" })),
  h("span", { className: "tag" }, found ? "" : "Place"));
}

const partText = (part) => `${show(part.range)}, ${Math.round(part.fov)}° wide`;

const ANY = "Something else";
/** What is inside a model, for when the pointer rests on it. */
const aboutModel = (m) => [m.name, ...m.parts.map((part) => `\n${part.name}: ${techLine(part, m.maker !== ANY)}\n${techOf(part).how}`), ...(m.note ? [`\n${m.note}`] : [])].join("\n");

function renderPlanbar() {
  const makers = [...new Set(CATALOG.map((m) => m.maker))], all = S.layout.floors.flatMap((f) => f.planned.map((p) => ({ p, f })));
  const open = new Map([...$("sidebar").querySelectorAll("details")].map((d) => [d.dataset.maker, d.open]));
  fill($("sidebar"),
    h("h2", {}, "Try out sensors"),
    h("p", { className: "muted" }, "Pick one and click where it would go. These are only a plan: they stay apart from your real sensors."),
    all.length && h("h2", {}, "In your plan"),
    ...all.map(({ p, f }) => h("button", { className: "sensor-row", style: `--c:${p.color}`, onclick: () => {
      if (f.id !== floor().id) go(f.id);
      S.selected = { kind: "planned", id: p.id }; S.tool = "select"; S.placing = null; render();
    } }, h("span", { className: "swatch on" }), h("span", {}, p.name, S.layout.floors.length > 1 && h("small", {}, f.name)))),
    all.length && h("div", { className: "actions" }, h("button", { className: "danger", onclick: () => change(() => { for (const f of S.layout.floors) f.planned = []; S.selected = null; }) }, "Clear the plan")),
    S.layout.floors.some((f) => f.sensors.length) && h("label", { className: "check" }, h("input", { type: "checkbox", checked: S.showReal, onchange: (e) => { S.showReal = e.target.checked; renderMap(); } }), h("span", {}, "Show my real sensors too")),
    h("h2", {}, "Sensors to try"),
    ...makers.map((maker) => {
      const node = h("details", { open: open.get(maker) ?? false }, h("summary", {}, maker), ...CATALOG.filter((m) => m.maker === maker).map((m) =>
        h("button", { className: `sensor-row model${S.placing === m.id ? " on" : ""}`, "data-model": m.id, title: aboutModel(m), onclick: () => { S.tool = "place"; S.placing = m.id; S.selected = null; render(); } },
          h("span", {}, m.name, ...m.parts.map((part) => h("small", {}, `${part.name}: ${partText(part)}`, S.placing === m.id && h("small", { className: "how" }, techLine(part, m.maker !== ANY))))), h("span", { className: "tag" }, "Try"))));
      node.dataset.maker = maker;
      return node;
    }));
}

function renderSidebar() {
  if (S.mode === "circuits") return Circuits.render();
  if (S.mode === "plan") return renderPlanbar();
  const all = [...S.sensors.values()], main = all.filter((x) => x.product !== "presence"), other = all.filter((x) => x.product === "presence");
  const open = $("sidebar").querySelector("details")?.open;
  const known = new Set(S.sensors.keys());
  const lost = S.connected ? S.layout.floors.flatMap((f) => f.sensors.filter((p) => !known.has(p.id)).map((p) => ({ p, f }))) : [];
  fill($("sidebar"),
    h("h2", {}, "Sensors"),
    ...main.map(sensorRow),
    !main.length && h("p", { className: "muted" }, S.connected ? "No position or presence sensors were found in Home Assistant." : "Waiting for Home Assistant."),
    other.length && h("details", { open: open || other.some((x) => findPlaced(x.id)) }, h("summary", {}, `Other motion and occupancy sensors (${other.length})`), ...other.map(sensorRow)),
    lost.length && h("h2", {}, "No longer in Home Assistant"),
    ...lost.map(({ p, f }) => h("button", { className: "sensor-row", style: `--c:${p.color}`, onclick: () => { S.floor = f.id; S.selected = { kind: "sensors", id: p.id }; render(); } }, h("span", { className: "swatch" }), h("span", {}, p.name))),
    S.mode === "edit" && h("h2", {}, "This floor"),
    S.mode === "edit" && h("label", {}, h("span", {}, "Name"), h("input", { value: floor().name, maxLength: 40, onchange: (e) => change(() => { floor().name = e.target.value.trim() || "Floor"; }) })),
    S.mode === "edit" && S.layout.floors.length > 1 && check("Open the map on this floor", Boolean(floor().start), (v) => { for (const f of S.layout.floors) f.start = v && f === floor() ? true : undefined; }),
    S.mode === "edit" && h("div", { className: "pair" },
      heightField("Ceiling height", floor().ceiling || null, (cm) => { floor().ceiling = cm; }, show(244)),
      heightField("Under a floor above", floor().ceilingUnder || null, (cm) => { floor().ceilingUnder = cm; }, show(floor().ceiling || 244))),
    S.mode === "edit" && h("div", { className: "actions" },
      S.layout.floors.length > 1 && h("button", { className: "danger", onclick: () => change(() => {
        S.layout.floors = S.layout.floors.filter((f) => f.id !== floor().id); S.floor = S.layout.floors[0].id; S.selected = null;
      }) }, "Delete floor"),
    ),
    S.mode === "edit" && h("h2", {}, "Files"),
    S.mode === "edit" && h("div", { className: "actions" },
      h("button", { onclick: upload }, "Import floorplan"),
      h("button", { onclick: () => download("sh3d") }, "Export to Sweet Home 3D"),
      h("button", { onclick: () => download("json") }, "Back up map")),
    S.mode === "edit" && h("p", { className: "muted" }, "Import reads Sweet Home 3D files (.sh3d) and map backups (.json)."));
  renderSidebarLive();
}

function renderSidebarLive() {
  for (const row of $("sidebar").querySelectorAll("[data-sensor]")) {
    const info = S.sensors.get(row.dataset.sensor), live = S.live.get(row.dataset.sensor);
    if (!info) continue;
    row.querySelector(".live").textContent = stateText(info, live);
    row.querySelector(".swatch").classList.toggle("on", Boolean(live?.online && live.present));
  }
  const readout = $("inspector").querySelector("[data-readout]");
  if (readout) {
    const live = S.live.get(readout.dataset.readout), info = S.sensors.get(readout.dataset.readout);
    readout.replaceChildren(h("div", {}, info ? stateText(info, live) : "Not in Home Assistant"),
      ...(live?.online ? live.targets : []).map((t) => h("div", { className: "muted" },
        `${PEOPLE.has(t.type) ? "Person" : word(t.type)}: ${show(Math.hypot(t.f, t.r))} away, ${show(Math.abs(t.r))} to its ${t.r * (item()?.mirror ? -1 : 1) < 0 ? "left" : "right"}${t.still ? ", still" : ""}`)));
  }
}

function renderStatus() {
  $("status").textContent = !S.socket ? "Reconnecting…" : !S.connected ? "" : S.saving || S.unsaved ? "Saving…" : "Live";
  const banner = $("banner");
  const problem = S.problem || (S.socket && !S.connected && S.error ? { text: `${S.error}. Positions will come back by themselves.` } : S.notice ? { text: S.notice } : null);
  banner.hidden = !problem;
  if (problem && banner.dataset.text !== problem.text) {
    banner.replaceChildren(problem.text, problem.conflict ? h("button", { onclick: () => loadLayout().then(render) }, "Load the other version") : "");
  }
  banner.dataset.text = problem?.text || "";
}

function lengthField(label, value, apply, placeholder = "") {
  return h("label", {}, h("span", {}, label), h("input", {
    value: value === null ? "" : show(value), placeholder,
    onchange: (e) => {
      const cm = e.target.value.trim() ? parse(e.target.value, S.imperial) : null;
      if (cm === null ? placeholder && !e.target.value.trim() : cm > 0 && cm < 100000) change(() => apply(cm));
      else renderInspector();
    },
  }));
}

const nameField = (it, areas) => h("label", {}, h("span", {}, "Name"), h("input", {
  value: it.name, maxLength: 60, list: "area-names", onchange: (e) => change(() => { it.name = e.target.value.trim() || it.name; }),
}), areas && h("datalist", { id: "area-names" }, ...S.areas.filter((a) => !floor().ha || a.floor === floor().ha).map((a) => h("option", { value: a.name }))));

function check(label, value, apply) {
  return h("label", { className: "check" }, h("input", { type: "checkbox", checked: value, onchange: (e) => change(() => apply(e.target.checked)) }), h("span", {}, label));
}

function angleField(label, value, apply) {
  const live = (e) => { if (!angleField.busy) { remember(); angleField.busy = true; } apply(Number(e.target.value)); renderMap(); };
  return h("label", {}, h("span", {}, label), h("input", { type: "range", min: 0, max: 359, value: Math.round((value + 360) % 360), oninput: live, onchange: (e) => { live(e); angleField.busy = false; changed(); } }));
}

/** Heights are short, so a bare number is read as inches or centimetres. */
function heightField(label, value, apply, placeholder = "", most = 2000, small = 20) {
  return h("label", {}, h("span", {}, label), h("input", { value: value ? show(value) : "", placeholder, onchange: (e) => {
    const typed = e.target.value.trim(), bare = /^\d+([.,]\d+)?$/.test(typed) ? Number(typed.replace(",", ".")) : 0;
    const cm = bare >= small ? bare * (S.imperial ? 2.54 : 1) : typed ? parse(typed, S.imperial) : null;
    if (typed ? cm > 0 && cm <= most + 0.5 : placeholder) change(() => apply(cm));
    else { renderInspector(); if (cm > most) notice(small < 20 ? `The most is ${show(most)}.` : `That is above the ceiling, which is ${show(most)} high there.`); }
  } }));
}

const tiltText = (deg) => (deg ? `${Math.abs(deg)}° ${deg > 0 ? "down" : "up"}` : "level");

function tiltField(it) {
  const label = h("span", {}, `Tilt: ${tiltText(it.tilt || 0)}`);
  const live = (e) => {
    if (!angleField.busy) { remember(); angleField.busy = true; }
    it.tilt = Number(e.target.value);
    label.textContent = `Tilt: ${tiltText(it.tilt)}`;
    renderMap();
  };
  return h("label", {}, label, h("input", { type: "range", min: -90, max: 90, value: it.tilt || 0, oninput: live, onchange: (e) => { live(e); angleField.busy = false; changed(); } }));
}

const degreesField = (label, value, usual, apply) => h("label", {}, h("span", {}, label), h("input", { type: "number", min: 10, max: 180, value: value || "", placeholder: Math.round(usual), onchange: (e) => change(() => { const v = Number(e.target.value); apply(v >= 10 && v <= 180 ? v : null); }) }));

function groundText(it, part) {
  const [placed, shape, walls, angle] = viewOf(it, part);
  if (shape.ceiling) return "";
  const { ahead } = G.footprint(placed, shape, walls, angle);
  return ahead ? `Straight ahead it sees the floor from ${show(ahead[0])} to ${show(ahead[1])} away.` : "Straight ahead it does not reach the floor.";
}

const GUESSED = { fov: "width", vfov: "height", range: "range" };

/** One of the sensors inside a device: whether it is drawn, and how it sees. */
function partFields(it, part) {
  const info = infoOf(it), shown = shownParts(it, info).some((p) => p.id === part.id), shape = shapeOf(it, part), own = ownSettings(it, part, info);
  const set = (key) => (value) => setOwn(it, part, info, key, value);
  const guessed = (part.guess || []).filter((k) => !own[k]).map((k) => GUESSED[k]);
  return h("div", { className: "inner", "data-inner": part.id },
    check(part.name, shown, (v) => { const ids = shownParts(it, info).map((p) => p.id).filter((id) => id !== part.id); it.show = v ? [...ids, part.id] : ids; }),
    techOf(part) && h("p", { className: "muted tech", title: techOf(part).how }, techLine(part, modelOf(it, info)?.maker !== ANY)),
    techOf(part) && S.mode === "plan" && h("p", { className: "muted tech" }, techOf(part).how),
    shown && editing() && h("div", { className: "trio" },
      lengthField("Range", own.range || null, set("range"), show(shape.range)),
      degreesField(shape.ceiling ? "Side to side°" : "Width°", own.fov, shape.fov, set("fov")),
      degreesField(shape.ceiling ? "Front to back°" : "Height°", own.vfov, shape.vfov, set("vfov"))),
    shown && h("p", { className: "muted", "data-ground": part.id }, groundText(it, part)),
    shown && editing() && guessed.length > 0 && h("p", { className: "muted" }, `No published figure for its ${guessed.join(", ").replace(/, ([^,]*)$/, " or $1")}, so that is a guess.`));
}

/** Everything about where a sensor hangs and what it sees, for real and planned ones alike. */
function sensorFields(it) {
  const info = infoOf(it), shape = shapeOf(it), model = modelOf(it, info), parts = partsOf(it, info);
  const mixed = parts.some((p) => p.kind === "pir") && parts.length > 1;
  return [
    ...(editing() ? [
      h("label", {}, h("span", {}, "Mounted on"), h("select", { onchange: (e) => change(() => { it.mount = e.target.value; }) },
        ...[["wall", "Wall or corner"], ["ceiling", "Ceiling"]].map(([v, t]) => h("option", { value: v, selected: shape.mount === v }, t)))),
      angleField("Direction", it.heading, (v) => { it.heading = G.norm(v); }),
      shape.ceiling ? h("p", { className: "muted" }, `The ceiling is ${show(shape.top)} high here. Change that in Edit, under This floor or in the room.`) : tiltField(it),
      !shape.ceiling && heightField("Height above floor", it.height || null, (cm) => { it.height = cm; }, show(shape.height), shape.top),
    ] : []),
    h("h3", {}, parts.length > 1 ? "Sensors inside" : "Its view"),
    ...parts.map((part) => partFields(it, part)),
    h("p", { className: "muted" }, `The dashed line is where a view meets the floor.${mixed ? " Infrared is dotted." : ""}`),
    ...(editing() ? [
      check("Walls block its view", !it.through, (v) => { it.through = !v; }),
      !it.through && !model?.solid && parts.some((p) => p.kind !== "pir") && check(mixed ? "Radar sees through closed doors" : "Sees through closed doors", Boolean(it.doors), (v) => { it.doors = v; }),
    ] : []),
  ];
}

function removeButton() {
  return h("button", { className: "danger", onclick: removeSelected }, isSensor(S.selected.kind) ? "Take off the map" : "Delete");
}

function removeSelected() {
  const { kind, id } = S.selected;
  if (item()?.fixed) return;
  change(() => {
    floor()[kind] = floor()[kind].filter((x) => x.id !== id);
    if (kind === "rooms" || kind === "walls") floor().doors = floor().doors.filter((d) => d.room !== id);
    S.selected = null;
  });
}

const labelCheck = (it) => check("Show its name", !it.hideLabel, (v) => { it.hideLabel = v ? undefined : true; });

function renderInspector() {
  const it = item(), panel = $("inspector"), kind = S.selected?.kind;
  panel.hidden = !it;
  if (!it) return panel.replaceChildren();
  const edit = S.mode === "edit";
  const close = h("button", { onclick: () => { S.selected = null; render(); } }, "Close");
  if (kind === "planned") {
    const model = modelOf(it);
    return fill(panel, h("h2", {}, model?.name || it.name), nameField(it), ...sensorFields(it),
      model?.note && h("p", { className: "muted" }, model.note),
      model?.source && h("p", { className: "muted" }, h("a", { href: model.source, target: "_blank", rel: "noreferrer" }, "Where these figures come from")),
      h("div", { className: "actions" }, close, removeButton()));
  }
  if (kind === "sensors") {
    const info = S.sensors.get(it.id), live = S.live.get(it.id);
    fill(panel,
      h("h2", {}, info?.name || it.name),
      h("div", { className: "note", "data-readout": it.id }),
      ...(info?.hints || []).map((t) => h("p", { className: "muted" }, t)),
      info?.can_track_live && live?.live_tracking === false && h("button", { className: "primary", onclick: (e) => trackLive(it.id, e.target) }, "Turn on live tracking"),
      ...sensorFields(it),
      ...(edit && info?.tracks ? [
        check("Swap left and right", Boolean(it.mirror), (v) => { it.mirror = v; }),
        h("p", { className: "muted" }, "To check left and right, walk to one side of the sensor. If the dot goes the other way, tick this."),
        check("Show the zones stored on the sensor", !it.hideZones, (v) => { it.hideZones = !v; }),
      ] : []),
      h("div", { className: "actions" }, close, edit && removeButton()));
    renderSidebarLive();
    return;
  }
  const fields = [];
  if (kind === "rooms" || kind === "zones") {
    fields.push(nameField(it, kind === "rooms"));
    const b = G.bounds(it.points), square = it.points.length === 4 && it.points.every((p) => [b.x, b.x + b.w].some((x) => Math.abs(p[0] - x) < 0.5) && [b.y, b.y + b.h].some((y) => Math.abs(p[1] - y) < 0.5));
    if (square) {
      const stretch = (axis, from, size) => (cm) => { it.points = it.points.map((p) => p.map((v, i) => (i === axis ? from + ((v - from) * cm) / size : v))); };
      fields.push(h("div", { className: "pair" }, lengthField("Across", b.w, stretch(0, b.x, b.w)), lengthField("Down", b.h, stretch(1, b.y, b.h))));
    }
    if (kind === "rooms") fields.push(heightField("Ceiling height", it.ceiling || null, (cm) => { it.ceiling = cm; }, show(G.ceilingAt(G.labelPoint(it.points), floor(), S.layout.floors))));
    if (kind === "rooms") {
      fields.push(heightField("Floor is lower by", it.drop || null, (cm) => { it.drop = cm || undefined; }, "Level", 300, 0.1));
      fields.push(h("p", { className: "muted" }, "For a sunken room. Openings into it then show as a step."));
      fields.push(check("Show its name and size", !it.hideLabel, (v) => { it.hideLabel = v ? undefined : true; }));
      if (!it.hideLabel) fields.push(h("p", { className: "muted" }, "Drag the name on the map to move it."), it.label && h("button", { onclick: () => change(() => { it.label = undefined; }) }, "Put the name back"));
    }
    fields.push(h("p", { className: "muted" }, "Drag the bar on a wall to move it; rooms that share the wall follow (hold Shift to move only this one). Drag a corner to move it. Double-click a bar to add a corner there, or a corner to remove it."));
  } else if (kind === "walls") {
    fields.push(heightField("Height", it.height || null, (cm) => { it.height = cm || undefined; }, it.rail ? show(91) : "Up to the ceiling", 2000),
      it.height && heightField("Height at the other end", it.end || null, (cm) => { it.end = cm || undefined; }, "The same", 2000),
      it.basis && it.basis !== "measured" && check(`${BASES[it.basis] || "Not measured"}. Tick once you have checked it`, false, (v) => { if (v) it.basis = undefined; }),
      check("Railing you can see through", Boolean(it.rail), (v) => { it.rail = v ? true : undefined; }),
      h("p", { className: "muted" }, "Sensors look over a half wall if they hang higher, and through a railing. Drag an end to move it."));
  } else if (kind === "doors") {
    fields.push(h("label", {}, h("span", {}, "Kind"), h("select", { onchange: (e) => change(() => { it.kind = e.target.value; }) },
      ...[["door", "Door"], ["opening", "Opening"], ["window", "Window"]].map(([v, t]) => h("option", { value: v, selected: (it.kind || "door") === v }, t)))));
    fields.push(lengthField("Width", it.width, (cm) => { it.width = cm; }));
    if (it.kind === "opening") fields.push(heightField("Wall above it starts at", it.head || null, (cm) => { it.head = cm || undefined; }, "Open to the ceiling"));
  } else if (kind === "electrics") {
    fields.push(h("label", {}, h("span", {}, "Kind"), h("select", { onchange: (e) => change(() => { if (it.name === ELECTRICS[it.kind]) it.name = ELECTRICS[e.target.value]; it.kind = e.target.value; }) },
      ...Object.entries(ELECTRICS).map(([v, t]) => h("option", { value: v, selected: it.kind === v }, t)))), nameField(it),
      heightField("Height to its middle", it.height || null, (cm) => { it.height = cm || undefined; }, show(HEIGHTS[it.kind])),
      h("label", {}, h("span", {}, "How its place is known"), h("select", { onchange: (e) => change(() => { it.basis = e.target.value; it.guess = undefined; }) },
        ...Object.entries(BASES).map(([v, t]) => h("option", { value: v, selected: basisOf(it) === v }, t)))),
      h("label", {}, h("span", {}, "Note"), h("input", { value: it.note || "", maxLength: 200, onchange: (e) => change(() => { it.note = e.target.value.trim() || undefined; }) })));
  } else if (it.fixed) {
    fields.push(nameField(it), check("Built in", true, (v) => { it.fixed = v; }), labelCheck(it), h("p", { className: "muted" }, "Part of the house, so it can't be moved or deleted by accident. Untick to change it."));
  } else {
    fields.push(check("Built in", false, (v) => { it.fixed = v; }), nameField(it), labelCheck(it),
      h("label", {}, h("span", {}, "Shape"), h("select", { onchange: (e) => change(() => { it.shape = e.target.value || undefined; }) },
        ...[["", "Rectangle"], ...Object.entries(G.SHAPES), ...(it.points ? [["custom", "As drawn"]] : [])].map(([v, t]) => h("option", { value: v, selected: (it.shape || "") === v }, t)))),
      it.shape === "corner" && lengthField("Counter depth", it.arm || 66, (cm) => { it.arm = cm; }),
      h("div", { className: "pair" }, lengthField("Width", it.w, (cm) => { it.w = cm; }), lengthField("Depth", it.d, (cm) => { it.d = cm; })),
      angleField("Turn", it.turn || 0, (v) => { it.turn = v; }));
  }
  const title = { electrics: "On the wall", rooms: "Room", zones: "Zone", walls: it.rail ? "Railing" : it.height ? "Half wall" : "Wall", doors: { window: "Window", opening: "Opening" }[it.kind] || "Door", furniture: it.fixed ? "Built in" : "Furniture" }[kind];
  fill(panel, h("h2", {}, title), ...fields, h("div", { className: "actions" }, close, !it.fixed && removeButton()));
}

async function trackLive(id, button) {
  button.disabled = true;
  const response = await fetch("api/live_tracking", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, on: true }) }).catch(() => null);
  if (response?.ok) return button.remove();
  button.disabled = false;
  button.after(h("p", { className: "note" }, (await response?.json().catch(() => null))?.error || "That did not work. Try again."));
}

function download(kind) {
  const file = kind === "sh3d" ? writeSh3d(S.layout.floors.filter((f) => built(f).length), "Presence Map") : new Blob([JSON.stringify(S.layout, null, 1)], { type: "application/json" });
  const link = h("a", { href: URL.createObjectURL(file), download: `presence-map.${kind}` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function upload() {
  const input = h("input", { type: "file", accept: ".sh3d,.json,application/json", onchange: async () => {
    const file = input.files[0];
    try {
      if (/\.json$/i.test(file.name)) loadBackup(await file.text());
      else importPlan(await readSh3d(file, uid));
      fit();
    } catch (error) {
      notice(`${file.name} was not imported. ${error.message}`);
    }
  } });
  input.click();
}

function loadBackup(content) {
  let data;
  try { data = JSON.parse(content); } catch { data = null; }
  if (!Array.isArray(data?.floors) || !data.floors.length || !data.floors.every((f) => LISTS.every((k) => k === "walls" || k === "planned" || k === "electrics" || Array.isArray(f[k])))) throw new Error("It is not a map backup.");
  change(() => { S.layout.floors = data.floors; normalise(); S.floor = data.floors[0].id; S.selected = null; });
}

/** Floors with the same name get the new plan and keep their sensors and zones; others are added. */
function importPlan(floors) {
  if (!floors.length) throw new Error("There are no walls or rooms in it.");
  change(() => {
    for (const plan of floors) {
      let target = S.layout.floors.find((f) => f.name.trim().toLowerCase() === plan.name.trim().toLowerCase());
      if (!target) S.layout.floors.push((target = emptyFloor(plan.name)));
      const { name, ...parts } = plan;
      for (const list of ["rooms", "furniture"]) {
        // The names stay as you arranged them; pieces that share a name are told apart by their order
        const before = Map.groupBy(target[list], (x) => x.name);
        for (const x of parts[list]) { const old = before.get(x.name)?.shift(); if (old?.hideLabel) x.hideLabel = true; if (old?.label) x.label = old.label; }
      }
      Object.assign(target, parts);
      if (plan === floors[0]) S.floor = target.id;
    }
    S.selected = null;
  });
  const rooms = floors.reduce((n, f) => n + f.rooms.length, 0);
  notice(`Imported ${rooms} rooms on ${floors.length === 1 ? "1 floor" : `${floors.length} floors`}. Undo brings back what was there.`);
}

function notice(content) {
  S.notice = content;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => { S.notice = null; renderStatus(); }, 12000);
  renderStatus();
}

/** Maps saved by older versions have no loose walls or planned sensors. */
function normalise() {
  for (const f of S.layout.floors) { f.walls ??= []; f.planned ??= []; f.electrics ??= []; for (const x of f.electrics) x.ref = refOf(x); }
}

const Circuits = circuits({
  h, fill, notice, render, show, floor, go, layout: () => S.layout,
  move(p) { setMode("edit"); if (p.floorId !== floor().id) go(p.floorId); S.selected = { kind: "electrics", id: p.item.id }; render(); },
  remove(p) { change(() => { const f = S.layout.floors.find((x) => x.id === p.floorId); f.electrics = f.electrics.filter((x) => x.id !== p.item.id); }); },
});

// --- pointer and keyboard --------------------------------------------------

const toWorld = (e) => {
  const r = svg.getBoundingClientRect();
  return [S.view.x + (e.clientX - r.left) / S.view.scale, S.view.y + (e.clientY - r.top) / S.view.scale];
};

/** Line up with nearby corners first, then with the grid. Hold Alt for neither. */
function snap(p, free, skip = null, from = null) {
  if (free) return p;
  const reach = px(10), corners = built().flatMap((r) => (r.id === skip ? [] : r.points));
  const near = corners.find((c) => G.dist(c, p) < reach);
  if (near) return [...near];
  const gap = S.imperial ? 7.62 : 10;
  const line = (axis) => {
    if (from && Math.abs(p[axis] - from[axis]) < reach) return from[axis];
    const c = corners.find((q) => Math.abs(q[axis] - p[axis]) < reach * 0.7);
    return c ? c[axis] : Math.round(p[axis] / gap) * gap;
  };
  return [line(0), line(1)];
}

const pointers = new Map();
let drag = null, pinch = null;

svg.addEventListener("pointerdown", (e) => {
  svg.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, [e.clientX, e.clientY]);
  if (pointers.size === 2) {
    drag = null;
    if (S.draft?.box) S.draft = null;
    const [a, b] = [...pointers.values()];
    pinch = { size: G.dist(a, b), scale: S.view.scale };
    return;
  }
  if (pointers.size > 2) return;
  const at = toWorld(e), hit = e.target.closest?.("[data-handle],[data-kind]")?.dataset || {};
  const start = { at, client: [e.clientX, e.clientY], view: { ...S.view }, moved: false };
  if (S.mode === "circuits") {
    drag = { ...start, type: "pan", circuit: hit.kind === "electrics" && hit.id };
  } else if (e.button === 1 || S.mode === "live") {
    drag = { ...start, type: "pan", pick: hit.kind === "sensors" ? { kind: "sensors", id: hit.id } : null };
  } else if (S.mode === "plan" && S.tool === "select" && !hit.handle && hit.kind !== "planned") {
    drag = { ...start, type: "pan", pick: null }; // the house itself stays put while planning
  } else if (e.button !== 0) {
    drag = null;
  } else if (S.tool === "room" || S.tool === "zone" || S.tool === "furniture") {
    drag = { ...start, type: "draw", from: snap(at, e.altKey, null, S.draft?.points?.at(-1)) };
  } else if (S.tool === "door" || S.tool === "electric" || S.tool === "place") {
    drag = { ...start, type: S.tool };
  } else if (hit.handle) {
    drag = { ...start, type: hit.handle, index: Number(hit.index), original: JSON.parse(JSON.stringify(item())) };
  } else if (hit.kind === "label") {
    S.selected = { kind: "rooms", id: hit.id };
    drag = { ...start, type: "label", original: labels.get(hit.id) };
    render();
  } else if (hit.kind) {
    S.selected = { kind: hit.kind, id: hit.id };
    drag = item()?.fixed ? { ...start, type: "pan", pick: S.selected } : { ...start, type: "move", original: JSON.parse(JSON.stringify(item())) };
    render();
  } else {
    drag = { ...start, type: "pan", pick: null };
  }
  svg.focus({ preventScroll: true });
});

svg.addEventListener("pointermove", (e) => {
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, [e.clientX, e.clientY]);
  if (pinch && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    return zoom((pinch.scale * G.dist(a, b)) / pinch.size / S.view.scale, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  }
  const at = toWorld(e);
  if (!drag) {
    if (S.draft?.points?.length) { S.draft.hover = snap(at, e.altKey, null, S.draft.points.at(-1)); drawHandles(); }
    return;
  }
  if (!drag.moved && G.dist(drag.client, [e.clientX, e.clientY]) < 5) return;
  const first = !drag.moved;
  drag.moved = true;
  const it = item();
  if (drag.type === "pan") {
    S.view.x = drag.view.x - (e.clientX - drag.client[0]) / S.view.scale;
    S.view.y = drag.view.y - (e.clientY - drag.client[1]) / S.view.scale;
    place(); drawGrid();
    return;
  }
  if (drag.type === "draw") {
    if (S.draft?.points?.length) { S.draft.hover = snap(at, e.altKey, null, S.draft.points.at(-1)); }
    else S.draft = { box: [drag.from, snap(at, e.altKey)] };
    return drawHandles();
  }
  if (!it || ["door", "electric", "place"].includes(drag.type)) return;
  if (first) remember();
  const kind = S.selected.kind, o = drag.original, dx = at[0] - drag.at[0], dy = at[1] - drag.at[1];
  if (drag.type === "label") {
    it.label = [o[0] + dx, o[1] + dy];
  } else if (drag.type === "move") {
    if (kind === "electrics") {
      const hold = G.snapSensor([o.x + dx, o.y + dy], built(), px(40), false);
      if (hold) Object.assign(it, { x: hold.x, y: hold.y, heading: hold.heading });
    } else if (isSensor(kind)) {
      const hold = !e.altKey && G.snapSensor([o.x + dx, o.y + dy], built(), px(18));
      if (hold && it.mount !== "ceiling") Object.assign(it, { x: hold.x, y: hold.y, heading: hold.heading });
      else Object.assign(it, { x: o.x + dx, y: o.y + dy });
    } else if (kind === "furniture") {
      const p = snap([o.x + dx - o.w / 2, o.y + dy - o.d / 2], e.altKey);
      Object.assign(it, { x: p[0] + o.w / 2, y: p[1] + o.d / 2 });
    } else if (kind === "doors") {
      const wall = G.nearestWall(at, built());
      if (wall) Object.assign(it, { room: wall.room.id, seg: wall.seg, t: wall.t });
    } else {
      // Snap one corner and carry the rest along, so the shape stays the same
      const lead = o.points.reduce((m, p) => (G.dist(p, drag.at) < G.dist(m, drag.at) ? p : m));
      const p = snap([lead[0] + dx, lead[1] + dy], e.altKey, it.id);
      it.points = o.points.map((q) => [q[0] + p[0] - lead[0], q[1] + p[1] - lead[1]]);
    }
  } else if (drag.type === "corner") {
    const n = o.points.length;
    it.points = o.points.map((p) => [...p]);
    const p = snap(at, e.altKey, it.id, o.points[(drag.index + 1) % n]);
    const b = G.bounds(o.points);
    if (n === 4 && !e.shiftKey && o.points.every((q) => (q[0] === b.x || q[0] === b.x + b.w) && (q[1] === b.y || q[1] === b.y + b.h))) {
      // A rectangle stays one; hold Shift to pull a single corner loose
      const old = o.points[drag.index];
      it.points = o.points.map((q) => [q[0] === old[0] ? p[0] : q[0], q[1] === old[1] ? p[1] : q[1]]);
    } else it.points[drag.index] = p;
  } else if (drag.type === "side") {
    // Move the whole wall square to itself, with every room and sensor on it. Shift moves only this room's side.
    if (first) {
      const alone = kind === "zones" || e.shiftKey, edge = G.edges(o.points)[drag.index];
      const mates = G.wallMates(alone ? [o] : built(), edge);
      drag.mates = { normal: mates.normal, start: edge[0], corners: mates.corners.map((c) => ({ ...c, from: [...(alone ? it : built().find((x) => x.id === c.id)).points[c.index]] })),
        sensors: alone ? [] : [...floor().sensors, ...floor().planned, ...floor().electrics].filter((p) => mates.within([p.x, p.y])).map((p) => ({ p, from: [p.x, p.y] })) };
    }
    const { normal: [nx, ny], start, corners, sensors } = drag.mates;
    const goal = snap([start[0] + dx, start[1] + dy], e.altKey), by = (goal[0] - start[0]) * nx + (goal[1] - start[1]) * ny;
    for (const c of corners) (c.id === it.id ? it : built().find((x) => x.id === c.id)).points[c.index] = [c.from[0] + nx * by, c.from[1] + ny * by];
    for (const { p, from } of sensors) Object.assign(p, { x: from[0] + nx * by, y: from[1] + ny * by });
  } else if (drag.type === "turn") {
    const deg = (Math.atan2(at[1] - it.y, at[0] - it.x) * 180) / Math.PI;
    it.heading = G.norm(e.altKey ? deg : Math.round(deg / 5) * 5);
  } else if (drag.type === "size") {
    const turn = G.rad(-(o.turn || 0)), rx = at[0] - o.x, ry = at[1] - o.y;
    const w = Math.max(10, o.w / 2 + rx * Math.cos(turn) - ry * Math.sin(turn)), d = Math.max(10, o.d / 2 + rx * Math.sin(turn) + ry * Math.cos(turn));
    const c = Math.cos(-turn), n = Math.sin(-turn), sx = (w - o.w) / 2, sy = (d - o.d) / 2;
    Object.assign(it, { w, d, x: o.x + sx * c - sy * n, y: o.y + sx * n + sy * c });
  }
  renderMap();
});

/** Adding or removing a corner renumbers the walls, so put each door back on the wall it was on. */
function keepDoors(room, before) {
  for (const door of floor().doors.filter((d) => d.room === room.id)) {
    const ends = G.doorEnds(door, [before]);
    const middle = ends && [(ends[0][0] + ends[1][0]) / 2, (ends[0][1] + ends[1][1]) / 2];
    const wall = middle && G.nearestWall(middle, [room]);
    if (wall) Object.assign(door, { seg: wall.seg, t: wall.t });
  }
}

function pointerEnd(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  const d = drag;
  drag = null;
  if (!d || e.type === "pointercancel") { if (d?.moved && !["pan", "draw"].includes(d.type)) changed(); return; }
  const at = toWorld(e);
  if (d.type === "pan") {
    if (d.moved) return renderMap();
    if (S.mode === "circuits") { const x = floor().electrics.find((i) => i.id === d.circuit); if (x) Circuits.pick(refOf(x)); return; }
    S.selected = d.pick;
    render();
  } else if (d.type === "draw") {
    if (d.moved && S.draft?.box) return finishBox();
    if (S.tool === "furniture") return;
    const p = d.from, points = S.draft?.points || [];
    if (points.length >= 3 && G.dist(points[0], p) < px(12)) return finishShape(points);
    if (points.length && G.dist(points.at(-1), p) < 1) return;
    S.draft = { points: [...points, p] };
    renderTools(); drawHandles();
  } else if (d.type === "door") {
    const wall = G.nearestWall(at, built());
    if (wall && wall.away < px(20)) add("doors", { room: wall.room.id, seg: wall.seg, t: wall.t, width: Math.min(80, G.dist(...wall.edge)) }, true);
  } else if (d.type === "electric") {
    const hold = G.snapSensor(at, built(), Math.max(px(24), 40), false);
    if (hold) add("electrics", { ref: uid(), kind: "outlet", name: ELECTRICS.outlet, x: hold.x, y: hold.y, heading: hold.heading }, true);
  } else if (d.type === "place") {
    placeSensor(at, e.altKey);
  } else if (d.moved) changed();
}
svg.addEventListener("pointerup", pointerEnd);
svg.addEventListener("pointercancel", pointerEnd);

svg.addEventListener("dblclick", (e) => {
  const hit = e.target.dataset;
  const it = item();
  const index = Number(hit?.index), adding = hit?.handle === "side";
  if (!adding && (hit?.handle !== "corner" || it.points.length <= 3)) return;
  change(() => {
    const before = JSON.parse(JSON.stringify(it));
    if (adding) {
      const [a, b] = G.edges(it.points)[index];
      it.points.splice(index + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
    } else it.points.splice(index, 1);
    if (S.selected.kind === "rooms") keepDoors(it, before);
  });
});

function finishBox() {
  const [a, b] = S.draft.box, x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(a[0] - b[0]), d = Math.abs(a[1] - b[1]);
  S.draft = null;
  if (w < 20 || d < 20) return render();
  if (S.tool === "furniture") return add("furniture", { name: "Furniture", x: x + w / 2, y: y + d / 2, w, d, turn: 0 });
  finishShape(box([x, y], [x + w, y + d]));
}

function finishShape(points) {
  S.draft = null;
  if (points.length < 3 || G.area(points) < 400) return render();
  const kind = S.tool === "zone" ? "zones" : "rooms";
  const count = floor()[kind].length + 1;
  add(kind, { name: `${kind === "zones" ? "Zone" : "Room"} ${count}`, points });
}

function add(kind, data, keepTool = false) {
  const id = uid();
  change(() => {
    floor()[kind].push({ id, ...data });
    S.selected = { kind, id };
    if (!keepTool) S.tool = "select";
  });
  if (!keepTool) { const field = $("inspector").querySelector("input"); field?.focus(); field?.select(); }
}

function placeSensor(at, free) {
  const plan = S.mode === "plan" && CATALOG.find((m) => m.id === S.placing), info = plan ? null : S.sensors.get(S.placing);
  if (!plan && (!info || findPlaced(info.id))) return pickTool("select");
  const used = S.layout.floors.flatMap((f) => [...f.sensors, ...f.planned].map((p) => p.color));
  const color = COLORS.find((c) => !used.includes(c)) || COLORS[used.length % COLORS.length];
  const ceiling = info && S.live.get(info.id)?.mount === "ceiling";
  const hold = !free && !ceiling && G.snapSensor(at, built(), Math.max(px(24), 40));
  change(() => {
    const spot = { x: hold ? hold.x : at[0], y: hold ? hold.y : at[1], heading: hold ? hold.heading : 90, color, ...(ceiling ? { mount: "ceiling" } : {}) };
    const same = plan ? S.layout.floors.flatMap((f) => f.planned).filter((p) => p.model === plan.id).length : 0;
    const added = plan ? { id: uid(), model: plan.id, ...(plan.height ? { height: plan.height } : {}), name: `${plan.name}${same ? ` ${same + 1}` : ""}`, ...spot } : { id: info.id, name: info.name, product: info.product, profile: info.profile, ...spot };
    floor()[plan ? "planned" : "sensors"].push(added);
    S.selected = { kind: plan ? "planned" : "sensors", id: added.id }; S.tool = "select"; S.placing = null;
  });
}

function zoom(factor, clientX, clientY) {
  const r = svg.getBoundingClientRect(), x = clientX - r.left, y = clientY - r.top;
  const scale = Math.max(0.05, Math.min(6, S.view.scale * factor));
  S.view = { x: S.view.x + x / S.view.scale - x / scale, y: S.view.y + y / S.view.scale - y / scale, scale };
  renderMap();
}

svg.addEventListener("wheel", (e) => { e.preventDefault(); zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY); }, { passive: false });

function fit() {
  fit.done = true;
  const f = floor(), r = svg.getBoundingClientRect();
  const b = G.bounds([...built(f), ...f.zones].flatMap((x) => x.points).concat([...realSensors(f), ...plannedSensors(f)].map((p) => [p.x, p.y]))) || { x: 0, y: 0, w: 1000, h: 700 };
  const scale = Math.max(0.05, Math.min(2.5, (r.width - 80) / Math.max(200, b.w), (r.height - 130) / Math.max(200, b.h)));
  S.view = { scale, x: b.x + b.w / 2 - r.width / 2 / scale, y: b.y + b.h / 2 - (r.height / 2 + 15) / scale };
  renderMap();
}

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea") || !S.layout) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === "z" && editing()) { e.preventDefault(); return e.shiftKey ? step("redo", "undo") : step("undo", "redo"); }
  if ((e.ctrlKey || e.metaKey) && key === "y" && editing()) { e.preventDefault(); return step("redo", "undo"); }
  if (e.key === "Escape") {
    if (S.draft) { S.draft = null; return render(); }
    S.selected = null;
    return pickTool("select");
  }
  if (!editing()) return;
  if (e.key === "Enter" && S.draft?.points?.length >= 3) return finishShape(S.draft.points);
  if (e.key === "Backspace" && S.draft?.points) {
    e.preventDefault();
    S.draft.points.pop();
    if (!S.draft.points.length) S.draft = null;
    return render();
  }
  const it = item();
  if (!it) return;
  if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); return removeSelected(); }
  const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (move && S.selected.kind !== "doors") {
    e.preventDefault();
    const by = (e.shiftKey ? 10 : 1) * (S.imperial ? 2.54 : 1);
    change(() => {
      if (it.points) it.points = it.points.map((p) => [p[0] + move[0] * by, p[1] + move[1] * by]);
      else { it.x += move[0] * by; it.y += move[1] * by; }
    });
  }
});

$("mode-live").onclick = () => setMode("live");
$("mode-edit").onclick = () => setMode("edit");
$("mode-plan").onclick = () => setMode("plan");
$("mode-circuits").onclick = () => setMode("circuits");
$("view-buttons").onclick = (e) => {
  const r = svg.getBoundingClientRect(), what = e.target.dataset.view;
  if (what === "fit") fit();
  else if (what in SHOWN) { SHOWN[what] = !SHOWN[what]; try { localStorage.setItem(`presence-map-${what}`, SHOWN[what] ? "" : "off"); } catch { /* private window */ } showLayers(); }
  else if (what) zoom(what === "in" ? 1.3 : 1 / 1.3, r.left + r.width / 2, r.top + r.height / 2);
};
/** What to leave out is a choice of this screen, not of the map. */
const SHOWN = { names: true, electrics: true };
function showLayers() {
  for (const [what, on] of Object.entries(SHOWN)) {
    svg.classList.toggle(`no-${what}`, !on);
    $("view-buttons").querySelector(`[data-view=${what}]`).setAttribute("aria-pressed", on);
  }
}
try { for (const what in SHOWN) SHOWN[what] = localStorage.getItem(`presence-map-${what}`) !== "off"; } catch { /* private window */ }
showLayers();
new ResizeObserver(() => S.layout && renderMap()).observe(svg);
addEventListener("beforeunload", (e) => { if (S.unsaved || S.saving) e.preventDefault(); });

loadLayout().then(() => { render(); if (S.sensors.size || floor().rooms.length) fit(); else { S.view = { x: -50, y: -100, scale: 0.8 }; renderMap(); } connect(); })
  .catch((error) => { S.problem = { text: `${error.message}. Reload the page to try again.` }; renderStatus(); });
