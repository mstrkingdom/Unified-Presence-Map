// Plain geometry, no page access. Everything is in cm on a map where y runs down.
// A sensor's heading is in degrees, clockwise, 0 pointing right on the map.

export const rad = (deg) => (deg * Math.PI) / 180;
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const norm = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
export const edges = (points) => points.map((p, i) => [p, points[(i + 1) % points.length]]);

/** The sides of a room, or the one line of a loose wall. */
export const sides = (item) => (item.points.length === 2 ? [item.points] : edges(item.points));

/** Sensor frame (f = straight out, r = to its right hand) to the map. */
export function toMap(place, f, r, angle = 0) {
  const h = rad(place.heading + angle);
  const side = place.mirror ? -r : r;
  return [place.x + f * Math.cos(h) - side * Math.sin(h), place.y + f * Math.sin(h) + side * Math.cos(h)];
}

export function inside(point, polygon) {
  let hit = false;
  for (const [a, b] of edges(polygon)) {
    if (a[1] > point[1] !== b[1] > point[1] &&
        point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

export function area(polygon) {
  return Math.abs(edges(polygon).reduce((sum, [a, b]) => sum + a[0] * b[1] - b[0] * a[1], 0)) / 2;
}

/** The roomiest spot inside the shape, for its name. */
export function labelPoint(polygon) {
  const b = bounds(polygon), sides = edges(polygon), steps = 16;
  let best = [b.x + b.w / 2, b.y + b.h / 2], room = -1;
  for (let i = 1; i < steps; i++) {
    for (let j = 1; j < steps; j++) {
      const p = [b.x + (b.w * i) / steps, b.y + (b.h * j) / steps];
      if (!inside(p, polygon)) continue;
      // Among equally roomy spots, take the one nearest the middle
      const free = Math.min(...sides.map((e) => nearest(p, e).away)) - dist(p, [b.x + b.w / 2, b.y + b.h / 2]) * 0.05;
      if (free > room) { room = free; best = p; }
    }
  }
  return best;
}

/** Closest spot on a segment: its place, how far along (0 to 1) and how far away. */
export function nearest(point, [a, b]) {
  const dx = b[0] - a[0], dy = b[1] - a[1], size = dx * dx + dy * dy;
  const t = size ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / size)) : 0;
  const at = [a[0] + t * dx, a[1] + t * dy];
  return { at, t, away: dist(point, at) };
}

export function nearestWall(point, rooms) {
  let best = null;
  for (const room of rooms) {
    sides(room).forEach((edge, seg) => {
      const hit = nearest(point, edge);
      if (!best || hit.away < best.away) best = { ...hit, room, seg, edge };
    });
  }
  return best;
}

/** Direction pointing into the room, square to one of its walls. */
export function inward(room, seg) {
  const [a, b] = sides(room)[seg];
  const along = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const left = along + Math.PI / 2;
  const probe = [middle[0] + Math.cos(left), middle[1] + Math.sin(left)];
  return norm(((inside(probe, room.points) ? left : left - Math.PI) * 180) / Math.PI);
}

/** Where a sensor goes when dropped near a wall or corner: flat on it, looking into the room. Outlets skip the corners. */
export function snapSensor(point, rooms, reach, corners = true) {
  // Prefer the wall of the room the pointer is in: neighbours share a wall but look the other way
  const home = rooms.filter((r) => inside(point, r.points));
  const wall = nearestWall(point, home.length ? home : rooms);
  if (!wall || wall.away > reach) return null;
  const { room, seg, edge } = wall;
  if (room.points.length === 2) {
    // A loose wall has no inside: look towards the side the pointer is on
    const square = inward(room, seg), side = Math.cos(rad(square)) * (point[0] - wall.at[0]) + Math.sin(rad(square)) * (point[1] - wall.at[1]);
    return { x: wall.at[0], y: wall.at[1], heading: side < 0 ? norm(square + 180) : square, corner: false };
  }
  if (corners) for (const [corner, other] of [[edge[0], (seg + room.points.length - 1) % room.points.length], [edge[1], (seg + 1) % room.points.length]]) {
    if (dist(wall.at, corner) <= reach) {
      const p = rad(inward(room, seg)), q = rad(inward(room, other));
      const x = Math.cos(p) + Math.cos(q), y = Math.sin(p) + Math.sin(q);
      if (Math.hypot(x, y) > 0.2) return { x: corner[0], y: corner[1], heading: norm((Math.atan2(y, x) * 180) / Math.PI), corner: true };
    }
  }
  return { x: wall.at[0], y: wall.at[1], heading: inward(room, seg), corner: false };
}

export function doorEnds(door, rooms) {
  const room = rooms.find((r) => r.id === door.room);
  const edge = room && sides(room)[door.seg];
  if (!edge) return null;
  const length = dist(...edge) || 1;
  const ux = (edge[1][0] - edge[0][0]) / length, uy = (edge[1][1] - edge[0][1]) / length;
  const half = Math.min(door.width, length) / 2;
  const at = Math.max(half, Math.min(length - half, door.t * length));
  const spot = (s) => [edge[0][0] + ux * s, edge[0][1] + uy * s];
  return [spot(at - half), spot(at + half)];
}

/** Half walls and railings stand on their own line: { points, height?, end? (height at the second point), rail? }. */
export const isLow = (item) => item.points.length === 2 && Boolean(item.height || item.rail);

/**
 * All walls with the door openings cut out. A door also opens the neighbour's half of a shared wall.
 * Half walls and railings stay whole, also where the wall they replace is open. A piece of half wall carries its `height`,
 * unless it stands `under` something, like the bottom of a stair, so nothing can be seen over it.
 */
export function walls(rooms, doors) {
  // Glass is drawn in the wall but does not open it
  const gaps = doors.filter((d) => d.kind !== "window").map((d) => doorEnds(d, rooms)).filter(Boolean);
  const result = [];
  for (const room of rooms) {
    if (isLow(room)) {
      if (!room.rail) result.push(Object.assign(room.points.map((p) => [...p]), room.under ? {} : { height: Math.max(room.height, room.end || 0) }));
      continue;
    }
    for (const [a, b] of sides(room)) {
      const length = dist(a, b);
      if (length < 0.5) continue;
      const ux = (b[0] - a[0]) / length, uy = (b[1] - a[1]) / length;
      const cuts = [];
      for (const gap of gaps) {
        const rel = gap.map((p) => [(p[0] - a[0]) * ux + (p[1] - a[1]) * uy, Math.abs((p[1] - a[1]) * ux - (p[0] - a[0]) * uy)]);
        if (rel.every((q) => q[1] < 25)) cuts.push(rel.map((q) => q[0]).sort((m, n) => m - n));
      }
      let from = 0;
      // Doors further along the same line belong to the next wall
      const here = cuts.filter((c) => c[0] < length && c[1] > 0).sort((m, n) => m[0] - n[0]);
      for (const [start, end] of [...here, [length, length]]) {
        if (start - from > 0.5) {
          const to = Math.min(start, length);
          result.push([[a[0] + ux * from, a[1] + uy * from], [a[0] + ux * to, a[1] + uy * to]]);
        }
        from = Math.max(from, end);
      }
    }
  }
  return result;
}

/** How far a ray gets before it meets a wall. */
function reachOf(x, y, cos, sin, limit, segments) {
  let best = limit;
  for (const [a, b] of segments) {
    const sx = b[0] - a[0], sy = b[1] - a[1], cross = cos * sy - sin * sx;
    if (Math.abs(cross) < 1e-9) continue;
    const t = ((a[0] - x) * sy - (a[1] - y) * sx) / cross;
    const u = ((a[0] - x) * sin - (a[1] - y) * cos) / cross;
    if (t > 0.5 && t < best && u >= -1e-6 && u <= 1 + 1e-6) best = t;
  }
  return best;
}

/**
 * A sensor's view as a cone with an oval cross-section, in the room's own height.
 * shape: { fov, vfov, range, height, top, tilt, ceiling, halfWidth?, cone? }
 * fov and vfov are the full angles across and up-down, tilt is degrees down from level, range is along the beam,
 * height and top (the ceiling) are above the floor. On a ceiling it looks straight down, vfov running along its heading.
 */
function beam(place, shape, segments, angle) {
  const heading = place.heading + angle, ceiling = Boolean(shape.ceiling);
  const middle = heading + (ceiling ? 0 : (place.mirror ? -1 : 1) * (shape.cone || 0));
  const { range, top = 244 } = shape, h = Math.max(0, Math.min(top, ceiling ? top : shape.height ?? 150));
  const tilt = rad(ceiling ? 90 : shape.tilt || 0), ct = Math.cos(tilt), st = Math.sin(tilt);
  const A = Math.tan(rad(Math.min(89, shape.fov / 2))), B = Math.tan(rad(Math.min(89, (shape.vfov ?? 70) / 2)));
  // Start just off the wall the sensor hangs on, so that wall does not block it
  const off = ceiling ? 0 : 4, x = place.x + off * Math.cos(rad(middle)), y = place.y + off * Math.sin(rad(middle));
  const holds = (f, r, z) => {
    const a = f * ct - z * st, v = f * st + z * ct;
    return a > -1e-9 && Math.hypot(r / A, v / B) <= a * (1 + 1e-9) + 1e-9;
  };
  /** How far along the floor a direction (degrees from the middle) goes before a wall or the sideways limit. */
  // A half wall above the sensor hides everything behind it; a lower one only puts part of the floor in its shadow
  const tall = segments.filter((w) => !w.height || w.height >= h), low = segments.filter((w) => w.height && w.height < h);
  const shadows = (a) => low.flatMap((w) => {
    const t = reachOf(x, y, Math.cos(rad(middle + a)), Math.sin(rad(middle + a)), Infinity, [w]);
    return t < Infinity ? [[t, (t * h) / (h - w.height)]] : [];
  });
  const free = (a) => {
    let limit = range;
    if (shape.halfWidth && !shape.cone && !ceiling) limit = Math.min(limit, shape.halfWidth / Math.max(1e-6, Math.abs(Math.sin(rad(a)))));
    return reachOf(x, y, Math.cos(rad(middle + a)), Math.sin(rad(middle + a)), limit, tall);
  };
  const at = (a, far) => [x + Math.cos(rad(middle + a)) * far, y + Math.sin(rad(middle + a)) * far];
  /** Lines along the surface of the cone, as [forward, right, up]. */
  const edge = (steps) => Array.from({ length: steps }, (_, i) => {
    const t = (i / steps) * 2 * Math.PI, r = A * Math.cos(t), v = B * Math.sin(t);
    return [ct + v * st, r, v * ct - st];
  });
  /** Directions worth a ray: an even fan, both sides of every wall end, and `more`. */
  const fan = (half, more = []) => {
    const list = [...more];
    for (let a = -half; a <= half; a += 2) list.push(a);
    for (const p of segments.flat()) {
      const a = norm((Math.atan2(p[1] - y, p[0] - x) * 180) / Math.PI - middle);
      list.push(a - 0.02, a, a + 0.02);
    }
    return [...new Set(list)].filter((a) => Math.abs(a) <= half).sort((m, n) => m - n);
  };
  return { h, top, range, ct, st, A, B, holds, free, shadows, at, edge, fan };
}

const turnOf = (f, r) => (Math.atan2(r, f) * 180) / Math.PI;

/** Everything a sensor can see at any height between floor and ceiling, from above, as a polygon. */
export function coverage(place, shape, segments, angle = 0) {
  const { h, top, range, holds, free, at, edge, fan } = beam(place, shape, segments, angle);
  const round = holds(0, 0, -1) || holds(0, 0, 1);
  const reach = (up) => {
    const e = rad(up), flat = range * Math.cos(e);
    if (Math.abs(up) < 1e-6) return flat;
    return Math.max(0, Math.min(flat, (up < 0 ? h : top - h) / Math.tan(Math.abs(e))));
  };
  const seen = (a, up) => { const c = Math.cos(rad(up)); return holds(c * Math.cos(rad(a)), c * Math.sin(rad(a)), Math.sin(rad(up))); };
  /** The most level line of sight in a direction gets furthest. */
  const level = (a) => {
    if (seen(a, 0)) return 0;
    for (let k = 1; k <= 90; k++) {
      for (const way of [-1, 1]) {
        if (!seen(a, way * k)) continue;
        let out = k - 1, good = k;
        for (let i = 0; i < 12; i++) { const mid = (out + good) / 2; if (seen(a, way * mid)) good = mid; else out = mid; }
        return way * good;
      }
    }
    return null;
  };
  let half = 180;
  const known = new Map();
  if (!round) {
    // The outermost lines of the cone, found exactly: a ray there would only just touch it
    const lines = edge(720).map(([f, r, z]) => [turnOf(f, r), (Math.atan2(z, Math.hypot(f, r)) * 180) / Math.PI]);
    const side = lines.reduce((m, l) => (l[0] > m[0] ? l : m));
    half = side[0];
    known.set(half, side[1]).set(-half, side[1]);
  }
  // The reach can drop steeply towards the sides, so look closer there
  const close = round ? [] : [0.05, 0.1, 0.2, 0.4, 0.7, 1, 1.4, 2, 3].flatMap((d) => [half - d, d - half]);
  const points = fan(half, [...known.keys(), ...close]).flatMap((a) => {
    const up = known.get(a) ?? level(a);
    return up === null ? [] : [at(a, Math.min(reach(up), free(a)))];
  });
  return round ? points : [[place.x, place.y], ...points];
}

/**
 * Where the cone meets the floor.
 * areas: the seen floor, as polygons. lines: the edge of the cone on the floor (a conic section), where range and walls leave it.
 * ahead: nearest and furthest floor straight ahead, or null.
 */
export function footprint(place, shape, segments, angle = 0) {
  const { h, range, ct, st, A, B, holds, free, shadows, at, edge, fan } = beam(place, shape, segments, angle);
  const none = { areas: [], lines: [], ahead: null };
  if (h >= range || h <= 0) return none;
  const far = Math.sqrt(range * range - h * h);
  /** The stretch of floor inside the cone in one direction, from solving the cone's equation there. */
  const stretch = (a) => {
    const c = Math.cos(rad(a)), s = Math.sin(rad(a));
    const p = (s * s) / (A * A) + (c * c * st * st) / (B * B) - c * c * ct * ct, q = -2 * c * h * st * ct * (1 / (B * B) + 1), k = h * h * ((ct * ct) / (B * B) - st * st);
    const root = Math.sqrt(q * q - 4 * p * k), roots = Math.abs(p) < 1e-12 ? [-k / q] : [(-q - root) / (2 * p), (-q + root) / (2 * p)];
    const cuts = [0, ...roots.filter((v) => v > 0 && v < far).sort((m, n) => m - n), far];
    const parts = cuts.slice(1).map((to, i) => [cuts[i], to]).filter(([m, n]) => n - m > 1e-6 && holds(((m + n) / 2) * c, ((m + n) / 2) * s, -h));
    return parts.length ? [parts[0][0], parts.at(-1)[1]] : null;
  };
  const rim = edge(240).filter((d) => d[2] < -1e-6).map(([f, r, z]) => ({ a: turnOf(f, r), far: (Math.hypot(f, r) * h) / -z }));
  const round = holds(0, 0, -1), areas = [];
  // Along one direction the seen floor can fall apart where half walls stand in between; join each piece with its neighbours
  let runs = [];
  const finish = () => {
    for (const run of runs) if (run.length > 1) areas.push([...run.map((p) => p[1]), ...(round && run.every((p) => p[2]) ? [] : run.map((p) => p[0]).reverse())]);
    runs = [];
  };
  for (const a of fan(180, rim.filter((p) => p.far < far).map((p) => p.a))) {
    const part = stretch(a), stop = part && free(a);
    let pieces = part && stop > part[0] ? [[part[0], Math.min(stop, part[1])]] : [];
    for (const [from, to] of shadows(a)) pieces = pieces.flatMap(([m, n]) => [[m, Math.min(n, from)], [Math.max(m, to), n]].filter(([i, j]) => j - i > 0.5));
    if (pieces.length !== runs.length) finish();
    pieces.forEach(([m, n], i) => (runs[i] ??= []).push([at(a, m), at(a, n), m === 0]));
  }
  finish();
  // All the way round once, then cut where range or a wall comes first
  const all = edge(1440).map(([f, r, z]) => {
    if (z > -1e-6) return null;
    const a = turnOf(f, r), away = (Math.hypot(f, r) * h) / -z;
    return away <= far && away <= free(a) + 0.5 && !shadows(a).some(([m, n]) => away > m && away < n) ? at(a, away) : null;
  });
  const gap = all.indexOf(null), order = gap < 0 ? [...all, all[0]] : [...all.slice(gap), ...all.slice(0, gap), null], lines = [];
  let line = [];
  for (const p of order) { if (p) line.push(p); else { if (line.length > 1) lines.push(line); line = []; } }
  if (line.length > 1) lines.push(line);
  const front = stretch(0), stop = free(0);
  return { areas, lines, ahead: front && stop > front[0] ? [front[0], Math.min(stop, front[1])] : null };
}

/** Height of the ceiling over a spot: the room's own, else lower where a floor lies on top, else the floor's. */
export function ceilingAt(point, floor, floors) {
  const room = floor.rooms.find((r) => inside(point, r.points));
  if (room?.ceiling) return room.ceiling;
  const order = floors.indexOf(floor);
  const above = (f, i) => (Number.isFinite(f.elevation) && Number.isFinite(floor.elevation) ? f.elevation > floor.elevation : i > order);
  if (floor.ceilingUnder && floors.some((f, i) => above(f, i) && f.rooms.some((r) => inside(point, r.points)))) return floor.ceilingUnder;
  return floor.ceiling || 244;
}

/**
 * Where the floor steps down between two rooms with nothing but an opening between them.
 * Returns { a, b, low } with low the direction of the lower side. A room's drop is how far its floor lies below the rest.
 */
export function steps(rooms, doors) {
  const standing = walls(rooms, doors.filter((d) => d.kind === "opening")), found = [];
  for (const room of rooms.filter((r) => r.drop > 0)) {
    for (const [a, b] of edges(room.points)) {
      const length = dist(a, b);
      if (length < 1) continue;
      const u = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
      const span = (line) => (line.every((p) => Math.abs((p[1] - a[1]) * u[0] - (p[0] - a[0]) * u[1]) < 3)
        ? line.map((p) => Math.max(0, Math.min(length, (p[0] - a[0]) * u[0] + (p[1] - a[1]) * u[1]))).sort((m, n) => m - n) : [0, 0]);
      const spot = (s) => [a[0] + u[0] * s, a[1] + u[1] * s], turn = inside([(a[0] + b[0]) / 2 - u[1] * 2, (a[1] + b[1]) / 2 + u[0] * 2], room.points) ? 1 : -1;
      for (const other of rooms.filter((r) => r !== room && (r.drop || 0) < room.drop)) {
        for (const edge of edges(other.points)) {
          const [from, to] = span(edge);
          if (to - from < 5) continue;
          let at = from;
          for (const [start, end] of [...standing.map(span).filter((w) => w[1] - w[0] > 0.5).sort((m, n) => m[0] - n[0]), [to, to]]) {
            if (Math.min(start, to) - at > 5) found.push({ a: spot(at), b: spot(Math.min(start, to)), low: [-u[1] * turn, u[0] * turn] });
            at = Math.max(at, end);
          }
        }
      }
    }
  }
  return found;
}

/** Do two boxes { x, y, w, h } around their middles touch? */
const touch = (a, b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;

/** A place for a w by h label: the room's roomiest spot, or the nearest one inside it that is
 *  clear of what is already there. Null when every place is taken, unless `must` is set. */
export function labelSpot(polygon, w, h, taken, must = true) {
  const home = labelPoint(polygon), size = Math.max(6, h / 2);
  let best = home, least = Infinity;
  for (let i = -10; i <= 10; i++) {
    for (let j = -10; j <= 10; j++) {
      const p = { x: home[0] + i * size, y: home[1] + j * size, w, h };
      const holds = [[-1, -1], [1, -1], [1, 1], [-1, 1]].every(([m, n]) => inside([p.x + (m * w) / 2, p.y + (n * h) / 2], polygon));
      if (!holds && (i || j)) continue;
      const cost = Math.hypot(i, j) * size + taken.filter((t) => touch(p, t)).reduce((sum, t) => sum + (t.soft ? h * 3 : 1e5), 0);
      if (cost < least) { least = cost; best = [p.x, p.y]; }
    }
  }
  return must || least < 1e5 ? best : null;
}

/** Rooms with someone in them: a dot inside, or a sensor without dots that says yes. */
export function occupiedShapes(shapes, dots, plainSensors) {
  const on = new Set();
  for (const shape of shapes) {
    if (dots.some((d) => inside(d, shape.points)) || plainSensors.some((p) => inside(p, shape.points))) on.add(shape.id);
  }
  return on;
}

/**
 * Every corner that has to move along when a wall moves, so rooms that share it stay joined and the wall stays straight.
 * Returns the stretch of wall as [from, to] too.
 */
export function wallMates(items, edge) {
  const length = dist(...edge), ux = (edge[1][0] - edge[0][0]) / length, uy = (edge[1][1] - edge[0][1]) / length;
  const on = (p) => Math.abs((p[1] - edge[0][1]) * ux - (p[0] - edge[0][0]) * uy) < 1;
  const at = (p) => (p[0] - edge[0][0]) * ux + (p[1] - edge[0][1]) * uy;
  const spans = items.flatMap(sides).filter((e) => e.every(on)).map((e) => e.map(at).sort((m, n) => m - n));
  let from = 0, to = length;
  for (let grew = true; grew;) {
    grew = false;
    for (const [m, n] of spans) {
      if (n > from + 1 && m < to - 1 && (m < from - 1 || n > to + 1)) { from = Math.min(from, m); to = Math.max(to, n); grew = true; }
    }
  }
  const within = (p) => on(p) && at(p) > from - 1 && at(p) < to + 1;
  // Only corners with a side along the wall: a room that merely touches its end would be pulled crooked
  const corners = items.flatMap((item) => {
    const moving = new Set();
    sides(item).forEach((side, i) => {
      if (!side.every(within)) return;
      moving.add(i).add((i + 1) % item.points.length);
    });
    return [...moving].map((index) => ({ id: item.id, index }));
  });
  return { within, normal: [-uy, ux], corners };
}

export function bounds(points) {
  if (!points.length) return null;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Shapes furniture can have, besides a rectangle. */
export const SHAPES = { round: "Round or oval", capsule: "Capsule", half: "Rounded front", quarter: "Quarter circle", corner: "Corner counter", clipped: "Clipped front corners" };

/**
 * Outline of a piece around its own middle, its back at the top. Curves become short straight sides.
 * A corner counter runs along the back and the left; `arm` is how deep it is.
 * A custom piece brings its own points, as shares of its width and depth.
 */
export function outline({ shape, w, d, arm = 66, points: drawn }) {
  const arc = (x, y, rx, ry, from, to) => {
    const steps = Math.max(4, Math.round(Math.abs(to - from) / 7.5));
    return Array.from({ length: steps + 1 }, (_, i) => { const a = rad(from + ((to - from) * i) / steps); return [x + rx * Math.cos(a), y + ry * Math.sin(a)]; });
  };
  let points = [[0, 0], [w, 0], [w, d], [0, d]];
  if (shape === "custom" && drawn?.length > 2) return drawn.map(([x, y]) => [(x - 0.5) * w, (y - 0.5) * d]);
  if (shape === "round") points = arc(w / 2, d / 2, w / 2, d / 2, 0, 352.5);
  else if (shape === "capsule") {
    const k = Math.min(w, d) / 2;
    points = w >= d ? [...arc(w - k, k, k, k, -90, 90), ...arc(k, k, k, k, 90, 270)] : [...arc(k, k, k, k, 180, 360), ...arc(k, d - k, k, k, 0, 180)];
  } else if (shape === "half") {
    const k = Math.min(d, w / 2);
    points = [[0, 0], [w, 0], ...arc(w / 2, d - k, w / 2, k, 0, 180)];
  } else if (shape === "quarter") points = [[0, 0], ...arc(0, 0, w, d, 0, 90)];
  else if (shape === "corner") {
    const a = Math.min(arm, w, d), cut = Math.min(w - a, d - a, 28);
    points = [[0, 0], [w, 0], [w, a], [a + cut, a], [a, a + cut], [a, d], [0, d]];
  } else if (shape === "clipped") {
    const cut = Math.min(w, d) / 8;
    points = [[0, 0], [w, 0], [w, d - cut], [w - cut, d], [cut, d], [0, d - cut]];
  }
  return points.filter((p, i) => dist(p, points[(i + 1) % points.length]) > 0.01).map(([x, y]) => [x - w / 2, y - d / 2]);
}

/** A built-in piece, stretched to the middle of the walls it stands against, so nothing shows in between. */
export function flush(piece, items, reach = 10) {
  if (piece.shape === "custom") return piece;
  const turn = rad(piece.turn || 0), across = [Math.cos(turn), Math.sin(turn)], down = [-across[1], across[0]];
  const grow = (out, half, along, width) => {
    let best = null;
    for (const [a, b] of items.flatMap(sides)) {
      const from = [a[0] - piece.x, a[1] - piece.y], to = [b[0] - piece.x, b[1] - piece.y], dot = (p, q) => p[0] * q[0] + p[1] * q[1];
      if (Math.abs(dot(from, out) - dot(to, out)) > 1) continue;
      const gap = dot(from, out) - half, [low, high] = [dot(from, along), dot(to, along)].sort((m, n) => m - n);
      if (gap < -3 || gap > reach || Math.min(high, width) - Math.max(low, -width) < width) continue;
      if (best === null || Math.abs(gap) < Math.abs(best)) best = gap;
    }
    return best || 0;
  };
  const { w, d } = piece, back = (v) => v.map((n) => -n);
  const right = grow(across, w / 2, down, d / 2), left = grow(back(across), w / 2, down, d / 2), front = grow(down, d / 2, across, w / 2), rear = grow(back(down), d / 2, across, w / 2);
  const dx = (right - left) / 2, dy = (front - rear) / 2;
  const arm = piece.shape === "corner" ? { arm: (piece.arm || 66) + (rear + left) / 2 } : {};
  return { ...piece, ...arm, w: w + right + left, d: d + front + rear, x: piece.x + across[0] * dx + down[0] * dy, y: piece.y + across[1] * dx + down[1] * dy };
}

/** Triangles that fill a simple outline, as indexes of its points. */
export function triangles(points) {
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const way = Math.sign(points.reduce((sum, p, i) => { const q = points[(i + 1) % points.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0)) || 1;
  const left = points.map((_, i) => i), result = [];
  while (left.length > 3) {
    const ear = left.findIndex((b, i) => {
      const a = left[(i + left.length - 1) % left.length], c = left[(i + 1) % left.length], [p, q, r] = [points[a], points[b], points[c]];
      if (cross(p, q, r) * way <= 0) return false;
      return !left.some((k) => k !== a && k !== b && k !== c && [cross(p, q, points[k]), cross(q, r, points[k]), cross(r, p, points[k])].every((v) => v * way >= 0));
    });
    const i = Math.max(0, ear);
    if (ear >= 0) result.push([left[(i + left.length - 1) % left.length], left[i], left[(i + 1) % left.length]]);
    left.splice(i, 1);
  }
  return [...result, left];
}
