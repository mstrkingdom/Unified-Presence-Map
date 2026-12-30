// Plain geometry, no page access. Everything is in cm on a map where y runs down.
// A sensor's heading is in degrees, clockwise, 0 pointing right on the map.

export const rad = (deg) => (deg * Math.PI) / 180;
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const norm = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;
export const edges = (points) => points.map((p, i) => [p, points[(i + 1) % points.length]]);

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
    edges(room.points).forEach((edge, seg) => {
      const hit = nearest(point, edge);
      if (!best || hit.away < best.away) best = { ...hit, room, seg, edge };
    });
  }
  return best;
}

/** Direction pointing into the room, square to one of its walls. */
export function inward(room, seg) {
  const [a, b] = edges(room.points)[seg];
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
  const edge = room && edges(room.points)[door.seg];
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
  const gaps = doors.map((d) => doorEnds(d, rooms)).filter(Boolean);
  const result = [];
  for (const room of rooms) {
    for (const [a, b] of edges(room.points)) {
      const length = dist(a, b);
      if (length < 0.5) continue;
      const ux = (b[0] - a[0]) / length, uy = (b[1] - a[1]) / length;
      const cuts = [];
      for (const gap of gaps) {
        const rel = gap.map((p) => [(p[0] - a[0]) * ux + (p[1] - a[1]) * uy, Math.abs((p[1] - a[1]) * ux - (p[0] - a[0]) * uy)]);
        if (rel.every((q) => q[1] < 25)) cuts.push(rel.map((q) => q[0]).sort((m, n) => m - n));
      }
      let from = 0;
      for (const [start, end] of [...cuts.sort((m, n) => m[0] - n[0]), [length, length]]) {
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

export function bounds(points) {
  if (!points.length) return null;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}
