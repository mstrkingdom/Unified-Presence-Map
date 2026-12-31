// Reads and writes Sweet Home 3D files (.sh3d): a zip with the plan in Home.xml.
// That format also uses cm with y running down, so numbers go straight across.

import { dist, doorEnds, isLow, norm, nearestWall, sides, outline, SHAPES, triangles } from "./geometry.js";

/** Things on the walls that are neither furniture nor sensor. */
export const ELECTRICS = { outlet: "Outlet", switch: "Light switch" };

/** How sure the place of an outlet or switch is. */
export const BASES = { measured: "Measured", photo: "Seen in a photo of this house", similar: "Only seen in a similar house", inferred: "Inferred, not seen" };
export const basisOf = (x) => (Object.hasOwn(BASES, x.basis) ? x.basis : x.guess ? "photo" : "measured");

/** The name an outlet or switch keeps through export and import, when its id does not. Older plans have it at the start of the note. */
export const refOf = (x) => x.ref || x.note?.match(/^[A-Z]{1,3}\d{1,4}\b/)?.[0] || x.id;

function electricExtras(el) {
  const text = Object.fromEntries([...el.children].filter((c) => c.nodeName === "property").map((c) => [c.getAttribute("name"), c.getAttribute("value")]));
  const basis = Object.hasOwn(BASES, text.presenceMapBasis) ? text.presenceMapBasis : text.presenceMapGuess ? "photo" : null;
  const ref = text.presenceMapRef || refOf({ note: text.presenceMapNote });
  return { ...(ref ? { ref: ref.slice(0, 40) } : {}), ...(basis ? { basis } : {}), ...(text.presenceMapNote ? { note: text.presenceMapNote.slice(0, 200) } : {}) };
}

const MAX_XML = 60e6;
const HEIGHT = 244, SLAB = 30, THICK = 11;

// --- zip -------------------------------------------------------------------

/** One file out of a zip, without reading the rest: these files can hold many MB of furniture models. */
async function unzip(blob, wanted) {
  const tail = new DataView(await blob.slice(Math.max(0, blob.size - 66000)).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("This is not a Sweet Home 3D file.");
  const start = tail.getUint32(end + 16, true), size = tail.getUint32(end + 12, true);
  const list = new DataView(await blob.slice(start, start + size).arrayBuffer());
  for (let at = 0; at + 46 <= list.byteLength && list.getUint32(at, true) === 0x02014b50;) {
    const nameSize = list.getUint16(at + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(list.buffer, at + 46, nameSize));
    if (name === wanted) {
      const method = list.getUint16(at + 10, true), packed = list.getUint32(at + 20, true), offset = list.getUint32(at + 42, true);
      if (list.getUint32(at + 24, true) > MAX_XML) throw new Error("The plan in this file is too large to import.");
      const head = new DataView(await blob.slice(offset, offset + 30).arrayBuffer());
      const data = offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
      const body = blob.slice(data, data + packed);
      if (method === 0) return body.text();
      if (method === 8) return new Response(body.stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
      throw new Error("This file uses a compression that is not supported.");
    }
    at += 46 + nameSize + list.getUint16(at + 30, true) + list.getUint16(at + 32, true);
  }
  return null;
}

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A plain zip without compression. */
function zip(files) {
  const parts = [], list = [];
  let offset = 0;
  for (const [name, text] of files) {
    const title = new TextEncoder().encode(name), body = new TextEncoder().encode(text);
    const head = new DataView(new ArrayBuffer(30)), entry = new DataView(new ArrayBuffer(46));
    // Shared fields: version, UTF-8 names, stored, 1980-01-01, checksum, sizes, name length
    const common = (view, at) => {
      view.setUint16(at, 20, true); view.setUint16(at + 2, 0x800, true); view.setUint16(at + 4, 0, true);
      view.setUint32(at + 6, 0x00210000, true); view.setUint32(at + 10, crc32(body), true);
      view.setUint32(at + 14, body.length, true); view.setUint32(at + 18, body.length, true); view.setUint16(at + 22, title.length, true);
    };
    head.setUint32(0, 0x04034b50, true); common(head, 4);
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); common(entry, 6); entry.setUint32(42, offset, true);
    parts.push(head, title, body);
    list.push(entry, title);
    offset += 30 + title.length + body.length;
  }
  const size = list.reduce((sum, p) => sum + p.byteLength, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...list, end], { type: "application/octet-stream" });
}

