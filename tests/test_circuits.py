import asyncio

import pytest
from aiohttp.test_utils import TestClient, TestServer
from test_presence_map import until

from app.adapters import power_sensors
from app.circuits import check, suggest, summarise
from app.server import App
from fake_ha import DEVICES, PREFS, FakeHome


def sensors(home):
    return power_sensors({k: {"s": v["state"], "a": v["attributes"]} for k, v in home.states.items()}, home.entities, DEVICES)


def test_names_come_from_the_energy_dashboard():
    found = suggest(sensors(FakeHome()), PREFS)
    assert [m["name"] for m in found["mains"]] == ["Phase A", "Phase B"]
    assert [c["name"] for c in found["circuits"]] == ["Microwave", "Kitchen lights", "Oven", "Furnace", "Unlabeled"], "not the helper for the oven's other phase"
    assert found["circuits"][0]["entities"] == ["sensor.meter_channel_2_power"]
    assert suggest([], {}) == {"circuits": [], "mains": []}


def test_no_statistics_is_no_answer():
    assert summarise([]) is None and summarise([{"start": 1, "mean": None, "max": None}]) is None


def test_channel_1_is_not_channel_10():
    many = [{"id": f"sensor.m_channel_{n}_power", "name": str(n)} for n in (1, 10)]
    prefs = {"device_consumption": [{"stat_consumption": f"sensor.m_channel_{n}_energy", "name": f"c{n}"} for n in (10, 1)]}
    assert {c["name"]: c["entities"][0] for c in suggest(many, prefs)["circuits"]} == {"c1": "sensor.m_channel_1_power", "c10": "sensor.m_channel_10_power"}


def test_refuses_what_it_could_not_read_back():
    for bad in (None, {}, {"meter": {"circuits": [{"id": 1}], "mains": []}, "points": [], "results": {}}, {"meter": {"circuits": [], "mains": []}, "points": [{}], "results": {}}):
        with pytest.raises(ValueError):
            check(bad)


def test_list_and_readings_end_to_end(tmp_path):
    async def scenario():
        home = FakeHome()
        async with TestServer(home.app()) as ha:
            app = App(str(ha.make_url("/ws")).replace("http", "ws"), "secret", tmp_path, {"127.0.0.1"})
            follows = lambda: [w for subs in home.sockets.values() for w in subs.values() if "sensor.meter_channel_2_power" in w]  # noqa: E731
            async with TestClient(TestServer(app.web_app())) as client:
                await until(await client.ws_connect("/ws"), lambda m: m["type"] == "sensors" and m["connected"])
                names = await (await client.get("/api/circuits/names")).json()
                data = {"meter": {k: [{"id": f"{k}{i}", **c} for i, c in enumerate(v)] for k, v in names.items()}, "points": [], "results": {"L01": {"circuit": "circuits0"}}}
                assert (await client.put("/api/circuits", json={"base": 0, "data": data})).status == 200
                assert (await client.put("/api/circuits", json={"base": 0, "data": data})).status == 409
                assert (await client.put("/api/circuits", json={"base": 1, "data": {}})).status == 400
                await asyncio.sleep(0.3)
                assert follows() == [], "nothing is followed until somebody is testing"

                live = await client.ws_connect("/ws/circuits")
                await until(live, lambda m: m.get("w", {}).get("sensor.meter_channel_2_power") == 0)
                await home.set("sensor.meter_channel_2_power", 1480)
                await until(live, lambda m: m.get("w", {}).get("sensor.meter_channel_2_power") == 1480)
                await home.set("sensor.meter_channel_2_power", "unavailable")
                await until(live, lambda m: m.get("w", {"sensor.meter_channel_2_power": 0}).get("sensor.meter_channel_2_power", 0) is None)

                await home.set("sensor.meter_channel_2_power", 7)
                for socket in list(home.sockets):
                    await socket.close()
                await until(live, lambda m: m.get("w", {}).get("sensor.meter_channel_2_power") == 7)
                assert len(follows()) == 1, "one subscription after a reconnect"

                used = await (await client.get("/api/circuits/use")).json()
                assert used["complete"] and used["use"]["sensor.meter_channel_6_power"] == {"days": 30, "since": 1.79e9, "mean": 204, "max": 408, "used": 30}
                assert used["use"]["sensor.meter_channel_2_power"]["used"] == 0
                await client.get("/api/circuits/use")
                assert len(home.asked) == 5 and all(len(a) == 1 for a in home.asked), "one sensor at a time, and not again right away"

                await live.close()
                for _ in range(40):
                    await asyncio.sleep(0.1)
                    if not follows():
                        break
                assert follows() == [] and home.calls == []
        again = App("ws://x", "", tmp_path, None)
        assert again.circuits.data["revision"] == 1 and again.circuits.data["results"] == data["results"]

    asyncio.run(asyncio.wait_for(scenario(), 40))
