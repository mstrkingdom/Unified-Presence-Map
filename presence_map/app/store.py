"""The house: floors, rooms, doors, furniture, zones and where each sensor hangs. All in cm."""

from __future__ import annotations

import json
import math
import os
from pathlib import Path

EMPTY = {"revision": 0, "floors": [{"id": "floor1", "name": "Ground floor", "rooms": [], "walls": [], "doors": [],
                                    "furniture": [], "zones": [], "sensors": [], "planned": [], "electrics": []}]}
LISTS = ("rooms", "walls", "doors", "furniture", "zones", "sensors", "planned", "electrics")


class Conflict(Exception):
    """Somebody else saved in the meantime."""


def check(layout: object) -> dict:
    """Refuse anything the map could not draw again, so a bad save never replaces a good house."""
    def fail(text: str) -> None:
        raise ValueError(text)

    if not isinstance(layout, dict) or not isinstance(layout.get("floors"), list) or not layout["floors"]:
        fail("A layout needs at least one floor")
    if len(layout["floors"]) > 20:
        fail("Too many floors")
    for floor in layout["floors"]:
        if not isinstance(floor, dict) or not isinstance(floor.get("id"), str) or not isinstance(floor.get("name"), str):
            fail("A floor needs an id and a name")
        for new in ("walls", "planned", "electrics"):  # maps saved by older versions have none
            floor.setdefault(new, [])
        for key in LISTS:
            items = floor.get(key)
            if not isinstance(items, list) or len(items) > 2000:
                fail(f"{key} is not a usable list")
            for item in items:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                    fail(f"Something in {key} has no id")
                numbers = [item.get(k) for k in ("x", "y")] if key in ("sensors", "planned", "furniture", "electrics") else []
                if key in ("rooms", "zones", "walls"):
                    points = item.get("points")
                    least, most = (2, 2) if key == "walls" else (3, 500)
                    if not isinstance(points, list) or not least <= len(points) <= most:
                        fail("A wall needs 2 ends, and a room or zone at least 3 corners")
                    for point in points:
                        if not isinstance(point, list) or len(point) != 2:
                            fail("A corner needs two coordinates")
                        numbers += point
                for value in numbers:
                    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > 1e6:
                        fail("A position is not a usable number")
    return layout


class Store:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.layout = json.loads(json.dumps(EMPTY))
        if path.exists():
            try:
                self.layout = check(json.loads(path.read_text("utf-8")))
            except ValueError:
                # Keep the unreadable file for rescue instead of overwriting it with an empty house
                os.replace(path, path.with_suffix(".damaged.json"))

    def save(self, layout: object, base: object) -> int:
        checked = check(layout)
        if base != self.layout.get("revision", 0):
            raise Conflict
        checked = {"revision": self.layout.get("revision", 0) + 1, "floors": checked["floors"]}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(checked), "utf-8")
        os.replace(temporary, self.path)
        self.layout = checked
        return checked["revision"]