// --- reading ---------------------------------------------------------------

/** Floors out of a .sh3d file: [{ name, elevation, rooms, walls, doors, furniture }]. */
export async function readSh3d(blob, uid) {
  const xml = await unzip(blob, "Home.xml");
  if (xml === null) throw new Error("This file was saved by an old Sweet Home 3D. Open it in version 5.3 or newer, save it, and import it again.");
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  if (doc.documentElement?.nodeName !== "home") throw new Error("The plan inside this file could not be read.");
  return floorsOf(doc.documentElement, uid);
}

export function floorsOf(home, uid) {
  const num = (el, key, other = 0) => { const v = Number.parseFloat(el.getAttribute(key)); return Number.isFinite(v) ? v : other; };
  const all = (tag) => [...home.getElementsByTagName(tag)];
  /** A height this app wrote next to what the format has a place for. */
  const own = (el, key) => { const p = [...el.children].find((c) => c.nodeName === "property" && c.getAttribute("name") === key); return (p && num(p, "value")) || undefined; };
  const levels = all("level").map((el) => ({ key: el.getAttribute("id"), name: el.getAttribute("name") || "Floor", elevation: num(el, "elevation"), index: num(el, "elevationIndex"),
    ceiling: num(el, "height") || undefined, ceilingUnder: own(el, "presenceMapCeilingUnder"), gaps: gapsOf(el) }));
  levels.sort((a, b) => a.elevation - b.elevation || a.index - b.index);
  const first = levels[0]?.key ?? null;
  if (!levels.length) levels.push({ gaps: [], key: null, name: home.getAttribute("name")?.replace(/^.*[\\/]|\.sh3d$/gi, "") || "Floor", elevation: 0 });
  // Things without a level, or with one that does not exist, belong to the first
  const on = (tag, level) => all(tag).filter((el) => {
    const key = el.getAttribute("level") ?? el.parentNode?.getAttribute?.("level");
    return (levels.some((l) => l.key === key) ? key : first) === level.key;
  });

  return levels.map((level) => {
    const lines = on("wall", level).map((el) => ({
      points: [[num(el, "xStart"), num(el, "yStart")], [num(el, "xEnd"), num(el, "yEnd")]], thick: num(el, "thickness", THICK), height: num(el, "height") || undefined, end: num(el, "heightAtEnd") || undefined, similar: basisIn(el), under: Boolean(own(el, "presenceMapUnder")),
    })).filter((w) => dist(...w.points) > 1);
    // Clearly lower than the room: a half wall. It stays a wall of its own, whatever room it borders
    const full = Math.max(level.ceiling || 0, ...lines.map((w) => w.height || 0)) || HEIGHT;
    const half = lines.filter((w) => w.height && Math.max(w.height, w.end || 0) < full * 0.85), whole = lines.filter((w) => !half.includes(w));
    const rooms = on("room", level).map((el, i) => ({
      id: uid(), name: (el.getAttribute("name") || `Room ${i + 1}`).trim().slice(0, 60),
      ...(own(el, "presenceMapCeiling") ? { ceiling: own(el, "presenceMapCeiling") } : {}),
      ...(own(el, "presenceMapDrop") ? { drop: own(el, "presenceMapDrop") } : {}),
      points: tidy(toCentreLines([...el.getElementsByTagName("point")].map((p) => [num(p, "x"), num(p, "y")]), whole)),
      // A stairwell: no floor in it, or no ceiling over it
      ...(el.getAttribute("floorVisible") === "false" ? { open: true } : el.getAttribute("ceilingVisible") === "false" ? { openAbove: true } : {}),
    })).filter((r) => r.points.length >= 3);
    const walls = whole.filter((w) => !covered(w.points, rooms, w.thick / 2 + 8)).map((w) => ({ id: uid(), points: w.points }));
    walls.push(...half.map((w) => ({ id: uid(), points: w.points, height: w.height, ...(w.end && w.end !== w.height ? { end: w.end } : {}), ...(w.similar ? { basis: w.similar } : {}), ...(w.under ? { under: true } : {}) })));
    walls.push(...on("pieceOfFurniture", level).filter((el) => own(el, "presenceMapRail")).map((el) => {
      const half = num(el, "width") / 2, turn = num(el, "angle"), c = Math.cos(turn) * half, n = Math.sin(turn) * half;
      const [height, end, base, baseEnd] = railOf(el);
      return { id: uid(), points: [[num(el, "x") - c, num(el, "y") - n], [num(el, "x") + c, num(el, "y") + n]], rail: true, height: height || num(el, "elevation") + num(el, "height", 91), ...(end ? { end } : {}), ...(base ? { base } : {}), ...(baseEnd ? { baseEnd } : {}) };
    }));
    const doors = on("doorOrWindow", level).flatMap((el) => {
      const wall = nearestWall([num(el, "x"), num(el, "y")], [...rooms, ...walls]);
      if (!wall || wall.away > 45) return [];
      const words = `${el.getAttribute("name")} ${el.getAttribute("catalogId")}`.toLowerCase();
      const kind = /window|fenêtre|fenster|ventana|finestra/.test(words) || num(el, "elevation") > 40 ? "window" : /opening|doorway|archway/.test(words) ? "opening" : "door";
      return [{ id: uid(), room: wall.room.id, seg: wall.seg, t: wall.t, width: Math.max(20, num(el, "width", 80)), kind, ...(kind === "opening" ? { head: num(el, "height") || undefined } : {}) }];
    });
    for (const [x, y, width] of level.gaps) {
      const wall = nearestWall([x, y], [...rooms, ...walls.filter((w) => !isLow(w))]);
      if (wall && wall.away < 45) doors.push({ id: uid(), room: wall.room.id, seg: wall.seg, t: wall.t, width, kind: "opening" });
    }
    const kindOf = (el) => [...el.children].find((c) => c.nodeName === "property" && c.getAttribute("name") === "presenceMapElectric")?.getAttribute("value");
    const electrics = on("pieceOfFurniture", level).filter((el) => Object.hasOwn(ELECTRICS, kindOf(el))).map((el) => ({
      id: uid(), kind: kindOf(el), name: (el.getAttribute("name") || ELECTRICS[kindOf(el)]).slice(0, 60), x: num(el, "x"), y: num(el, "y"),
      heading: norm((num(el, "angle") * 180) / Math.PI + 90), height: num(el, "elevation") + 6, ...electricExtras(el) }));
    const furniture = on("pieceOfFurniture", level).filter((el) => !kindOf(el) && !own(el, "presenceMapRail") && num(el, "elevation") < 150 && ((num(el, "width") >= 15 && num(el, "depth") >= 15) || shapeOf(el).shape) && el.getAttribute("visible") !== "false")
      .map((el) => ({ id: uid(), name: (el.getAttribute("name") ?? "Furniture").slice(0, 60), x: num(el, "x"), y: num(el, "y"), ...(num(el, "elevation") ? { z: num(el, "elevation") } : {}), w: num(el, "width"), d: num(el, "depth"), h: num(el, "height") || undefined, turn: ((num(el, "angle") * 180) / Math.PI + 360) % 360, ...(el.getAttribute("movable") === "false" ? { fixed: true } : {}), ...shapeOf(el) }));
    const heights = Object.fromEntries(["ceiling", "ceilingUnder"].filter((k) => level[k]).map((k) => [k, level[k]]));
    return { name: level.name, elevation: level.elevation, ...heights, rooms, walls, doors, furniture, ...(electrics.length ? { electrics } : {}) };
  }).filter((f) => f.rooms.length || f.walls.length || f.furniture.length);
}

