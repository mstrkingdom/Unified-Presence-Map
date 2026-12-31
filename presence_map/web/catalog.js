// What the sensors on the market contain and how far each part sees, from their makers' pages and the parts' datasheets.
// Lengths in cm, angles in degrees: fov across, vfov up and down. `guess` names the figures nobody publishes.
// chip and band say what is inside; a part without a chip has none published that we could find.
// The first part of a model is the one shown unless you choose others. half_width limits how far to either side it reports.

const LD2450 = { id: "tracking", name: "Tracking radar", kind: "radar", fov: 120, vfov: 70, range: 600, chip: "Hi-Link LD2450", band: "24 GHz", people: 3 };
const SEN0609 = { id: "static", name: "Presence radar", kind: "radar", fov: 100, vfov: 40, range: 1600, chip: "DFRobot SEN0609 (C4001)", band: "24 GHz" };
const PANASONIC = { id: "pir", name: "Infrared motion", kind: "pir", fov: 102, vfov: 92, range: 1200, chip: "Panasonic EKMC1603111" };
const radar = (more) => ({ id: "radar", name: "Presence radar", kind: "radar", fov: 120, vfov: 80, range: 600, ...more });
const pir = (more) => ({ id: "pir", name: "Infrared motion", kind: "pir", fov: 120, vfov: 80, range: 700, ...more });
const EP_DOCS = "https://clintongormley.github.io/everything-presence-pro-grid/user-guide/hardware/";
const APOLLO_DOCS = "https://wiki.apolloautomation.com/products/general/choosing-an-mmwave-sensor/";

export const CATALOG = [
  { id: "epp", maker: "Everything Smart Home", name: "Everything Presence Pro", parts: [LD2450, SEN0609, PANASONIC], source: EP_DOCS },
  { id: "epl", maker: "Everything Smart Home", name: "Everything Presence Lite", parts: [LD2450], source: "https://docs.everythingsmart.io/s/products/doc/hardware-overview-Fa8hbU53Vn", note: "With its standard LD2450 radar." },
  { id: "ep1", maker: "Everything Smart Home", name: "Everything Presence One", parts: [{ ...SEN0609, chip: "DFRobot SEN0609 (C4001), or SEN0395 in older ones" }, PANASONIC], source: "https://wiki.apolloautomation.com/products/general/comparisons", note: "Older ones have another radar, with a shorter range." },
  { id: "fp400", maker: "Aqara", name: "Aqara FP400", parts: [radar({ name: "Tracking radar", band: "60 GHz", people: 10, vfov: 100, range: 1000, half_width: 400, ceiling: { fov: 79.6, vfov: 90 } })],
    source: "https://www.aqara-shop.co.uk/wp-content/uploads/2026/08/FP400_en_EManual-0723.pdf", note: "Aqara asks for 1.5 to 2 m on a wall." },
  { id: "fp300", maker: "Aqara", name: "Aqara FP300", parts: [radar({ chip: "Possumic RS6130", band: "60 GHz", vfov: 120, guess: ["vfov"] }), pir({ range: 600, guess: ["fov", "vfov", "range"] })],
    source: "https://cdn-reichelt.de/documents/datenblatt/R800/AQARA_FP300_ANL-EN.pdf", note: "Aqara asks for 1.4 to 1.8 m on a wall." },
  { id: "fp2", maker: "Aqara", name: "Aqara FP2", parts: [radar({ name: "Tracking radar", chip: "Texas Instruments IWR6843AOP", band: "60 GHz", range: 800, half_width: 300, guess: ["vfov"] })], source: "https://www.123led.nl/pdf/LAQ00045.pdf" },
  { id: "fp1e", maker: "Aqara", name: "Aqara FP1E", parts: [radar({ band: "60 GHz", vfov: 120 })], source: "https://mightygadget.com/aqara-presence-sensor-fp1e-review/" },
  { id: "aqara-p1", maker: "Aqara", name: "Aqara Motion Sensor P1", parts: [pir({ fov: 150, guess: ["vfov"] })], source: "https://www.vesternet.com/blogs/smart-home/aqara-motion-sensor-p1-vs-aqara-motion-and-light-sensor-p2-which-smart-sensor-delivers-better-home-automation", note: "Within 2 m it sees 170° across." },
  { id: "aqara-p2", maker: "Aqara", name: "Aqara Motion and Light Sensor P2", parts: [pir({ fov: 170, vfov: 45 })], source: "https://eu.aqara.com/products/aqara-motion-and-light-sensor-p2" },
  { id: "msr-2", maker: "Apollo Automation", name: "Apollo MSR-2", parts: [radar({ chip: "Hi-Link LD2410B", band: "24 GHz", vfov: 70 })], source: APOLLO_DOCS },
  { id: "mtr-1", maker: "Apollo Automation", name: "Apollo MTR-1", parts: [LD2450], source: APOLLO_DOCS },
  { id: "r-pro-1", maker: "Apollo Automation", name: "Apollo R PRO-1", parts: [LD2450, radar({ id: "static", name: "Presence radar (add-on)", chip: "Hi-Link LD2412", band: "24 GHz", fov: 150, vfov: 70, range: 900 })], source: APOLLO_DOCS },
  { id: "shelly-presence", maker: "Shelly", name: "Shelly Presence Gen4", solid: true, parts: [radar({ name: "Tracking radar", band: "60 GHz", people: 10, fov: 140, vfov: 120, half_width: 350 })],
    source: "https://kb.shelly.cloud/knowledge-base/shelly-presence-gen4", note: "Shelly asks for 2 m high and 15° down. Someone sitting still is seen up to 3 m away. Shelly says it can't see through solid things." },
  { id: "shelly-blu-motion", maker: "Shelly", name: "Shelly BLU Motion", parts: [pir({ range: 900, guess: ["vfov"] })], source: "https://smarthomecompared.com/motion-sensors/shelly-blu-motion" },
  { id: "switchbot-presence", maker: "SwitchBot", name: "SwitchBot Presence Sensor", parts: [radar({ chip: "Possumic RS6130", band: "60 GHz", range: 800, half_width: 300, guess: ["vfov"] }), pir({ chip: "Senba RS412, going by a teardown", range: 1000, guess: ["vfov"] })],
    source: "https://smarthomescene.com/reviews/switchbot-presence-sensor-review-and-testing/", note: "Someone sitting still is seen up to 5 m away." },
  { id: "snzb-06p", maker: "SONOFF", name: "SONOFF SNZB-06P", parts: [radar({ chip: "FR58", band: "5.8 GHz", fov: 110, range: 400, guess: ["vfov"] })], source: "https://sonoff.tech/products/sonoff-zigbee-human-presence-sensor-snzb-06p" },
  { id: "hue-motion", maker: "Philips Hue", name: "Philips Hue motion sensor", parts: [pir({ fov: 100, range: 500, guess: ["vfov"] })], source: "https://www.bhphotovideo.com/c/product/1302358-REG/philips_464602_hue_motion_sensor_detector.html" },
  { id: "ecobee", maker: "ecobee", name: "ecobee SmartSensor", parts: [pir({ fov: 140, vfov: 100, range: 600 })],
    source: "https://www.ecobee.com/en-us/sensors/smart-temperature-occupancy-sensor/", note: "Also measures temperature. ecobee gives these figures for the SmartSensor; the older room sensor may see less." },
  ...[["inovelli-blue", "Inovelli Blue mmWave Dimmer (Zigbee)", "https://help.inovelli.com/en/articles/8807172-blue-series-mmwave-presence-dimmer-switch-manual"],
    ["inovelli-red", "Inovelli Red mmWave Dimmer (Z-Wave)", "https://help.inovelli.com/en/articles/8808909-red-series-mmwave-presence-dimmer-switch-manual"]].map(([id, name, source]) => ({
    id, maker: "Inovelli", name, height: 122, parts: [radar({ ...(id === "inovelli-blue" ? { name: "Tracking radar" } : {}), guess: ["fov", "vfov"] })], source,
    note: `A wall switch, so it starts at switch height, looking straight out. Inovelli gives the 6 m range but no angles. The width is the 120° its users go by; some see it reach about 150°.${id === "inovelli-red" ? " It tracks positions too, but they do not reach Home Assistant over Z-Wave yet." : ""}` })),
  { id: "any-radar", maker: "Something else", name: "Any mmWave sensor", parts: [radar({ guess: ["fov", "vfov", "range"] })] },
  { id: "any-pir", maker: "Something else", name: "Any infrared motion sensor", parts: [pir({ guess: ["fov", "vfov", "range"] })] },
];

