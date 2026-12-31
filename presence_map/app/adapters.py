"""Turn Home Assistant devices into presence sensors that all look alike.

Every brand reports positions in its own way. This module hides that. Each live position leaves here as

    f  centimetres straight out from the sensor
    r  centimetres to the sensor's own right hand side, as if you stood where it is and looked out

so the map only has to apply the place and direction the user gave the sensor. No Home Assistant
calls are made here: discover() and snapshot() are plain functions over registry and state data.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

UNIT_TO_CM = {"mm": 0.1, "cm": 1.0, "m": 100.0, "km": 100000.0, "in": 2.54, "ft": 30.48, "yd": 91.44}
UNUSABLE = {None, "", "unknown", "unavailable", "none"}

# Distances in cm. fov is the full angle across, vfov the full angle up and down; none of the makers gives a vfov
# for the FP300 or an unknown sensor, so theirs is a guess. half_width limits how far to either side positions are reported.
# ceiling: the FP400 sees a 6 x 5 m oval from 3 m up, which is narrower than its angles on a wall.
PROFILES: dict[str, dict[str, Any]] = {
    "epp": {"label": "Everything Presence Pro", "fov": 120, "vfov": 70, "range": 600, "tracks": True},
    "epl": {"label": "Everything Presence Lite", "fov": 120, "vfov": 70, "range": 600, "tracks": True},
    "ep1": {"label": "Everything Presence One", "fov": 100, "vfov": 40, "range": 1600, "tracks": False},
    "fp400": {
        "label": "Aqara FP400", "fov": 120, "vfov": 100, "range": 1000, "half_width": 400, "tracks": True,
        "ceiling": {"fov": 79.6, "vfov": 90},
    },
    "fp300": {"label": "Aqara FP300", "fov": 120, "vfov": 120, "range": 600, "tracks": False},
    "ecobee": {"label": "ecobee room sensor", "fov": 140, "vfov": 100, "range": 600, "tracks": False},
    "tracker": {"label": "Tracking sensor", "fov": 120, "vfov": 70, "range": 600, "tracks": True},
    "presence": {"label": "Presence sensor", "fov": 100, "vfov": 80, "range": 500, "tracks": False},
}

CELL = 50  # FP400 grid cell, cm
RAR_DOMAIN = "aqara_fp400_matter"
SOFTWARE = {"hassio", "hacs"}  # installed apps, and what HACS downloaded, are in the device registry too


def number(value: Any) -> float | None:
    """A finite float, or None."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def state_cm(state: dict | None, default_unit: str = "mm") -> float | None:
    """A distance state in cm. Home Assistant may show mm sensors in inches, so the unit always decides."""
    if not state:
        return None
    value = number(state.get("s"))
    if value is None:
        return None
    unit = (state.get("a") or {}).get("unit_of_measurement") or default_unit
    return value * UNIT_TO_CM.get(unit, UNIT_TO_CM[default_unit])


def slug(text: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(text or "").lower()).strip("_")


def names(entity: dict) -> list[str]:
    """Everything an entity can be recognised by. Unique id and original name survive a rename."""
    object_id = entity["entity_id"].split(".", 1)[1]
    return [slug(entity.get("unique_id")), slug(entity.get("original_name")), object_id]


def match(entity: dict, pattern: re.Pattern) -> re.Match | None:
    for name in names(entity):
        if found := pattern.search(name):
            return found
    return None


def domain(entity: dict) -> str:
    return entity["entity_id"].split(".", 1)[0]


TARGET_AXIS = re.compile(r"(?:^|_)target_(\d+)_([xy])$")
RECT_ZONE = re.compile(r"(?:^|_)(exclusion_zone|occupancy_mask|entry_zone|zone)_(\d+)_(begin|start|end)_([xy])$")
POLY_ZONE = re.compile(r"(?:^|_)polygon_(zone|exclusion|entry)_(\d+)$")
ZONE_OCCUPIED = re.compile(r"(?:^|_)(software_zone|zone)_(\d+)_(?:occupancy|presence)$")
SUB_AREA = re.compile(r"(?:^|_)(zone|exclusion|entry|target|assumed|mask)(?:_|$)")
ANGLE = re.compile(r"(?:^|_)(tracking_sensor_angle|installation_angle)$")
RANGE = re.compile(r"(?:^|_)(tracking_detection_range|max_distance)$")
STATIC_RANGE = re.compile(r"(?:^|_)static_presence_max_range$")
DISTANCE = re.compile(r"(?:^|_)(target_distance|mmwave_target_distance|detection_distance)$")
KIND = {"zone": "zone", "exclusion_zone": "ignore", "occupancy_mask": "ignore", "exclusion": "ignore",
        "entry_zone": "entry", "entry": "entry"}