/** Heights of a railing: top, top at the far end, bottom, bottom at the far end. 0 when not said. */
function railOf(el) {
  const text = [...el.children].find((c) => c.getAttribute("name") === "presenceMapRail").getAttribute("value");
  return [0, 1, 2, 3].map((i) => { const v = Number(text.split(" ")[i]); return v > 5 && v < 1000 ? v : 0; });
}
const basisIn = (el) => { const v = [...el.children].find((c) => c.nodeName === "property" && c.getAttribute("name") === "presenceMapBasis")?.getAttribute("value"); return Object.hasOwn(BASES, v) ? v : undefined; };

/** Where rooms run into each other without any wall. The format has nothing to say that with, so the walls are left out and we note it. */
function gapsOf(el) {
  try {
    const list = JSON.parse([...el.children].find((c) => c.getAttribute("name") === "presenceMapOpenings").getAttribute("value"));
    return list.filter((g) => Array.isArray(g) && g.length === 3 && g.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)).slice(0, 500);
  } catch { return []; }
}

/** The shape we wrote ourselves. Other programs keep it in the 3D model, which is not read. */
function shapeOf(el) {
  const own = Object.fromEntries([...el.getElementsByTagName("property")].map((p) => [p.getAttribute("name"), p.getAttribute("value")]));
  if (own.presenceMapShape === "custom") {
    // Only shares between 0 and 1 (a little over is fine), and not endless lists
    const good = (list, least) => Array.isArray(list) && list.length >= least && list.length <= 300 && list.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && Math.abs(v) < 3));
    try {
      const { points, lines, treads } = JSON.parse(own.presenceMapDrawing);
      const stairs = Array.isArray(treads) && treads.length <= 100 && treads.every((t) => Array.isArray(t) && t.length === 3 && Number.isFinite(t[0]) && Number.isFinite(t[1]) && good(t[2], 3));
      if (good(points, 3)) return { shape: "custom", points, ...(stairs ? { treads } : {}), ...(Array.isArray(lines) && lines.length <= 300 && lines.every((l) => good(l, 2)) ? { lines } : {}) };
    } catch { /* a damaged drawing falls back to a rectangle */ }
    return {};
  }
  if (!Object.hasOwn(SHAPES, own.presenceMapShape)) return {};
  const arm = Number.parseFloat(own.presenceMapArm);
  return { shape: own.presenceMapShape, ...(arm > 0 ? { arm } : {}) };
}

