import asyncio
import json
import sys
from pathlib import Path

import pytest
from aiohttp.test_utils import TestClient, TestServer

sys.path[:0] = [str(Path(__file__).parent), str(Path(__file__).parent.parent / "presence_map")]
from app import adapters  # noqa: E402
from app.server import App  # noqa: E402
from app.store import Conflict, Store, check  # noqa: E402
from fake_ha import AREAS, DEVICES, MM, PRO, RADAR, FakeHome, device  # noqa: E402


def found(home):
    states = {k: {"s": v["state"], "a": v["attributes"]} for k, v in home.states.items()}
    return {s["id"]: s for s in adapters.discover(DEVICES, home.entities, AREAS, states)}, states


def test_finds_each_sensor_once():
    specs, _ = found(FakeHome())
    assert {i: s["product"] for i, s in specs.items()} == {
        "pro": "epp", "old": "epp", "fp300": "fp300", "radar": "fp400", "ecobee": "presence", "eco_room": "ecobee"}
    assert specs["radar"]["tracks"] and specs["pro"]["tracks"] and not specs["fp300"]["tracks"]
    assert specs["radar"]["refs"]["presence"] == "binary_sensor.aqara_spatial_multi_sensor_fp400_occupancy"
    assert specs["pro"]["refs"]["presence"] == f"binary_sensor.{PRO}_occupancy"
    assert specs["pro"]["area"] == "TV Room"


def test_other_entries_of_a_sensor_lend_to_it():
    specs, _ = found(FakeHome())
    assert set(specs["pro"]["aliases"]) == {"pro_router", "pro_bluetooth"} and specs["radar"]["aliases"] == ["fp400"]
    assert specs["radar"]["name"] == "Aqara Spatial Multi-Sensor FP400" and specs["old"]["aliases"] == ["old_bluetooth"]


def test_a_sensor_split_into_parts_is_one_sensor():
    home = FakeHome()
    devices = [*DEVICES, device("part", "Tracking", None, None, None, parent_device_id="pro")]
    for entity in home.entities:
        if entity["device_id"] == "pro" and "_target_" in entity["entity_id"]:
            entity["device_id"] = "part"
    states = {k: {"s": v["state"], "a": v["attributes"]} for k, v in home.states.items()}
    pros = [s for s in adapters.discover(devices, home.entities, AREAS, states) if s["product"] == "epp"]
    assert len(pros) == 2 and all(s["tracks"] and s["refs"]["presence"] for s in pros)


def test_pro_target_in_inches_lands_in_its_millimetre_zone():
    """The real reading: target at -47.7165, 44.2520 in, while polygon zone 1 (in mm) was occupied."""
    home = FakeHome()
    home.states[f"sensor.{PRO}_target_1_x"]["state"] = "-47.7165"
    home.states[f"sensor.{PRO}_target_1_y"]["state"] = "44.2520"
    home.states[f"binary_sensor.{PRO}_zone_1_presence"]["state"] = "on"
    specs, states = found(home)
    live = adapters.snapshot(specs["pro"], states)
    (target,), (zone,) = live["targets"], live["zones"]
    assert target["f"] == pytest.approx(112.4, abs=0.1) and target["r"] == pytest.approx(121.2, abs=0.1)
    fs, rs = zip(*zone["polys"][0])
    assert min(fs) < target["f"] < max(fs) and min(rs) < target["r"] < max(rs)
    assert zone["on"] is True and live["angle"] == 1.0 and live["range"] == 600


def test_offline_pro_is_offline_and_empty():
    specs, states = found(FakeHome())
    live = adapters.snapshot(specs["old"], states)
    assert not live["online"] and not live["present"] and live["targets"] == [] and live["zones"] == []


def fp400(**changes):
    home = FakeHome()
    home.states[f"sensor.{RADAR}_tracked_people"]["attributes"]["targets"] = changes.pop("targets", [])
    for key, value in changes.items():
        home.states[f"select.{RADAR}_{key}"]["state"] = value
    specs, states = found(home)
    return adapters.snapshot(specs["radar"], states)


def test_fp400_target_and_zone_share_a_frame():
    # x=130, y=230 is row 4, column 5 by the integration's own formula: inside zone 1
    live = fp400(targets=[{"id": 3, "x": 130, "y": 230, "type": "person", "activity": "active"}])
    target = live["targets"][0]
    assert (target["f"], target["r"]) == (230, 130)
    fs, rs = zip(*[p for poly in live["zones"][0]["polys"] for p in poly])
    assert (min(fs), max(fs), min(rs), max(rs)) == (200, 300, 50, 150)
    assert [z["id"] for z in live["zones"]] == ["zone:1"], "a full-grid monitoring region is not worth drawing"


def test_fp400_mounts():
    assert fp400(side_install_position="left_corner", targets=[{"id": 1, "x": 400, "y": 0}])["targets"][0]["r"] == 0
    live = fp400(install_mode="top_mount", targets=[{"id": 1, "x": 50, "y": -120}])
    assert live["mount"] == "ceiling" and live["targets"][0]["f"] == -120