def classify(device: dict) -> str | None:
    """Known product from the device registry entry, whichever integration created it."""
    maker = slug(device.get("manufacturer"))
    text = slug(" ".join(str(device.get(k) or "") for k in ("model", "model_id", "name")))
    if "everything_smart" in maker or "everythingsmart" in maker or "everything_presence" in text:
        if "pro" in text.split("_"):
            return "epp"
        if "lite" in text.split("_"):
            return "epl"
        if "one" in text.split("_"):
            return "ep1"
        return "tracker"
    if "fp400" in text or "lumi_models_4447_8295" in text:
        return "fp400"
    if "fp300" in text or "ps_s04" in text or "sensor_occupy_agl8" in text:
        return "fp300"
    if "ecobee" in maker and "room_sensor" in text:
        return "ecobee"
    return None


def is_software(device: dict) -> bool:
    """Home Assistant lists apps, HACS downloads and integrations as devices; the names match but nothing is on a wall."""
    return device.get("entry_type") == "service" or any(i and i[0] in SOFTWARE for i in device.get("identifiers") or [])


def pick_presence(entities: list[dict], states: dict) -> str | None:
    """The sensor's whole-area presence entity, never one of its zones."""
    order = {"occupancy": 0, "presence": 1, "motion": 2}
    best: tuple | None = None
    for entity in entities:
        if domain(entity) != "binary_sensor" or entity.get("disabled_by"):
            continue
        object_id = entity["entity_id"].split(".", 1)[1]
        name = slug(entity.get("original_name")) or object_id
        if SUB_AREA.search(name) or ZONE_OCCUPIED.search(object_id):
            continue
        device_class = ((states.get(entity["entity_id"]) or {}).get("a") or {}).get("device_class")
        if device_class not in order:
            tail = next((k for k in order if re.search(rf"(?:^|_){k}(?:_\d+)?$", name)), None)
            if tail is None:
                continue
            device_class = tail
        # "Occupancy" before "Occupancy (3)", which Matter uses for the device's own zones
        rank = (order[device_class], bool(re.search(r"\d+$", name)), len(object_id), object_id)
        if best is None or rank < best[0]:
            best = (rank, entity["entity_id"])
    return best[1] if best else None


def group_devices(devices: list[dict]) -> list[list[dict]]:
    """One list per physical device.

    Since 2026.8 Home Assistant keeps one entry per integration, so a sensor that ESPHome, a router and Bluetooth all
    know is in the registry three times. Entries for the same thing share a connection or an identifier.
    """
    by_id = {d["id"]: d for d in devices}
    leader = {d["id"]: d["id"] for d in devices}

    def find(id_: str) -> str:
        while leader[id_] != id_:
            id_ = leader[id_]
        return id_

    first: dict[tuple, str] = {}
    for device in devices:
        keys = [("id", *map(str, i)) for i in device.get("identifiers") or []]
        for kind, value in device.get("connections") or []:
            keys.append(("mac" if kind in ("mac", "bluetooth") else kind, str(value).lower()))
        for key in keys:
            leader[find(device["id"])] = find(first.setdefault(key, device["id"]))
        # A part of a sensor, or the "radar" device the FP400 Matter integration hangs off the Matter one
        part_of = device.get("parent_device_id")
        if part_of in by_id and classify(by_id[part_of]):
            leader[find(device["id"])] = find(part_of)
        # or the Bluetooth radio of an ESPHome sensor, whose address is a little different from the sensor's own
        radio = not device.get("identifiers") and {c[0] for c in device.get("connections") or []} == {"bluetooth"}
        if (is_radar(device) or radio) and device.get("via_device_id") in by_id:
            leader[find(device["id"])] = find(device["via_device_id"])
    groups: dict[str, list[dict]] = {}
    for device in devices:
        groups.setdefault(find(device["id"]), []).append(device)
    return list(groups.values())