function line([a, b]) {
  const length = dist(a, b) || 1;
  return { a, ux: (b[0] - a[0]) / length, uy: (b[1] - a[1]) / length, length };
}

const along = (l, p) => (p[0] - l.a[0]) * l.ux + (p[1] - l.a[1]) * l.uy;
const off = (l, p) => (p[1] - l.a[1]) * l.ux - (p[0] - l.a[0]) * l.uy;

/** Rooms there are drawn up to the face of the walls. Move each side to the middle of its wall, so neighbours share it. */
function toCentreLines(points, walls) {
  if (points.length < 3) return points;
  const lines = sides({ points }).map((edge) => {
    const own = line(edge);
    let best = null;
    for (const wall of walls) {
      const w = line(wall.points);
      if (Math.abs(own.ux * w.uy - own.uy * w.ux) > 0.03) continue;
      const away = Math.max(Math.abs(off(w, edge[0])), Math.abs(off(w, edge[1])));
      const span = edge.map((p) => along(w, p)).sort((m, n) => m - n);
      if (Math.min(span[1], w.length) - Math.max(span[0], 0) < Math.min(10, own.length / 2) || away > wall.thick / 2 + 6) continue;
      if (!best || away < best.away) best = { away, w };
    }
    return best ? { ...own, a: best.w.a } : own;
  });
  return points.map((p, i) => {
    const m = lines[(i + lines.length - 1) % lines.length], n = lines[i], cross = m.ux * n.uy - m.uy * n.ux;
    if (Math.abs(cross) < 0.05) { const s = along(n, p); return [n.a[0] + n.ux * s, n.a[1] + n.uy * s]; }
    const t = ((n.a[0] - m.a[0]) * n.uy - (n.a[1] - m.a[1]) * n.ux) / cross;
    return [m.a[0] + m.ux * t, m.a[1] + m.uy * t];
  });
}

const tidy = (points) => points.map((p) => p.map((v) => Math.round(v * 10) / 10)).filter((p, i, list) => dist(p, list[(i + 1) % list.length]) > 0.5);

/** Is this wall already the side of a room? */
function covered(points, rooms, reach) {
  const w = line(points);
  const spans = rooms.flatMap(sides).filter((e) => {
    const l = line(e);
    return Math.abs(l.ux * w.uy - l.uy * w.ux) < 0.03 && Math.abs(off(w, e[0])) < reach && Math.abs(off(w, e[1])) < reach;
  }).map((e) => e.map((p) => along(w, p)).sort((m, n) => m - n)).sort((m, n) => m[0] - n[0]);
  let bare = 0, at = 0;
  for (const [from, to] of [...spans, [w.length, w.length]]) {
    bare += Math.max(0, Math.min(from, w.length) - at);
    at = Math.max(at, to);
  }
  return bare < reach * 2;
}

