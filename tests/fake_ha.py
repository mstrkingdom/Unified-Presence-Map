"""A stand-in Home Assistant, built from what the real one reported.

Same devices, entity names, units and attribute shapes; people walk around in it.
Run it alone for a demo:  python tests/fake_ha.py 8123
"""

import asyncio
import json
import math
import sys

from aiohttp import web

PRO = "everything_presence_pro_aaaaaa"
OLD = "everything_presence_pro_bbbbbb"
RADAR = "den_aqara_spatial_multi_sensor_fp400_radar"
MM = 1 / 25.4  # the real system shows these millimetre sensors in inches


def device(id_, name, maker, model, area, identifiers=(), via=None, model_id=None, macs=(), **more):
    return {"id": id_, "name": name, "name_by_user": None, "manufacturer": maker, "model": model, "model_id": model_id,
            "area_id": area, "identifiers": [list(i) for i in identifiers], "connections": [list(m) for m in macs], "via_device_id": via, "parent_device_id": None, "entry_type": None, "disabled_by": None, **more}


DEVICES = [
    device("pro", "Everything Presence Pro aaaaaa", "EverythingSmartTechnology", "Everything Presence Pro", "living_room", macs=[("mac", "02:00:00:00:00:0a")]),
    device("old", "Everything Presence Pro bbbbbb", "EverythingSmartTechnology", "Everything Presence Pro", "living_room", macs=[("mac", "02:00:00:00:00:0b")]),
    device("fp300", "Presence Multi-Sensor FP300", "Aqara", "Presence Multi-Sensor FP300", "bedroom", [("matter", "a")], model_id="8197"),
    device("fp400", "Aqara Spatial Multi-Sensor FP400", "Aqara", "Spatial Multi-Sensor FP400", "den", [("matter", "b")], model_id="8201"),
    device("radar", "Aqara Spatial Multi-Sensor FP400 radar", "Aqara", "Spatial Multi-Sensor FP400", "den", [("aqara_fp400_matter", "7")], via="fp400"),
    device("ecobee", "Main Floor", "ecobee", "ecobee3", "kitchen", [("ecobee", "c")]),
    # The same sensors again through other integrations, and software with matching names: none of these is a sensor
    device("pro_router", "everything-presence-pro-aaaaaa", "Espressif", None, None, macs=[("mac", "02:00:00:00:00:0a")]),
    device("pro_bluetooth", "Everything Presence Pro aaaaaa (02:00:00:00:00:0C)", "Espressif Inc. (esphome)", "esp32dev", None, via="pro", macs=[("bluetooth", "02:00:00:00:00:0C")]),
    device("old_bluetooth", "Everything Presence Pro bbbbbb (02:00:00:00:00:0D)", "Espressif Inc. (esphome)", "esp32dev", None, via="old", macs=[("bluetooth", "02:00:00:00:00:0D")]),
    device("old_wired", "everything-presence-pro-bbbbbb", "", None, None, macs=[("mac", "02:00:00:00:00:0e")]),  # its Ethernet port has its own address
    device("leftover", "Everything Presence Pro", "EverythingSmartTechnology", "Everything Presence Pro", None, [("other", "x")]),
    device("configurator", "Everything Presence Zone Configurator", "EverythingSmartHome", "Home Assistant App", None, [("hassio", "zones")], entry_type="service"),
    device("download", "Aqara FP400 (Matter)", "RAR", "integration", None, [("hacs", "1")], entry_type="service"),
    device("eco_room", "Bedroom", "ecobee", "ecobee Room Sensor", "bedroom", [("ecobee", "e")]),
    device("meter", "Energy Monitor", "Example", "em", "garage", [("meter", "m")]),
    device("lamp", "Lamp", "Philips", "Hue", "kitchen", [("hue", "d")]),
]
AREAS = [{"area_id": a, "name": n, "floor_id": f} for a, n, f in [
    ("living_room", "TV Room", "lower"), ("kitchen", "Kitchen", "lower"), ("den", "Den", "lower"),
    ("bedroom", "Main Bedroom", "upper"), ("garage", "Garage", "garage")]]
FLOORS = [{"floor_id": "upper", "name": "Upper", "level": 2}, {"floor_id": "lower", "name": "Lower", "level": 1},
          {"floor_id": "garage", "name": "Garage", "level": 0}, {"floor_id": "roof", "name": "Roof", "level": 3}]


METER = {1: 564, 2: 0, 3: 4, 4: 0, 5: 352, 6: 408, 7: 855}
NAMES = {1: "Phase A", 7: "Phase B", 2: "Microwave", 3: "Kitchen lights", 4: "Oven", 5: "Furnace", 6: "Unlabeled"}
energy = lambda n: f"sensor.meter_channel_{n}_this_month_energy"  # noqa: E731
PREFS = {"energy_sources": [{"type": "grid", "flow_from": [{"stat_energy_from": energy(1)}, {"stat_energy_from": energy(7)}]}],
         "device_consumption": [{"stat_consumption": energy(n), "name": name, "included_in_stat": None if n in (1, 7) else energy(7)} for n, name in NAMES.items()]
         + [{"stat_consumption": "sensor.x", "stat_rate": "sensor.extra_meter_channel_4_power_other_phase", "name": "Oven, phase B", "included_in_stat": energy(1)}]}


