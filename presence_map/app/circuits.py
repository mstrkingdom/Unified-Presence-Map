"""Which breaker feeds what: the saved list, and the energy monitor's live readings while someone is testing."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from aiohttp import WSMsgType, web

from .adapters import WATTS
from .ha import HomeAssistant

LOG = logging.getLogger("presence_map.circuits")
EMPTY = {"revision": 0, "meter": {"circuits": [], "mains": []}, "points": [], "results": {}}
USE_DAYS, IN_USE = 90, 30  # how far back to look at a breaker's use, and the watts that count as something being on
MOST = 100  # sensors to follow at once; a full panel with both mains is well under this


def suggest(sensors: list[dict], prefs: dict) -> dict:
    """The breakers and mains of the energy monitor, as far as Home Assistant's Energy dashboard names them."""
    def watts_of(entry: dict) -> str | None:
        if any(s["id"] == entry.get("stat_rate") for s in sensors):
            return entry["stat_rate"]
        energy = entry.get("stat_consumption") or ""
        # "..._channel_3_power" goes with "..._channel_3_this_month_energy"
        stems = [s["id"] for s in sensors if s["id"].endswith("_power") and energy.startswith(s["id"].removesuffix("power"))]
        return max(stems, key=len, default=None)

    entries = [e for e in prefs.get("device_consumption") or [] if isinstance(e, dict)]
    parents = {e.get("included_in_stat") for e in entries}
    grid = {f.get("stat_energy_from") for s in prefs.get("energy_sources") or [] if s.get("type") == "grid"
            for f in [s, *(s.get("flow_from") or [])]}
    found: dict[str, dict] = {}
    for entry in entries:
        sensor = watts_of(entry)
        if sensor and sensor not in found:
            found[sensor] = {"name": entry.get("name") or next(s["name"] for s in sensors if s["id"] == sensor), "entities": [sensor],
                             "main": entry.get("stat_consumption") in parents | grid}
    # A helper that recalculates one of the others (its name contains the other's) would answer to the same breaker
    short = lambda e: e.split(".", 1)[-1]  # noqa: E731
    kept = [v for k, v in found.items() if not any(o != k and short(o) in short(k) for o in found)]
    pick = lambda main: [{"name": v["name"], "entities": v["entities"]} for v in kept if v["main"] is main]  # noqa: E731
    return {"circuits": pick(False), "mains": pick(True)}


def summarise(rows: list[dict]) -> dict | None:
    """The average and highest watts over some days, and on how many of them anything was on."""
    days = [r for r in rows if isinstance(r.get("mean"), (int, float)) and isinstance(r.get("max"), (int, float))]
    if not days:
        return None
    start = days[0]["start"]
    return {"days": len(days), "since": start if isinstance(start, str) else start / 1000, "mean": round(sum(r["mean"] for r in days) / len(days), 1),
            "max": round(max(r["max"] for r in days), 1), "used": sum(r["max"] >= IN_USE for r in days)}


def check(data: object) -> dict:
    """Refuse what the page could not read back, so a bad save never replaces a good list."""
    def need(ok: object, text: str) -> None:
        if not ok:
            raise ValueError(text)

    need(isinstance(data, dict), "This is not a circuit list")
    meter, points, results = data.get("meter"), data.get("points"), data.get("results")
    need(isinstance(meter, dict) and all(isinstance(meter.get(k), list) and len(meter[k]) <= 200 for k in ("circuits", "mains")), "The breakers are not a usable list")
    ids = lambda x: isinstance(x, list) and all(isinstance(i, str) for i in x)  # noqa: E731
    for circuit in meter["circuits"] + meter["mains"]:
        need(isinstance(circuit, dict) and isinstance(circuit.get("id"), str) and isinstance(circuit.get("name"), str)
             and ids(circuit.get("entities")), "A breaker needs an id, a name and its sensors")
    need(isinstance(points, list) and len(points) <= 2000
         and all(isinstance(p, dict) and isinstance(p.get("id"), str) and isinstance(p.get("name"), str) for p in points), "Something to test has no name")
    need(isinstance(results, dict) and len(results) <= 4000 and all(isinstance(r, dict) for r in results.values()), "The results are not usable")
    return {"meter": meter, "points": points, "results": results}


