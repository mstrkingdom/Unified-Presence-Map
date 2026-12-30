// Lengths are kept in cm. This is only about showing and typing them.

export function format(cm, imperial) {
  if (!imperial) return `${(cm / 100).toFixed(2)} m`;
  const inches = Math.round(Math.abs(cm) / 2.54);
  return `${cm < 0 ? "-" : ""}${Math.floor(inches / 12)}′ ${inches % 12}″`;
}

const CM = { mm: 0.1, cm: 1, m: 100, in: 2.54, ft: 30.48 };

/** Reads 12' 6", 12ft 6in, 12.5, 3.2 m, 40 cm. A bare number is feet or metres. Null if unreadable. */
export function parse(text, imperial) {
  const clean = String(text).trim().toLowerCase().replace(/[′’]/g, "'").replace(/[″”]|''/g, '"').replace(",", ".");
  let match = clean.match(/^(\d+(?:\.\d+)?)\s*(?:'|ft|feet)\s*(?:(\d+(?:\.\d+)?)\s*(?:"|in)?)?$/);
  if (match) return Number(match[1]) * 30.48 + Number(match[2] || 0) * 2.54;
  match = clean.match(/^(\d+(?:\.\d+)?)\s*("|in|mm|cm|m)?$/);
  if (!match) return null;
  const unit = match[2] === '"' ? "in" : match[2] || (imperial ? "ft" : "m");
  return Number(match[1]) * CM[unit];
}