class FakeHome:
    def __init__(self):
        self.entities, self.states, self.sockets, self.calls = [], {}, {}, []
        self.asked = []
        self.build()

    def add(self, dev, entity_id, state=None, platform="esphome", unique=None, name=None, off=False, **attributes):
        self.entities.append({"entity_id": entity_id, "device_id": dev, "platform": platform, "unique_id": unique or f"{dev}-{entity_id}",
                              "original_name": name, "disabled_by": "integration" if off else None, "hidden_by": None})
        if not off:
            self.states[entity_id] = {"state": state, "attributes": attributes}

    def build(self):
        for dev, p, dead in (("pro", PRO, False), ("old", OLD, True)):
            val = lambda v: "unavailable" if dead else v  # noqa: E731
            for key in ("occupancy", "mmwave_presence", "tracking_presence", "static_presence"):
                self.add(dev, f"binary_sensor.{p}_{key}", val("on"), device_class="occupancy")
            for n in range(1, 5):
                self.add(dev, f"binary_sensor.{p}_zone_{n}_presence", val("off"), device_class="occupancy")
            for n in (1, 2, 3):
                for axis in "xy":
                    self.add(dev, f"sensor.{p}_target_{n}_{axis}", val("0.0"), unit_of_measurement="in", device_class="distance")
                self.add(dev, f"sensor.{p}_target_{n}_distance", val("0.0"), unit_of_measurement="in")
            self.add(dev, f"number.{p}_tracking_sensor_angle", val("1.0"), unit_of_measurement="º")
            self.add(dev, f"number.{p}_tracking_detection_range", val("600"), unit_of_measurement="cm")
            self.add(dev, f"number.{p}_static_presence_max_range", val("6.0"), unit_of_measurement="m")
        self.add("pro", f"text.living_room_{PRO}_polygon_zone_1", "-2100:1600;-1000:1600;-1000:300;-2100:300")
        for key in ("polygon_zone_2", "polygon_exclusion_1", "polygon_entry_1"):
            self.add("pro", f"text.living_room_{PRO}_{key}", "unknown")
        for corner in ("start_x", "start_y", "end_x", "end_y"):
            self.add("old", f"number.{OLD}_zone_1_{corner}", "unavailable", unit_of_measurement="mm")
        self.add("fp300", "binary_sensor.presence_multi_sensor_fp300_occupancy", "off", "matter", device_class="occupancy")
        self.add("fp300", "number.presence_multi_sensor_fp300_hold_time", "10", "matter")
        self.add("fp400", "binary_sensor.aqara_spatial_multi_sensor_fp400_occupancy", "on", "matter", device_class="occupancy")
        m = "aqara_fp400_matter"
        self.add("radar", f"sensor.{RADAR}_tracked_people", "0", m, f"{m}_7_targets", targets=[], live_tracking=True, human_count=1)
        self.add("radar", f"sensor.{RADAR}_zones", "1", m, f"{m}_7_zones",
                 zones=[{"id": 1, "name": "Sofa", "type": 0, "cells": [[4, 5], [4, 6], [5, 5], [5, 6]]}], software_zones=[])
        self.add("radar", f"sensor.{RADAR}_regions", "1", m, f"{m}_7_regions",
                 regions={"entry_exit": [], "interference": [], "monitoring": [[r, c] for r in range(20) for c in range(16)]})
        self.add("radar", f"sensor.{RADAR}_human_count", "1", m, f"{m}_7_human_count")
        self.add("radar", f"switch.{RADAR}_live_tracking", "on", m, f"{m}_7_live_tracking")
        self.add("radar", f"select.{RADAR}_install_mode", "side_mount", m, f"{m}_7_install_mode")
        self.add("radar", f"select.{RADAR}_side_install_position", "wall", m, f"{m}_7_side_install_position")
        self.add("radar", f"sensor.{RADAR}_install_angle", "0", m, f"{m}_7_install_angle")
        for n in (1, 2, 3):
            for axis in "xy":
                self.add("radar", f"sensor.aqara_spatial_multi_sensor_fp400_radar_target_{n}_{axis}", platform=m, unique=f"{m}_7_target_{n}_{axis}", off=True)
        self.add("ecobee", "binary_sensor.main_floor_occupancy", "on", "ecobee", device_class="occupancy")
        self.add("pro_router", "device_tracker.everything_presence_pro_aaaaaa", "home", "router")
        self.add("old_wired", "device_tracker.everything_presence_pro_bbbbbb_2", "not_home", "unifi")
        self.add("old_wired", "sensor.everything_presence_pro_bbbbbb_link_speed", "unavailable", "unifi")
        self.add("configurator", "update.everything_presence_zone_configurator_update", "off", "hassio")
        self.add("configurator", "binary_sensor.everything_presence_zone_configurator_running", "on", "hassio", device_class="running")
        self.add("download", "update.aqara_fp400_matter_update", "off", "hacs")
        self.add("eco_room", "binary_sensor.bedroom_occupancy", "off", "ecobee", device_class="occupancy")
        self.add("lamp", "light.lamp", "on", "hue")
        # An energy monitor as the Refoss one: a channel per circuit, generic names, two of them on the mains
        for n, watts in METER.items():
            self.add("meter", f"sensor.meter_channel_{n}_power", str(watts), "meter", name=f"channel {n}", unit_of_measurement="W", device_class="power", friendly_name=f"Energy Monitor channel_{n} power")
        self.add(None, "sensor.extra_meter_channel_4_power_other_phase", "0", "template", unit_of_measurement="kW", friendly_name="Oven other phase")

    async def set(self, entity_id, state, **attributes):
        entry = self.states[entity_id]
        diff = {"s": str(state)}
        if attributes:
            diff["a"] = attributes
        entry["state"] = str(state)
        entry["attributes"] = {**entry["attributes"], **attributes}
        for ws, subs in list(self.sockets.items()):
            for number, wanted in subs.items():
                if entity_id in wanted and not ws.closed:
                    await ws.send_json({"id": number, "type": "event", "event": {"c": {entity_id: {"+": diff}}}})

    async def handler(self, request):
        ws = web.WebSocketResponse(max_msg_size=0)
        await ws.prepare(request)
        await ws.send_json({"type": "auth_required"})
        if (await ws.receive_json()).get("access_token") != "secret":
            await ws.send_json({"type": "auth_invalid"})
            return ws
        await ws.send_json({"type": "auth_ok"})
        self.sockets[ws] = {}
        async for message in ws:
            msg = message.json()
            kind, result = msg["type"], None
            if kind == "get_config":
                result = {"unit_system": {"length": "mi"}}
            elif kind == "get_states":
                result = [{"entity_id": k, **v} for k, v in self.states.items()]
            elif kind.endswith("/list"):
                result = {"device": DEVICES, "entity": self.entities, "area": AREAS, "floor": FLOORS}[kind.split("/")[1].split("_")[0]]
            elif kind == "call_service":
                self.calls.append((msg["domain"], msg["service"], msg["target"]["entity_id"]))
                await self.set(msg["target"]["entity_id"], "on" if msg["service"] == "turn_on" else "off")
            elif kind == "recorder/statistics_during_period":
                self.asked.append(msg["statistic_ids"])
                w = float(self.states[msg["statistic_ids"][0]]["state"])
                result = {msg["statistic_ids"][0]: [{"start": 1.79e12 + d * 864e5, "mean": w / 2, "max": w} for d in range(30)]}
            elif kind == "energy/get_prefs":
                result = PREFS
            elif kind == "unsubscribe_events":
                self.sockets[ws].pop(msg["subscription"], None)
            await ws.send_json({"id": msg["id"], "type": "result", "success": True, "result": result})
            if kind == "subscribe_entities":
                self.sockets[ws][msg["id"]] = set(msg["entity_ids"])
                await ws.send_json({"id": msg["id"], "type": "event", "event": {
                    "a": {e: {"s": self.states[e]["state"], "a": self.states[e]["attributes"]} for e in msg["entity_ids"] if e in self.states}}})
        self.sockets.pop(ws, None)
        return ws

    async def walk(self):
        t = 0.0
        while True:
            await asyncio.sleep(0.15)
            t += 0.15
            x, y = 1400 * math.cos(t / 3), 2600 + 1200 * math.sin(t / 3)
            await self.set(f"sensor.{PRO}_target_1_x", round(x * MM, 2))
            await self.set(f"sensor.{PRO}_target_1_y", round(y * MM, 2))
            await self.set(f"sensor.{RADAR}_tracked_people", 1, targets=[
                {"id": 3, "x": round(150 * math.sin(t / 2)), "y": round(260 + 120 * math.cos(t / 4)), "activity": "active", "type": "person"},
                {"id": 4, "x": -250, "y": 180, "activity": "still", "type": "fan"}])
            await self.set("binary_sensor.presence_multi_sensor_fp300_occupancy", "on" if int(t / 6) % 2 else "off")

    def app(self, walking=False):
        app = web.Application()
        app.router.add_get("/ws", self.handler)
        if walking:
            async def background(_app):
                task = asyncio.create_task(self.walk())
                yield
                task.cancel()
            app.cleanup_ctx.append(background)
        return app


if __name__ == "__main__":
    web.run_app(FakeHome().app(walking=True), host="127.0.0.1", port=int(sys.argv[1]))