def test_fp400_zigbee_text_positions():
    got = adapters.parse_target_list({"s": "1:-25:82;4:-160:260", "a": {}})
    assert [(t["id"], t["x"], t["y"]) for t in got] == [("1", -25, 82), ("4", -160, 260)]
    assert adapters.parse_target_list({"s": "none", "a": {}}) == []
    assert adapters.parse_target_list({"s": '[{"id":1,"x":5,"y":6}]', "a": {}})[0]["y"] == 6


def test_each_radar_keeps_its_own_range():
    home = FakeHome()
    home.states[f"number.{PRO}_static_presence_max_range"]["state"] = "7.5"
    specs, states = found(home)
    live = adapters.snapshot(specs["pro"], states)
    assert (live["range"], live["static_range"]) == (600, 750)


def test_renamed_entities_are_still_recognised():
    home = FakeHome()
    for entity in home.entities:
        if entity["unique_id"].endswith("_7_targets"):
            home.states["sensor.renamed"] = home.states.pop(entity["entity_id"])
            entity["entity_id"] = "sensor.renamed"
    specs, _ = found(home)
    assert specs["radar"]["refs"]["targets"] == "sensor.renamed"


def layout(name="Ground"):
    return {"floors": [{"id": "a", "name": name, "rooms": [{"id": "r", "name": "Den", "points": [[0, 0], [400, 0], [400, 300]]}],
                        "doors": [], "furniture": [], "zones": [], "sensors": []}]}


def test_store_keeps_good_maps_and_refuses_bad_ones(tmp_path):
    store = Store(tmp_path / "layout.json")
    assert store.save(layout(), 0) == 1
    with pytest.raises(Conflict):
        store.save(layout("Other"), 0)
    broken = layout()
    broken["floors"][0]["rooms"][0]["points"][0] = [0, float("nan")]
    with pytest.raises(ValueError):
        store.save(broken, 1)
    assert Store(tmp_path / "layout.json").layout["floors"][0]["name"] == "Ground"
    (tmp_path / "layout.json").write_text("{half")
    assert Store(tmp_path / "layout.json").layout["revision"] == 0
    assert (tmp_path / "layout.damaged.json").read_text() == "{half"
    with pytest.raises(ValueError):
        check({"floors": []})
    assert check(layout())["floors"][0]["planned"] == [], "older maps have no plan yet"


async def until(ws, test):
    while True:
        message = await ws.receive_json(timeout=5)
        if test(message):
            return message


def test_live_stream_end_to_end(tmp_path):
    async def scenario():
        home = FakeHome()
        async with TestServer(home.app()) as ha:
            app = App(str(ha.make_url("/ws")).replace("http", "ws"), "secret", tmp_path, {"127.0.0.1"})
            async with TestClient(TestServer(app.web_app())) as client:
                assert "Presence Map" in await (await client.get("/")).text()
                ws = await client.ws_connect("/ws")
                first = await until(ws, lambda m: m["type"] == "sensors" and m["connected"])
                assert first["imperial"] and len(first["sensors"]) == 6 and "refs" not in first["sensors"][0]

                await home.set(f"sensor.{PRO}_target_1_x", 1000 * MM)
                await home.set(f"sensor.{PRO}_target_1_y", 2000 * MM)
                moved = await until(ws, lambda m: m["type"] == "live" and m["live"][0]["targets"] and m["live"][0]["targets"][0]["f"])
                assert moved["live"][0]["targets"][0]["f"] == pytest.approx(200) and moved["live"][0]["targets"][0]["r"] == pytest.approx(-100)

                assert home.calls == [], "watching must never change Home Assistant"
                assert (await client.post("/api/live_tracking", json={"id": "fp300", "on": True})).status == 400
                assert (await client.post("/api/live_tracking", json={"id": "radar", "on": False})).status == 200
                assert home.calls == [("switch", "turn_off", f"switch.{RADAR}_live_tracking")]

                assert (await client.put("/api/layout", json={"base": 0, "layout": layout()})).status == 200
                assert (await client.put("/api/layout", json={"base": 0, "layout": layout()})).status == 409
                assert (await client.put("/api/layout", data="{")).status == 400

                for socket in list(home.sockets):
                    await socket.close()
                await until(ws, lambda m: m["type"] == "sensors" and not m["connected"])
                await until(ws, lambda m: m["type"] == "sensors" and m["connected"])

    asyncio.run(asyncio.wait_for(scenario(), 40))


def test_only_the_ingress_gateway_gets_in(tmp_path):
    async def scenario():
        app = App("ws://127.0.0.1:1/ws", "x", tmp_path, {"172.30.32.2"})
        async with TestClient(TestServer(app.web_app())) as client:
            assert (await client.get("/")).status == 403
            assert (await client.get("/api/layout")).status == 403
            assert (await client.get("/health")).status == 200

    asyncio.run(scenario())


def test_fixture_is_plain_json():
    json.dumps(FakeHome().states)