def is_radar(device: dict) -> bool:
    return any(i and i[0] == RAR_DOMAIN for i in device.get("identifiers") or [])


def discover(devices: list[dict], entities: list[dict], areas: list[dict], states: dict) -> list[dict]:
    """Describe every presence sensor Home Assistant knows about, once each."""
    by_device: dict[str, list[dict]] = {}
    for entity in entities:
        if entity.get("device_id"):
            by_device.setdefault(entity["device_id"], []).append(entity)
    area_names = {a["area_id"]: a["name"] for a in areas}

    found = []
    for group in group_devices([d for d in devices if not d.get("disabled_by") and not is_software(d)]):
        # The entry that measures stands for the sensor; the others only lend their entities, name and area
        useful = {d["id"]: len(watched(describe([d], by_device.get(d["id"], []), states) or {"refs": {}})) for d in group}
        group.sort(key=lambda d: (not is_radar(d), -useful[d["id"]], d["id"]))
        spec = describe(group, [e for d in group for e in by_device.get(d["id"], [])], states)
        if spec is None:
            continue
        area_id = next((d["area_id"] for d in group if d.get("area_id")), None)
        spec["area_id"] = area_id
        spec["area"] = area_names.get(area_id)
        spec["aliases"] = [d["id"] for d in group[1:]]
        found.append(spec)
    found.sort(key=lambda s: (s["product"] == "presence", (s["area"] or "~").lower(), s["name"].lower()))
    return found


