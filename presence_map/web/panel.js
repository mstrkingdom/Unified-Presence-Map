// The breaker panel as it hangs on the wall: which breaker sits in which space. No page in here.
// A breaker's place is written as "5", "2/4" for a double one, and "6A" or "6A/8B" where two share a space.

export const slotsOf = (c) => String(c.breaker || "").toUpperCase().split("/").map((s) => s.trim().match(/^(\d{1,3})([AB]?)$/)).filter(Boolean).map(([, n, half]) => ({ n: Number(n), half })).filter((s) => s.n > 0 && s.n <= 200);

/** Rows of a left (odd) and right (even) space with the breakers in them, and the breakers without a place. */
export function spacesOf(circuits, spaces = 0) {
  const placed = circuits.filter((c) => slotsOf(c).length), last = Math.max(spaces || 0, ...placed.flatMap((c) => slotsOf(c).map((s) => s.n)));
  const at = (n) => ({ n, circuits: placed.flatMap((c) => slotsOf(c).filter((s) => s.n === n).map((s) => ({ c, half: s.half }))).sort((a, b) => a.half.localeCompare(b.half)).map((x) => x.c) });
  return { rows: placed.length ? Array.from({ length: Math.ceil(last / 2) }, (_, i) => [at(2 * i + 1), at(2 * i + 2)]) : [], loose: circuits.filter((c) => !placed.includes(c)) };
}

const FIELDS = ["name", "breaker", "amps", "label", "note"];
const take = (c) => Object.fromEntries(FIELDS.filter((k) => c[k]).map((k) => [k, c[k]]));

export function panelFile(meter) {
  const place = (id) => meter.circuits.find((c) => c.id === id)?.breaker;
  return { kind: "presence-map-panel", panel: meter.panel || {}, breakers: meter.circuits.map((c) => ({ ...take(c), entities: c.entities, ...(place(c.shares) ? { shares: place(c.shares) } : {}) })) };
}

/** Adds what a file says to the breakers already set up. They keep their name, sensor and results. */
export function mergePanel(meter, file, sensors, uid) {
  if (file?.kind !== "presence-map-panel" || !Array.isArray(file.breakers) || file.breakers.length > 200) throw new Error("It is not a panel file.");
  const circuits = meter.circuits.map((c) => ({ ...c })), left = new Set(circuits), used = new Set([...circuits, ...meter.mains].flatMap((c) => c.entities)), placed = new Map();
  const entries = file.breakers.map((b) => {
    if (typeof b?.name !== "string" || !b.name.trim()) throw new Error("A breaker in it has no name.");
    const text = Object.fromEntries(["name", "breaker", "label", "note", "shares"].filter((k) => typeof b[k] === "string" && b[k].trim()).map((k) => [k, b[k].trim().slice(0, 200)]));
    return { ...text, amps: Number(b.amps) > 0 ? Number(b.amps) : undefined, entities: Array.isArray(b.entities) ? b.entities.filter((e) => typeof e === "string") : [] };
  });
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  // The surest match gets to choose first: the sensor, then the place, then the name
  for (const test of [(c, b) => c.entities.some((e) => b.entities.includes(e)), (c, b) => c.breaker && c.breaker === b.breaker, (c, b) => same(c.name, b.name) && !(b.entities.length && c.entities.length)]) {
    for (const b of entries) if (!placed.has(b)) { const c = [...left].find((x) => test(x, b)); if (c) { placed.set(b, c); left.delete(c); } }
  }
  for (const b of entries) {
    let c = placed.get(b);
    if (!c) { c = { id: uid(), name: b.name, entities: [] }; circuits.push(c); placed.set(b, c); }
    const { name, shares, entities, ...rest } = b;
    for (const [k, v] of Object.entries(rest)) if (v) c[k] = v;
    if (!c.entities.length) { c.entities = entities.filter((e) => sensors.includes(e) && !used.has(e)); for (const e of c.entities) used.add(e); }
  }
  for (const b of entries) { const mate = b.shares && entries.find((x) => x.breaker === b.shares); if (mate) { placed.get(b).shares = placed.get(mate).id; placed.get(mate).shares = placed.get(b).id; } }
  const order = (c) => slotsOf(c)[0]?.n ?? 999;
  const spaces = Number(file.panel?.spaces), main = Number(file.panel?.main);
  return { ...meter, circuits: circuits.sort((a, b) => order(a) - order(b)), panel: { ...meter.panel, ...(spaces > 0 && spaces <= 200 ? { spaces } : {}), ...(main > 0 ? { main } : {}) } };
}

const safe = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** A page to print and hang inside the panel door, or hand to an electrician. `feeds` gives what was found on a breaker. */
export function directory(meter, feeds) {
  const { rows, loose } = spacesOf(meter.circuits, meter.panel?.spaces), name = (id) => { const c = meter.circuits.find((x) => x.id === id); return c && (c.breaker || c.name); };
  const entry = (c) => `<p><b>${safe(c.name)}</b> ${c.amps ? `${safe(c.amps)} A` : "size not known"}${slotsOf(c).length > 1 ? `, double (${safe(c.breaker)})` : ""}${c.label ? `<br>Label: ${safe(c.label)}` : ""}${feeds(c.id).map((f) => `<br>• ${safe(f)}`).join("")}${name(c.shares) ? `<br><i>May share a neutral with ${safe(name(c.shares))}</i>` : ""}${c.note ? `<br><i>${safe(c.note)}</i>` : ""}</p>`;
  const cell = (s) => `<th>${s.n}</th><td>${s.circuits.map(entry).join("") || "Empty or not filled in"}</td>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Panel directory</title><style>body{font:11px/1.35 system-ui,sans-serif;color:#000}table{border-collapse:collapse;width:100%}td,th{border:1px solid #888;padding:4px 6px;vertical-align:top;text-align:left}td{width:47%}p{margin:0 0 4px}tr{break-inside:avoid}</style>
<h1>Panel directory</h1><p>${meter.panel?.main ? `${safe(meter.panel.main)} A main. ` : ""}${new Date().toLocaleDateString()}</p><table>${rows.map(([l, r]) => `<tr>${cell(l)}${cell(r)}</tr>`).join("")}</table>${loose.length ? `<h2>Without a space number</h2>${loose.map(entry).join("")}` : ""}</html>`;
}