// --- writing ---------------------------------------------------------------

/** All walls of a floor once: shared and end-to-end sides become one line. */
export function joinWalls(items) {
  const lines = [];
  for (const edge of items.flatMap(sides)) {
    if (dist(...edge) < 1) continue;
    let group = null;
    for (const l of lines) {
      const e = line(edge);
      if (Math.abs(e.ux * l.uy - e.uy * l.ux) < 0.01 && Math.abs(off(l, edge[0])) < 1.5 && Math.abs(off(l, edge[1])) < 1.5) { group = l; break; }
    }
    if (!group) lines.push((group = { ...line(edge), spans: [] }));
    group.spans.push(edge.map((p) => along(group, p)).sort((m, n) => m - n));
  }
  return lines.flatMap((l) => {
    const merged = [];
    for (const span of l.spans.sort((m, n) => m[0] - n[0])) {
      const last = merged.at(-1);
      if (last && span[0] <= last[1] + 1.5) last[1] = Math.max(last[1], span[1]);
      else merged.push([...span]);
    }
    return merged.map((span) => span.map((s) => [l.a[0] + l.ux * s, l.a[1] + l.uy * s]));
  });
}

/** Simple shapes of our own, so 3D viewers have something to show. Unit size; the file scales them. */
function model(boxes) {
  const lines = [];
  boxes.forEach(([x0, y0, z0, x1, y1, z1], i) => {
    for (const z of [z0, z1]) for (const y of [y0, y1]) for (const x of [x0, x1]) lines.push(`v ${x} ${y} ${z}`);
    for (const f of [[1, 3, 4, 2], [5, 6, 8, 7], [1, 2, 6, 5], [3, 7, 8, 4], [1, 5, 7, 3], [2, 4, 8, 6]]) lines.push(`f ${f.map((n) => n + i * 8).join(" ")}`);
  });
  return `${lines.join("\n")}\n`;
}

/** An outline pulled up to a block, or for stairs one block per tread: [bottom, top, outline], all as shares of the whole. */
function solid(piece) {
  const { w, d } = piece, lines = [];
  let from = 0;
  const block = (low, high, points) => {
    const n = points.length, at = (i) => from + i + 1;
    for (const y of [low, high]) for (const p of points) lines.push(`v ${p[0].toFixed(4)} ${y} ${p[1].toFixed(4)}`);
    for (const [a, b, c] of triangles(points)) lines.push(`f ${at(a)} ${at(b)} ${at(c)}`, `f ${at(n + a)} ${at(n + c)} ${at(n + b)}`);
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; lines.push(`f ${at(i)} ${at(j)} ${at(n + j)} ${at(n + i)}`); }
    from += 2 * n;
  };
  if (piece.treads) for (const [low, high, points] of piece.treads) block(low, high, points);
  else block(0, 1, outline(piece).map((p) => [p[0] / w + 0.5, p[1] / d + 0.5]));
  return `${lines.join("\n")}\n`;
}

/** Posts with a rail on top, so it can be seen through. top and foot give the heights at both ends, as shares of the whole. */
function railing(length, top, foot, tall) {
  const lines = [], posts = Math.max(2, Math.round(length / 12) + 1), thick = 2.5 / length, bar = Math.min(0.3, 6 / tall);
  const block = (x0, x1, z0, z1, low, high) => {
    const n = lines.filter((l) => l[0] === "v").length;
    for (const z of [z0, z1]) for (const [x, y] of [[x0, low(x0)], [x1, low(x1)], [x1, high(x1)], [x0, high(x0)]]) lines.push(`v ${x.toFixed(4)} ${y.toFixed(4)} ${z}`);
    for (const f of [[4, 3, 2, 1], [5, 6, 7, 8], [1, 2, 6, 5], [2, 3, 7, 6], [3, 4, 8, 7], [4, 1, 5, 8]]) lines.push(`f ${f.map((i) => i + n).join(" ")}`);
  };
  const up = (x) => top[0] + (top[1] - top[0]) * x, down = (x) => foot[0] + (foot[1] - foot[0]) * x, under = (x) => up(x) - bar;
  block(0, 1, 0, 1, under, up);
  for (let i = 0; i < posts; i++) { const x = (i / (posts - 1)) * (1 - thick); block(x, x + thick, 0.3, 0.7, down, under); }
  return `${lines.join("\n")}\n`;
}