def describe(group: list[dict], entities: list[dict], states: dict) -> dict | None:
    """One sensor from its registry entries, the main one first. None if nothing in it senses presence."""
    device = group[0]
    product = min(filter(None, map(classify, group)), key=lambda p: p == "tracker", default=None)
    refs: dict[str, Any] = {}
    axes: dict[int, dict[str, str]] = {}
    disabled_axes = False
    rects: dict[str, dict[str, str]] = {}
    polys: dict[str, str] = {}
    occupied: dict[str, str] = {}

    for entity in entities:
        kind, off = domain(entity), bool(entity.get("disabled_by"))
        if kind == "sensor" and (m := match(entity, TARGET_AXIS)):
            if off:
                disabled_axes = True
            else:
                axes.setdefault(int(m[1]), {})[m[2]] = entity["entity_id"]
        if off:
            continue
        if kind == "number":
            if m := match(entity, RECT_ZONE):
                side = ("0" if m[3] in ("begin", "start") else "1") + m[4]
                rects.setdefault(f"{m[1]}:{m[2]}", {})[side] = entity["entity_id"]
            elif match(entity, ANGLE):
                refs["angle"] = entity["entity_id"]
            elif match(entity, RANGE) and not any("mmwave" in n for n in names(entity)):
                refs["range"] = entity["entity_id"]
            elif match(entity, STATIC_RANGE):
                refs["static_range"] = entity["entity_id"]
        elif kind == "text" and (m := match(entity, POLY_ZONE)):
            polys[f"{m[1]}:{m[2]}"] = entity["entity_id"]
        elif kind == "switch" and match(entity, re.compile(r"(?:^|_)polygon_zones(?:_enabled)?$")):
            refs["polygons_on"] = entity["entity_id"]
        elif kind == "binary_sensor" and (m := match(entity, ZONE_OCCUPIED)):
            occupied[f"{m[1]}:{m[2]}"] = entity["entity_id"]
        elif kind == "sensor" and match(entity, DISTANCE) and not match(entity, re.compile(r"target_\d+_distance$")):
            refs["distance"] = entity["entity_id"]

    axes = {n: pair for n, pair in axes.items() if len(pair) == 2}
    presence = pick_presence(entities, states)
    hints: list[str] = []
    listing: list[dict] = []
    source = None

    if product == "fp400":
        refs.pop("angle", None)  # on this sensor it is the tilt, not a left/right correction
        for entity in entities:
            unique = str(entity.get("unique_id") or "")
            if entity.get("platform") == RAR_DOMAIN and not entity.get("disabled_by"):
                for key, name in (("_targets", "targets"), ("_zones", "zones"), ("_regions", "regions"),
                                  ("_live_tracking", "live_tracking"), ("_human_count", "count"),
                                  ("_install_mode", "install_mode"), ("_side_install_position", "side_install")):
                    if unique.endswith(key):
                        refs[name] = entity["entity_id"]
        if "targets" in refs:
            source = "fp400_matter"
        else:
            listing = [e for e in entities if domain(e) == "sensor" and match(e, re.compile(r"(?:^|_)(targets_xy|targets)$"))]
            for entity in entities:
                if domain(entity) == "select" and not entity.get("disabled_by"):
                    if match(entity, re.compile(r"(?:^|_)installation_mode$")):
                        refs["install_mode"] = entity["entity_id"]
                    elif match(entity, re.compile(r"(?:^|_)side_installation$")):
                        refs["side_install"] = entity["entity_id"]
            live = next((e for e in listing if not e.get("disabled_by")), None)
            if live:
                refs["targets"], source = live["entity_id"], "fp400_zigbee"
            elif listing:
                hints.append("Its position entity is turned off in Home Assistant. Enable "
                             f"{listing[0]['entity_id']} to see live dots.")
            else:
                hints.append("Home Assistant only gets on/off presence from this FP400. Live dots need the "
                             "Aqara FP400 (Matter) integration, or the FP400 converter if it is on Zigbee2MQTT.")
    elif axes:
        source = "axes"
        product = product or "tracker"
    elif product in ("epp", "epl", "tracker"):
        hints.append("Its target X and Y sensors are turned off in Home Assistant. Enable them to see live dots."
                     if disabled_axes else "No target X and Y sensors were found, so there are no live dots.")

    if not (presence or source or disabled_axes or listing):
        return None  # the name fits, but there is nothing to show
    product = product or "presence"
    if product in ("fp300", "ep1", "ecobee", "presence"):
        hints.append("This sensor reports whether someone is there, not where they are. "
                     "Its area lights up instead of showing dots.")

    profile = PROFILES[product]
    # The FP400's radar entry is called "... radar"; the sensor itself has the better name
    named = sorted(group, key=is_radar)
    name = next((d["name_by_user"] for d in group if d.get("name_by_user")), None) or next((d["name"] for d in named if d.get("name")), None)
    return {
        "id": device["id"],
        "name": name or profile["label"],
        "product": product,
        "label": profile["label"] if product not in ("presence", "tracker") else (device.get("model") or profile["label"]),
        "tracks": source is not None,
        "source": source,
        "profile": profile,
        "hints": hints,
        "refs": {**refs, "presence": presence, "axes": axes, "rects": rects, "polys": polys, "occupied": occupied},
    }


def watched(spec: dict) -> set[str]:
    """Entity ids whose changes matter to this sensor."""
    result: set[str] = set()

    def walk(value: Any) -> None:
        if isinstance(value, str):
            result.add(value)
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)

    walk(spec["refs"])
    return result


# --- live values -----------------------------------------------------------


def parse_target_list(state: dict) -> list[dict]:
    """FP400 targets: an attribute list, a JSON state, or "id:x:y;id:x:y". Always in cm."""
    raw = (state.get("a") or {}).get("targets")
    text = state.get("s")
    if raw is None and isinstance(text, str) and text.lower() not in UNUSABLE:
        if text.lstrip()[:1] in "[{":
            try:
                raw = json.loads(text)
            except ValueError:
                raw = None
        else:
            raw = []
            for part in text.split(";"):
                bits = part.split(":")
                if len(bits) == 3:
                    raw.append({"id": bits[0], "x": bits[1], "y": bits[2]})
    targets = []
    for index, item in enumerate(raw if isinstance(raw, list) else []):
        if not isinstance(item, dict):
            continue
        x, y = number(item.get("x")), number(item.get("y"))
        if x is None or y is None:
            continue
        kind = item.get("type") if isinstance(item.get("type"), str) else "person"
        targets.append({"id": str(item.get("id", index)), "x": x, "y": y, "type": kind,
                        "still": item.get("activity") == "still"})
    return targets


def fp400_origin(mount: str) -> float:
    """x of the sensor in the FP400's own grid: a corner unit sits at the edge of the grid, not its middle."""
    return {"left_corner": 400.0, "right_corner": -400.0}.get(mount, 0.0)