class Circuits:
    def __init__(self, ha: HomeAssistant, path: Path) -> None:
        self.ha, self.path = ha, path
        self.data = json.loads(json.dumps(EMPTY))
        if path.exists():
            try:
                saved = json.loads(path.read_text("utf-8"))
                self.data = {"revision": int(saved["revision"]), **check(saved)}
            except (ValueError, KeyError, TypeError):
                os.replace(path, path.with_suffix(".damaged.json"))
        self.clients: set[web.WebSocketResponse] = set()
        self.watts: dict[str, float | None] = {}
        self._stream: tuple | None = None  # the connection, its subscription and what it follows
        self._wake = asyncio.Event()
        self._outbox: dict[str, float | None] = {}
        self._use: tuple[float, list[str], dict] | None = None
        self._use_lock = asyncio.Lock()

    def routes(self, app: web.Application) -> None:
        app.router.add_get("/api/circuits", self.get)
        app.router.add_put("/api/circuits", self.put)
        app.router.add_get("/api/circuits/names", self.names)
        app.router.add_get("/api/circuits/use", self.use)
        app.router.add_get("/ws/circuits", self.socket)
        app.cleanup_ctx.append(self.background)

    # --- the saved list ---

    async def get(self, _request: web.Request) -> web.Response:
        return web.json_response({"data": self.data, "sensors": self.ha.power})

    async def put(self, request: web.Request) -> web.Response:
        try:
            body = await request.json()
            data = check(body.get("data"))
        except (ValueError, AttributeError) as err:
            return web.json_response({"error": str(err)}, status=400)
        if body.get("base") != self.data["revision"]:
            return web.json_response({"error": "The list was changed on another screen."}, status=409)
        new = {"revision": self.data["revision"] + 1, **data}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(new), "utf-8")
        os.replace(temporary, self.path)
        self.data = new
        self._wake.set()
        await self._send({"revision": new["revision"]})
        return web.json_response({"revision": new["revision"]})

    async def names(self, _request: web.Request) -> web.Response:
        """The names given to circuits on Home Assistant's Energy dashboard: one small question, asked during setup."""
        try:
            prefs = await self.ha.command("energy/get_prefs")
        except (ConnectionError, RuntimeError, asyncio.TimeoutError):
            prefs = None  # no Energy dashboard; the sensors' own names will do
        return web.json_response(suggest(self.ha.power, prefs or {}))

    async def use(self, _request: web.Request) -> web.Response:
        """How much each breaker used lately, from Home Assistant's daily statistics. One sensor at a time, and it stops when that goes slowly."""
        known = {s["id"] for s in self.ha.power}
        ids = sorted({e for c in self.data["meter"]["circuits"] for e in c["entities"]} & known)[:MOST]
        async with self._use_lock:  # two screens asking together get one round of questions
            if self._use and time.monotonic() - self._use[0] < 600 and self._use[1] == ids:
                return web.json_response(self._use[2])
            end = datetime.now(timezone.utc)
            start = end - timedelta(days=USE_DAYS)
            found: dict[str, dict] = {}
            complete = True
            for entity_id in ids:
                asked = time.monotonic()
                try:
                    rows = await asyncio.wait_for(self.ha.command(
                        "recorder/statistics_during_period", start_time=start.isoformat(), end_time=end.isoformat(),
                        statistic_ids=[entity_id], period="day", types=["mean", "max"], units={"power": "W"}), 10)
                except (ConnectionError, RuntimeError, asyncio.TimeoutError) as err:
                    LOG.warning("Stopped reading how much the breakers use: %s", err or type(err).__name__)
                    complete = False
                    break
                if summary := summarise((rows or {}).get(entity_id) or []):
                    found[entity_id] = summary
                await asyncio.sleep(max(0.3, time.monotonic() - asked))
            answer = {"use": found, "complete": complete}
            if complete:
                self._use = (time.monotonic(), ids, answer)
        return web.json_response(answer)

    # --- live readings, only while a page asks for them ---

    def wanted(self) -> list[str]:
        meter = self.data["meter"]
        known = {s["id"] for s in self.ha.power}
        ids = {e for c in meter["circuits"] + meter["mains"] for e in c["entities"]}
        return sorted(ids & known)[:MOST] if self.clients else []

    async def background(self, _app: web.Application):  # noqa: ANN201
        task = asyncio.create_task(self._follow())
        yield
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        for client in list(self.clients):
            await client.close()

    async def _follow(self) -> None:
        """Keeps one subscription for the chosen sensors, and drops it when nobody is looking."""
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), 1)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()
            try:
                link, ids = self.ha.connection, self.wanted()
                if link is None:
                    if self._stream:
                        self._stream = None
                        self._outbox.update(dict.fromkeys(self.watts))
                        self.watts = {}
                elif self._stream is None or self._stream[0] is not link or self._stream[2] != ids:
                    old, self._stream = self._stream, None
                    if old and old[0] is link and old[1] is not None:
                        await self.ha.unwatch(old[1])
                    self.watts = {}
                    self._stream = (link, await self.ha.watch(ids, self._event) if ids else None, ids)
                if self._outbox:
                    await self._flush()
            except (ConnectionError, RuntimeError, asyncio.TimeoutError) as err:
                LOG.warning("Could not follow the energy monitor: %s", err)
                await asyncio.sleep(10)

    def _event(self, event: dict) -> None:
        units = {s["id"]: WATTS[s["unit"]] for s in self.ha.power}
        got = {e: s.get("s") for e, s in (event.get("a") or {}).items()}
        got |= {e: d["+"]["s"] for e, d in (event.get("c") or {}).items() if "s" in (d.get("+") or {})}
        got |= dict.fromkeys(event.get("r") or [])
        for entity_id, value in got.items():
            try:
                watts = float(value) * units.get(entity_id, 1)
                watts = watts if abs(watts) < 1e6 else None  # also catches "nan"
            except (TypeError, ValueError):
                watts = None
            self.watts[entity_id] = self._outbox[entity_id] = watts
        self._wake.set()

    async def _flush(self) -> None:
        values, self._outbox = self._outbox, {}
        await self._send({"t": round(time.time(), 2), "w": values})
        await asyncio.sleep(0.1)  # a monitor reports all its circuits in one burst; send that as few messages

    async def _send(self, message: dict) -> None:
        for client in list(self.clients):
            try:
                await asyncio.wait_for(client.send_json(message), 5)
            except (ConnectionError, RuntimeError, asyncio.TimeoutError):
                self.clients.discard(client)

    async def socket(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        await ws.send_json({"t": round(time.time(), 2), "w": self.watts})
        self.clients.add(ws)
        self._wake.set()
        try:
            async for message in ws:
                if message.type is WSMsgType.ERROR:
                    break
        finally:
            self.clients.discard(ws)
            self._wake.set()
        return ws