/** The parts of a line of wall that are left when the open stretches are taken out. */
function cut([a, b], gaps) {
  const l = line([a, b]);
  let rest = [[0, l.length]];
  for (const gap of gaps) {
    if (gap.some((p) => Math.abs(off(l, p)) > 3)) continue;
    const [m, n] = gap.map((p) => along(l, p)).sort((i, j) => i - j);
    rest = rest.flatMap(([i, j]) => [[i, Math.min(j, m)], [Math.max(i, n), j]].filter(([f, t]) => t - f > 1));
  }
  return rest.map((part) => part.map((s) => [l.a[0] + l.ux * s, l.a[1] + l.uy * s]));
}

const FRAME = [[0, 0, 0, 0.05, 1, 1], [0.95, 0, 0, 1, 1, 1], [0, 0.97, 0, 1, 1, 1]];
const MODELS = {
  door: model([...FRAME, [0.05, 0, 0.35, 0.95, 0.97, 0.65]]),
  // Only a strip on the floor and one under the wall above: no frame, so nothing stands in it
  opening: model([[0, 0, 0, 1, 0.002, 1], [0, 0.998, 0, 1, 1, 1]]),
  window: model([...FRAME, [0, 0, 0, 1, 0.05, 1], [0.48, 0.05, 0.4, 0.52, 0.97, 0.6]]),
  box: model([[0, 0, 0, 1, 1, 1]]),
};