def fp400_mount(spec: dict, states: dict) -> str:
    mode = str((states.get(spec["refs"].get("install_mode") or "") or {}).get("s") or "")
    side = str((states.get(spec["refs"].get("side_install") or "") or {}).get("s") or "")
    if mode in ("top_mount", "ceiling"):
        return "ceiling"
    return side if side in ("left_corner", "right_corner") else "wall"


def cells_shape(cells: list, origin_x: float, ceiling: bool) -> tuple[list, list]:
    """FP400 [row, col] cells as filled strips and outline segments, in (f, r)."""
    taken = {(int(c[0]), int(c[1])) for c in cells if isinstance(c, (list, tuple)) and len(c) == 2}

    def corner(row: int, col: int) -> list[float]:
        y = row * CELL - (500 if ceiling else 0)
        return [float(y), float((8 - col) * CELL) - origin_x]

    polys, edges = [], []
    for row, col in sorted(taken):
        if (row, col - 1) not in taken:
            end = col
            while (row, end + 1) in taken:
                end += 1
            polys.append([corner(row, col), corner(row, end + 1), corner(row + 1, end + 1), corner(row + 1, col)])
        if (row - 1, col) not in taken:
            edges.append([corner(row, col), corner(row, col + 1)])
        if (row + 1, col) not in taken:
            edges.append([corner(row + 1, col), corner(row + 1, col + 1)])
        if (row, col - 1) not in taken:
            edges.append([corner(row, col), corner(row + 1, col)])
        if (row, col + 1) not in taken:
            edges.append([corner(row, col + 1), corner(row + 1, col + 1)])
    return polys, edges


def outline(points: list[list[float]]) -> list:
    return [[points[i], points[(i + 1) % len(points)]] for i in range(len(points))]


def is_on(states: dict, entity_id: str | None) -> bool | None:
    value = (states.get(entity_id or "") or {}).get("s")
    return None if value in UNUSABLE else value == "on"


def snapshot(spec: dict, states: dict) -> dict:
    """What the map needs to draw this sensor right now."""
    refs = spec["refs"]
    present = is_on(states, refs.get("presence"))
    targets: list[dict] = []
    zones: list[dict] = []
    live: dict[str, Any] = {"id": spec["id"], "mount": None, "cone": 0, "range": None, "static_range": None, "angle": 0.0,
                            "live_tracking": is_on(states, refs.get("live_tracking")), "distance": None}

    if spec["product"] == "fp400":
        mount = fp400_mount(spec, states)
        origin = fp400_origin(mount)
        live["mount"] = mount
        live["cone"] = {"left_corner": -45, "right_corner": 45}.get(mount, 0)
        for t in parse_target_list(states.get(refs.get("targets") or "") or {}):
            targets.append({"id": t["id"], "f": t["y"], "r": t["x"] - origin, "type": t["type"], "still": t["still"]})
        zone_attrs = (states.get(refs.get("zones") or "") or {}).get("a") or {}
        for z in zone_attrs.get("zones") or []:
            polys, edges = cells_shape(z.get("cells") or [], origin, mount == "ceiling")
            zones.append({"id": f"zone:{z.get('id')}", "name": z.get("name") or f"Zone {z.get('id')}", "kind": "zone",
                          "polys": polys, "edges": edges, "on": is_on(states, refs["occupied"].get(f"zone:{z.get('id')}"))})
        for z in zone_attrs.get("software_zones") or []:
            box = [number(z.get(k)) for k in ("x0", "y0", "x1", "y1")]
            if None not in box:
                x0, y0, x1, y1 = box
                points = [[y0, x0 - origin], [y0, x1 - origin], [y1, x1 - origin], [y1, x0 - origin]]
                zones.append({"id": f"software_zone:{z.get('id')}", "name": z.get("name") or f"Software zone {z.get('id')}",
                              "kind": "zone", "polys": [points], "edges": outline(points),
                              "on": is_on(states, refs["occupied"].get(f"software_zone:{z.get('id')}"))})
        regions = ((states.get(refs.get("regions") or "") or {}).get("a") or {}).get("regions") or {}
        for key, kind, name in (("interference", "ignore", "Ignored"), ("entry_exit", "entry", "Doorway"),
                                ("monitoring", "monitoring", "Monitored area")):
            cells = regions.get(key) or []
            if not cells or (key == "monitoring" and len(cells) >= 320):
                continue
            polys, edges = cells_shape(cells, origin, mount == "ceiling")
            zones.append({"id": key, "name": name, "kind": kind, "polys": polys, "edges": edges, "on": None})
    else:
        for n, pair in sorted(refs["axes"].items()):
            x, y = state_cm(states.get(pair["x"])), state_cm(states.get(pair["y"]))
            if x is None or y is None or (x == 0 and y == 0):
                continue  # these sensors report 0,0 for an empty slot
            # +x is on the left hand of the LD2450 looking out, the opposite of the FP400
            targets.append({"id": str(n), "f": y, "r": -x, "type": "person", "still": False})
        live["angle"] = number((states.get(refs.get("angle") or "") or {}).get("s")) or 0.0
        live["range"] = state_cm(states.get(refs.get("range") or ""), "cm")
        live["static_range"] = state_cm(states.get(refs.get("static_range") or ""), "m")
        zones.extend(ld2450_zones(refs, states))

    if refs.get("distance") and spec["source"] is None:
        live["distance"] = state_cm(states.get(refs["distance"]), "m")
    if present is None and refs.get("count"):
        count = number((states.get(refs["count"]) or {}).get("s"))
        present = None if count is None else count > 0
    people = [t for t in targets if t["type"] in ("person", "child", "unknown")]
    main = states.get(refs.get("presence") or "") or states.get(refs.get("targets") or "")
    live.update(targets=targets, zones=zones, present=bool(present) or bool(people),
                online=bool(main) and main.get("s") != "unavailable")
    return live


