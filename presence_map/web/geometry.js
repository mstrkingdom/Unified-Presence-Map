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

/** Where a sensor goes when dropped near a wall or corner: flat on it, looking into the room. */
export function snapSensor(point, rooms, reach) {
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
  for (const [corner, other] of [[edge[0], (seg + room.points.length - 1) % room.points.length], [edge[1], (seg + 1) % room.points.length]]) {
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

/** All walls with the door openings cut out. A door also opens the neighbour's half of a shared wall. */
export function walls(rooms, doors) {
  // Glass is drawn in the wall but does not open it
  const gaps = doors.filter((d) => d.kind !== "window").map((d) => doorEnds(d, rooms)).filter(Boolean);
  const result = [];
  for (const room of rooms) {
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
 * The floor area a sensor can see, as a polygon.
 * shape: { fov, range, halfWidth?, cone?, ceiling?: {depth, width} | true }
 * segments: walls that stop it, or [] to look straight through them.
 */
export function coverage(place, shape, segments, angle = 0) {
  const heading = place.heading + angle;
  const middle = heading + (shape.ceiling ? 0 : (place.mirror ? -1 : 1) * (shape.cone || 0));
  const full = Boolean(shape.ceiling) || shape.fov >= 360;
  const half = full ? 180 : shape.fov / 2;
  // Start just off the wall the sensor hangs on, so that wall does not block it
  const x = place.x + (full ? 0 : 4 * Math.cos(rad(middle))), y = place.y + (full ? 0 : 4 * Math.sin(rad(middle)));
  const angles = [];
  for (let a = -half; a <= half; a += 2) angles.push(a);
  if (!full) angles.push(half);
  for (const segment of segments) {
    for (const p of segment) {
      const a = norm((Math.atan2(p[1] - y, p[0] - x) * 180) / Math.PI - middle);
      if (Math.abs(a) <= half) angles.push(a - 0.02, a, a + 0.02);
    }
  }
  const points = [...new Set(angles)].filter((a) => Math.abs(a) <= half).sort((m, n) => m - n).map((a) => {
    const direction = rad(middle + a), own = rad(middle + a - heading);
    let limit = shape.range;
    if (shape.ceiling && shape.ceiling !== true) {
      limit = Math.min(shape.ceiling.depth / 2 / Math.max(1e-6, Math.abs(Math.cos(own))),
                       shape.ceiling.width / 2 / Math.max(1e-6, Math.abs(Math.sin(own))));
    } else if (shape.halfWidth && !shape.cone) {
      limit = Math.min(limit, shape.halfWidth / Math.max(1e-6, Math.abs(Math.sin(own))));
    }
    const cos = Math.cos(direction), sin = Math.sin(direction);
    const reach = reachOf(x, y, cos, sin, limit, segments);
    return [x + cos * reach, y + sin * reach];
  });
  return full ? points : [[place.x, place.y], ...points];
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
