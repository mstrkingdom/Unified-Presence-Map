"""Home Assistant websocket connection: registries, live states and one switch."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from typing import Any

import aiohttp

from .adapters import discover, power_sensors, snapshot, watched

LOG = logging.getLogger("presence_map.ha")
REGISTRY_EVENTS = ("device_registry_updated", "entity_registry_updated", "area_registry_updated",
                   "floor_registry_updated")


class HomeAssistant:
    """Keeps the list of sensors and their live values up to date, and reconnects by itself."""

    def __init__(self, url: str, token: str, on_sensors: Callable[[], None], on_live: Callable[[str], None]) -> None:
        self.url, self.token = url, token
        self.on_sensors, self.on_live = on_sensors, on_live
        self.specs: dict[str, dict] = {}
        self.states: dict[str, dict] = {}
        self.areas: list[dict] = []
        self.floors: list[dict] = []
        self.imperial = False
        self.connected = False
        self.error: str | None = "Connecting to Home Assistant"
        self._by_entity: dict[str, set[str]] = {}
        self._ws: aiohttp.ClientWebSocketResponse | None = None
        self._next_id = 0
        self._waiting: dict[int, asyncio.Future] = {}
        self._entity_sub: int | None = None
        self._rescan = asyncio.Event()
        self.power: list[dict] = []  # everything that reports watts
        self._watchers: dict[int, Callable[[dict], None]] = {}
        self._ended: set[int] = set()  # a last event can still arrive after a watch ends

    def live(self, sensor_id: str) -> dict:
        return snapshot(self.specs[sensor_id], self.states)

    async def run(self) -> None:
        delay = 1
        async with aiohttp.ClientSession() as session:
            while True:
                try:
                    await self._session(session)
                    delay = 1
                except (aiohttp.ClientError, OSError, asyncio.TimeoutError, ConnectionError) as err:
                    self.error = f"Lost Home Assistant: {err or type(err).__name__}"
                    LOG.warning(self.error)
                except PermissionError as err:
                    self.error = str(err)
                    LOG.error(self.error)
                finally:
                    was, self.connected, self._ws = self.connected, False, None
                    for future in self._waiting.values():
                        if not future.done():
                            future.set_exception(ConnectionError("Home Assistant connection closed"))
                    self._waiting.clear()
                    self._watchers.clear()
                    self._ended.clear()
                    if was:
                        delay = 1
                    self.on_sensors()
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)

    async def _session(self, session: aiohttp.ClientSession) -> None:
        async with session.ws_connect(self.url, heartbeat=30, max_msg_size=0) as ws:
            hello = await ws.receive_json(timeout=15)
            if hello.get("type") == "auth_required":
                await ws.send_json({"type": "auth", "access_token": self.token})
                reply = await ws.receive_json(timeout=15)
                if reply.get("type") != "auth_ok":
                    raise PermissionError("Home Assistant refused the access token")
            self._ws, self._entity_sub = ws, None
            setup = asyncio.create_task(self._setup())
            try:
                async for message in ws:
                    if message.type is not aiohttp.WSMsgType.TEXT:
                        break
                    data = message.json()
                    for item in data if isinstance(data, list) else [data]:
                        self._receive(item)
                    if setup.done() and setup.exception():
                        raise ConnectionError(str(setup.exception()))
            finally:
                setup.cancel()
        raise ConnectionError("connection closed")

    async def command(self, type_: str, **data: Any) -> Any:
        if self._ws is None:
            raise ConnectionError("Not connected to Home Assistant")
        self._next_id += 1
        number, future = self._next_id, asyncio.get_running_loop().create_future()
        self._waiting[number] = future
        await self._ws.send_json({"id": number, "type": type_, **data})
        return await asyncio.wait_for(future, 30)

    @property
    def connection(self) -> object | None:
        """The current connection once it is ready; a different object after every reconnect."""
        return self._ws if self.connected else None

    async def watch(self, entity_ids: list[str], on_event: Callable[[dict], None]) -> int:
        """Follow some entities; Home Assistant then sends their changes by itself."""
        number = self._next_id + 1
        self._watchers[number] = on_event  # events can arrive right behind the result
        try:
            await self.command("subscribe_entities", entity_ids=entity_ids)
        except BaseException:
            self._watchers.pop(number, None)
            self._ended.add(number)
            raise
        return number

    async def unwatch(self, number: int) -> None:
        self._watchers.pop(number, None)
        self._ended.add(number)
        await self.command("unsubscribe_events", subscription=number)

    def _receive(self, item: dict) -> None:
        if item.get("type") == "result":
            future = self._waiting.pop(item["id"], None)
            if future and not future.done():
                if item.get("success"):
                    future.set_result(item.get("result"))
                else:
                    future.set_exception(RuntimeError((item.get("error") or {}).get("message", "command failed")))
        elif item.get("type") == "event":
            if item.get("id") == self._entity_sub:
                self._entities(item["event"])
            elif item.get("id") in self._watchers:
                self._watchers[item["id"]](item["event"])
            elif item.get("id") not in self._ended:
                self._rescan.set()

    async def _setup(self) -> None:
        config = await self.command("get_config")
        self.imperial = (config.get("unit_system") or {}).get("length") in ("mi", "ft")
        for event in REGISTRY_EVENTS:
            await self.command("subscribe_events", event_type=event)
        while True:
            self._rescan.clear()
            await self._scan()
            try:
                # Look again now and then: a sensor can come online long after Home Assistant started
                await asyncio.wait_for(self._rescan.wait(), 300)
                await asyncio.sleep(10)  # registries change in bursts, above all while Home Assistant starts
            except asyncio.TimeoutError:
                pass

    async def _scan(self) -> None:
        # One at a time: each is a list the Home Assistant page also loads, but there is no hurry
        devices = await self.command("config/device_registry/list")
        entities = await self.command("config/entity_registry/list")
        areas = await self.command("config/area_registry/list")
        floors = await self.command("config/floor_registry/list")
        states = await self.command("get_states")
        now = {s["entity_id"]: {"s": s["state"], "a": s.get("attributes") or {}} for s in states}
        specs = {s["id"]: s for s in discover(devices, entities, areas, now)}
        wanted = set().union(*(watched(s) for s in specs.values())) if specs else set()
        by_entity: dict[str, set[str]] = {}
        for spec in specs.values():
            for entity_id in watched(spec):
                by_entity.setdefault(entity_id, set()).add(spec["id"])
        changed = wanted != set(self._by_entity) or not self.connected or self._entity_sub is None
        self.areas = [{"id": a["area_id"], "name": a["name"], "floor": a.get("floor_id")} for a in areas]
        self.floors = [{"id": f["floor_id"], "name": f["name"], "level": f.get("level")} for f in floors]
        self.specs, self._by_entity = specs, by_entity
        if changed:
            old = self._entity_sub
            self.states = {k: v for k, v in now.items() if k in wanted}
            if wanted:
                self._entity_sub = self._next_id + 1  # events can arrive right behind the result
                await self.command("subscribe_entities", entity_ids=sorted(wanted))
            else:
                self._entity_sub = None
            if old is not None:
                await self.command("unsubscribe_events", subscription=old)
        self.power = power_sensors(now, entities, devices)
        self.connected, self.error = True, None
        LOG.info("%d presence sensors, watching %d entities", len(specs), len(wanted))
        self.on_sensors()

    def _entities(self, event: dict) -> None:
        touched: set[str] = set()
        for entity_id, state in (event.get("a") or {}).items():
            self.states[entity_id] = {"s": state.get("s"), "a": state.get("a") or {}}
            touched |= self._by_entity.get(entity_id, set())
        for entity_id, diff in (event.get("c") or {}).items():
            old = self.states.get(entity_id, {"s": None, "a": {}})
            attributes = {**old["a"], **((diff.get("+") or {}).get("a") or {})}
            for key in (diff.get("-") or {}).get("a") or []:
                attributes.pop(key, None)
            self.states[entity_id] = {"s": (diff.get("+") or {}).get("s", old["s"]), "a": attributes}
            touched |= self._by_entity.get(entity_id, set())
        for entity_id in event.get("r") or []:
            self.states.pop(entity_id, None)
            touched |= self._by_entity.get(entity_id, set())
        for sensor_id in touched:
            self.on_live(sensor_id)

    async def set_live_tracking(self, sensor_id: str, on: bool) -> None:
        """The only thing this app ever changes in Home Assistant, and only when the user presses the button."""
        entity_id = self.specs[sensor_id]["refs"].get("live_tracking")
        if not entity_id:
            raise ValueError("This sensor has no live tracking switch")
        await self.command("call_service", domain="switch", service="turn_on" if on else "turn_off",
                           target={"entity_id": entity_id})