export function writeSh3d(floors, name = "Home") {
  const safe = (v) => String(v).replace(/[&<>"\u0000-\u001f]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] || " ");
  const tag = (kind, attributes, children = "") => {
    const text = Object.entries(attributes).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${safe(typeof v === "number" ? Math.round(v * 10000) / 10000 : v)}"`).join("");
    return children ? `<${kind}${text}>${children}</${kind}>\n` : `<${kind}${text}/>\n`;
  };
  const property = (key, value) => tag("property", { name: key, value });
  const levels = [], things = [], walls = [], rooms = [], models = { ...MODELS };
  let ids = 0, elevation = 0;
  floors.forEach((f, i) => {
    const level = `level${i}`, tall = f.ceiling || HEIGHT;
    const items = [...f.rooms, ...(f.walls || []).filter((w) => !isLow(w))], low = (f.walls || []).filter(isLow);
    // An opening without a top is no opening in a wall: there is no wall
    const gaps = f.doors.filter((d) => d.kind === "opening" && !d.head).map((d) => doorEnds(d, items)).filter(Boolean);
    levels.push(tag("level", { id: level, name: f.name, elevation: f.elevation ?? elevation, floorThickness: SLAB, height: tall, elevationIndex: i }, (f.ceilingUnder ? property("presenceMapCeilingUnder", f.ceilingUnder) : "") + (gaps.length ? property("presenceMapOpenings", JSON.stringify(gaps.map(([p, q]) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, dist(p, q)].map((v) => Math.round(v * 100) / 100)))) : "")));
    elevation = (f.elevation ?? elevation) + tall + SLAB;
    for (const d of f.doors) {
      const item = items.find((x) => x.id === d.room), edge = item && sides(item)[d.seg];
      if (!edge) continue;
      if (d.kind === "opening" && !d.head) continue;
      const kind = d.kind || "door", window = kind === "window", l = line(edge);
      const at = Math.max(d.width / 2, Math.min(l.length - d.width / 2, d.t * l.length));
      things.push(tag("doorOrWindow", {
        id: `door${ids++}`, name: { door: "Door", opening: "Opening", window: "Window" }[kind], level, x: l.a[0] + l.ux * at, y: l.a[1] + l.uy * at,
        angle: (Math.atan2(l.uy, l.ux) + Math.PI * 2) % (Math.PI * 2), elevation: window ? 90 : 0, width: d.width, depth: THICK, height: window ? 110 : d.head || 205, model: kind,
        backFaceShown: "true", color: kind === "opening" ? "FFFFFF" : undefined,
      }));
    }
    for (const x of f.furniture) {
      const model = x.shape ? `shape${ids}` : "box";
      if (x.shape) models[model] = solid(x);
      things.push(tag("pieceOfFurniture", { id: `piece${ids++}`, name: x.name, level, nameVisible: "true", x: x.x, y: x.y, angle: ((x.turn || 0) * Math.PI) / 180, elevation: x.z || undefined, width: x.w, depth: x.d, height: x.h || 75, movable: x.fixed ? "false" : undefined, model, ...(x.shape ? { backFaceShown: "true" } : {}) }, x.shape ? property("presenceMapShape", x.shape) + (x.arm ? property("presenceMapArm", x.arm) : "") + (x.points ? property("presenceMapDrawing", JSON.stringify({ points: x.points, treads: x.treads, lines: x.lines })) : "") : ""));
    }
    for (const x of f.electrics || []) {
      things.push(tag("pieceOfFurniture", { id: `piece${ids++}`, name: x.name, level, nameVisible: "false", x: x.x, y: x.y, angle: ((norm(x.heading - 90) + 360) % 360) * (Math.PI / 180), elevation: Math.max(0, (x.height ?? (x.kind === "switch" ? 122 : 38)) - 6), width: 7, depth: 13, height: 12, movable: "false", model: "box" },
        property("presenceMapElectric", x.kind) + property("presenceMapRef", refOf(x)) + (BASES[basisOf(x)] && basisOf(x) !== "measured" ? property("presenceMapBasis", basisOf(x)) : "") + (x.note ? property("presenceMapNote", x.note) : "")));
    }
    const lines = joinWalls(items).flatMap((l) => cut(l, gaps)).map((points) => ({ id: `wall${ids++}`, points }));
    const ends = lines.flatMap((w) => [{ w, end: 0 }, { w, end: 1 }]);
    const mate = (w, end) => {
      const here = ends.filter((e) => dist(e.w.points[e.end], w.points[end]) < 1);
      return here.length === 2 ? here.find((e) => e.w !== w)?.w.id : undefined;
    };
    for (const w of lines) {
      walls.push(tag("wall", { id: w.id, level, wallAtStart: mate(w, 0), wallAtEnd: mate(w, 1), xStart: w.points[0][0], yStart: w.points[0][1], xEnd: w.points[1][0], yEnd: w.points[1][1], height: tall, thickness: THICK, pattern: "hatchUp" }));
    }
    for (const w of low) {
      const [a, b] = w.points, length = dist(a, b), height = w.height || 91;
      if (!w.rail) {
        walls.push(tag("wall", { id: `wall${ids++}`, level, xStart: a[0], yStart: a[1], xEnd: b[0], yEnd: b[1], height, heightAtEnd: w.end, thickness: THICK, pattern: "hatchUp" }, (w.under ? property("presenceMapUnder", 1) : "") + (w.basis && w.basis !== "measured" ? property("presenceMapBasis", w.basis) : "")));
        continue;
      }
      const name = `rail${ids}`, end = w.end || height, base = w.base || 0, baseEnd = w.baseEnd ?? base, low = Math.min(base, baseEnd), tall = Math.max(height, end) - low;
      models[name] = railing(length, [height, end].map((v) => (v - low) / tall), [base, baseEnd].map((v) => (v - low) / tall), tall);
      things.push(tag("pieceOfFurniture", { id: `piece${ids++}`, name: "Railing", level, nameVisible: "false", x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, angle: Math.atan2(b[1] - a[1], b[0] - a[0]), elevation: low || undefined, width: length, depth: 6, height: tall, movable: "false", model: name },
        property("presenceMapRail", [height, w.end || 0, base, w.baseEnd || 0].map((v) => Math.round(v * 100) / 100).join(" "))));
    }
    for (const r of f.rooms) {
      rooms.push(tag("room", { id: `room${ids++}`, level, name: r.name, floorVisible: r.open ? "false" : undefined, ceilingVisible: r.open || r.openAbove ? "false" : undefined, areaVisible: "true", nameYOffset: -10, areaYOffset: 15 }, (r.ceiling ? property("presenceMapCeiling", r.ceiling) : "") + (r.drop ? property("presenceMapDrop", r.drop) : "") + r.points.map((p) => tag("point", { x: p[0], y: p[1] })).join("")));
    }
  });
  const xml = `<?xml version='1.0'?>\n${tag("home", { version: "7000", name, camera: "topCamera", selectedLevel: "level0", wallHeight: HEIGHT }, `\n${levels.join("")}${things.join("")}${walls.join("")}${rooms.join("")}`)}`;
  return zip([["Home.xml", xml], ...Object.entries(models)]);
}