def ld2450_zones(refs: dict, states: dict) -> list[dict]:
    """Everything Presence style zones: four numbers per rectangle, or "x:y;x:y;..." in mm."""
    zones = []

    def add(key: str, points: list[list[float]]) -> None:
        kind_name, index = key.split(":")
        kind = KIND[kind_name]
        name = {"zone": "Zone", "ignore": "Ignored", "entry": "Entry"}[kind]
        zones.append({"id": key, "name": f"{name} {index}", "kind": kind, "polys": [points], "edges": outline(points),
                      "on": is_on(states, refs["occupied"].get(f"zone:{index}")) if kind == "zone" else None})

    use_polygons = is_on(states, refs.get("polygons_on"))
    if use_polygons is not False:
        for key, entity_id in sorted(refs["polys"].items()):
            text = str((states.get(entity_id) or {}).get("s") or "")
            points = [[float(m[2]) / 10, -float(m[1]) / 10] for m in re.finditer(r"(-?\d+):(-?\d+)", text)]
            if len(points) >= 3:
                add(key, points)
    if use_polygons is not True and not zones:
        for key, sides in sorted(refs["rects"].items()):
            values = {s: state_cm(states.get(e)) for s, e in sides.items()}
            if len(values) == 4 and None not in values.values():
                x0, x1, y0, y1 = values["0x"], values["1x"], values["0y"], values["1y"]
                if x0 != x1 and y0 != y1:
                    add(key, [[y0, -x0], [y0, -x1], [y1, -x1], [y1, -x0]])
    return zones


WATTS = {"W": 1, "kW": 1000}


def power_sensors(states: dict[str, dict], entities: list[dict], devices: list[dict]) -> list[dict]:
    """Everything in Home Assistant that reports watts, with the device it belongs to. Reads what was already fetched."""
    device_of = {e["entity_id"]: e.get("device_id") for e in entities}
    names = {d["id"]: d.get("name_by_user") or d.get("name") or "" for d in devices}
    found = []
    for entity_id, state in states.items():
        unit = state["a"].get("unit_of_measurement")
        if entity_id.startswith("sensor.") and unit in WATTS:
            device = device_of.get(entity_id)
            found.append({"id": entity_id, "name": state["a"].get("friendly_name") or entity_id, "unit": unit,
                          "device": device or "", "device_name": names.get(device, "")})
    return sorted(found, key=lambda x: (x["device_name"], x["name"]))
