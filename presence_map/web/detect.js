// Finds the breaker behind an outlet or light from the energy monitor's readings. Watts and seconds; no page in here.

const median = (list) => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };
const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

const CALM = 75; // how far back "normal" is measured
const LONG = 240; // on for longer than this is an appliance, not somebody testing

/** Puts loose sensor changes together into readings: one row with the watts of every line (a breaker or a main). */
export class Meter {
  constructor(lines) { this.lines = lines; this.values = {}; this.rows = []; this.pending = null; this.last = null; }

  /** Some sensors changed. A monitor reports all its circuits in one burst, so the row is only made in settle(). */
  push(values, t) {
    Object.assign(this.values, values);
    this.pending ??= t;
    this.last = t;
  }

  /** Call often. Returns the new row once the burst is over, else null. */
  settle(t) {
    if (this.pending === null || (t - this.last < 0.7 && t - this.pending < 1)) return null;
    const row = { t: this.pending, w: {} };
    for (const line of this.lines) {
      const parts = line.entities.map((e) => this.values[e]);
      row.w[line.id] = parts.length && parts.every((p) => typeof p === "number") ? parts.reduce((a, b) => a + b, 0) : null;
    }
    this.pending = null;
    this.rows.push(row);
    if (this.rows.length > 400) this.rows.shift();
    return row;
  }

  /** The usual seconds between readings, or null before there are enough. */
  get gap() {
    const last = this.rows.slice(-12);
    return last.length < 3 ? null : median(last.slice(1).map((r, i) => r.t - last[i].t));
  }

  /** Nothing has come in for much longer than usual. */
  stale(t) { return this.last === null || t - this.last > Math.max(60, 4 * (this.gap || 0)); }
}

/** Follows every line for a big load going on and off again. */
export class Spotter {
  constructor(expected = 1500) { this.expected = expected; this.lines = {}; }

  get least() { return Math.max(150, this.expected * 0.5); }

  read(row) {
    for (const [id, watts] of Object.entries(row.w)) {
      const line = (this.lines[id] ??= { calm: [], up: null });
      if (watts === null) { this.lines[id] = { calm: [], up: null }; continue; }
      if (line.up) {
        const { up } = line;
        if (watts - up.base < Math.max(up.watts * 0.35, 40)) { up.off = row.t; line.done = up; line.up = null; line.calm = [{ t: row.t, w: watts }]; }
        // The first reading can catch the load halfway, so go by the highest
        else if (row.t - up.on > LONG) { line.up = null; line.calm = [{ t: row.t, w: watts }]; }
        else up.watts = Math.max(up.watts, watts - up.base);
        continue;
      }
      const base = median(line.calm.map((c) => c.w));
      if (base !== null && watts - base >= this.least) line.up = { base, watts: watts - base, on: row.t, off: null };
      else line.calm = [...line.calm, { t: row.t, w: watts }].filter((c, i, all) => row.t - c.t < CALM || i >= all.length - 2);
    }
  }

  /** What went on since then, best match first. `off` says it also went off again, which is the real proof. */
  jumps(since, ids) {
    const fit = (j) => Math.abs(Math.log(j.watts / this.expected)) - (j.off ? 1 : 0);
    return ids.flatMap((id) => { const l = this.lines[id], j = l && (l.up || l.done); return j && j.on > since ? [{ id, ...j }] : []; }).sort((a, b) => fit(a) - fit(b));
  }

  /** Still on, or too little seen yet to know what is normal. */
  busy(ids) { return ids.filter((id) => this.lines[id]?.up); }
  ready(ids) { return ids.some((id) => this.lines[id]?.calm.length >= 2); }
}

/** Switching a light by hand: off, on, off, on, off. Small loads only show if they come and go in step with that. */
export const BLINK = [false, true, false, true, false];

export class Blinker {
  constructor() { this.phases = [[]]; this.from = -Infinity; }
  get done() { return this.phases.length === BLINK.length && this.phases.at(-1).length > 0; }
  /** Whether this step has its reading, so the switch can be flipped. */
  get seen() { return this.phases.at(-1).length > 0; }
  flip(t) { this.phases.push([]); this.from = t + 1.5; } // a reading from right around the flip could be either
  read(row) { if (row.t >= this.from) this.phases.at(-1).push(row.w); }

  /** The breakers that followed the switch, strongest first. `sure` when one clearly did and nothing else came close. */
  result(ids) {
    const found = ids.flatMap((id) => {
      const level = this.phases.map((p) => p.map((w) => w[id]).filter((w) => typeof w === "number")).map((p) => (p.length ? mean(p) : NaN));
      const steps = BLINK.flatMap((on, i) => (on ? [level[i] - (level[i - 1] + level[i + 1]) / 2] : []));
      const drift = Math.max(...[level[0], level[2], level[4]]) - Math.min(...[level[0], level[2], level[4]]);
      const least = Math.min(...steps), most = Math.max(...steps);
      return least >= 3 && least > most * 0.5 && least > drift ? [{ id, watts: mean(steps) }] : [];
    }).sort((a, b) => b.watts - a.watts);
    return { found, sure: found.length === 1 || (found.length > 1 && found[0].watts > 3 * found[1].watts) };
  }
}