const byId = new Map(CATALOG.map((m) => [m.id, m]));

/** The catalogue entry of a sensor on the map, planned or real; null for one it does not know. */
export const modelOf = (placed, info) => byId.get(placed.model || info?.product || placed.product) || CATALOG.find((m) => m.name === placed.profile?.label) || null;

/** The parts of a sensor that can be drawn, the main one first. */
export function partsOf(placed, info) {
  const profile = info?.profile || placed.profile || { fov: 120, vfov: 70, range: 600 };
  return modelOf(placed, info)?.parts || [{ id: "main", name: profile.tracks ? "Tracking radar" : "Its sensor", kind: profile.tracks ? "radar" : "any", ...profile, guess: ["fov", "vfov", "range"] }];
}

/** Which of them are drawn: the main one until something else is chosen. */
export const shownParts = (placed, info) => partsOf(placed, info).filter((part, i) => (placed.show ? placed.show.includes(part.id) : i === 0));

/** What was set by hand for one part. The main part's settings sit on the sensor itself, as they always did. */
export const ownSettings = (placed, part, info) => (part.id === partsOf(placed, info)[0].id ? placed : placed.parts?.[part.id] || {});

export function setOwn(placed, part, info, key, value) {
  if (part.id === partsOf(placed, info)[0].id) placed[key] = value;
  else placed.parts = { ...placed.parts, [part.id]: { ...placed.parts?.[part.id], [key]: value } };
}

/** What kind of sensor a part is, for people comparing hardware. Only radar above 24 GHz or so has waves of millimetres. */
export function techOf(part) {
  if (part.kind === "pir") return { type: "PIR (passive infrared)", chip: part.chip, how: "Notices warm bodies that move across its view. Quick, but it loses someone who sits still, and glass or a wall stops it." };
  if (part.kind !== "radar") return null;
  const slow = Number.parseFloat(part.band) < 20;
  const how = part.people ? `Follows up to ${part.people} people and says where each one is.` : /tracking/i.test(part.name) ? "Follows people and says where they are." : "Picks up small movements such as breathing, so it still sees someone who sits still. Does not say where they are.";
  return { type: slow ? "Microwave radar" : "mmWave radar", band: part.band, chip: part.chip, how };
}

/** The same in one line, such as "mmWave radar, 24 GHz, Hi-Link LD2450". */
export function techLine(part, known = true) {
  const tech = techOf(part);
  return tech && [tech.type, tech.band, tech.chip || (known && "chip not published")].filter(Boolean).join(", ");
}
