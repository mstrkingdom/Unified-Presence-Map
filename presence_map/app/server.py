"""Web server: the map page, its layout, and a websocket that streams live positions."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path

from aiohttp import WSMsgType, web

from .circuits import Circuits
from .ha import HomeAssistant
from .store import Conflict, Store

LOG = logging.getLogger("presence_map")
WEB = Path(__file__).resolve().parent.parent / "web"
INGRESS = "172.30.32.2"
TICK = 0.1  # seconds; at most ten updates a second per sensor


def public(spec: dict) -> dict:
    return {k: spec[k] for k in ("id", "name", "product", "label", "tracks", "profile", "hints", "area", "area_id", "aliases")} | {
        "can_track_live": bool(spec["refs"].get("live_tracking"))}


class App:
    def __init__(self, ha_url: str, token: str, data: Path, allowed: set[str] | None) -> None:
        self.store = Store(data / "layout.json")
        self.allowed = allowed
        self.clients: set[web.WebSocketResponse] = set()
        self.dirty: set[str] = set()
        self.sensors_changed = False
        self.ha = HomeAssistant(ha_url, token, self._sensors, self.dirty.add)
        self.circuits = Circuits(self.ha, data / "circuits.json")

    def _sensors(self) -> None:
        self.sensors_changed = True

    def sensors_message(self) -> dict:
        ha = self.ha
        return {"type": "sensors", "connected": ha.connected, "error": ha.error, "imperial": ha.imperial, "areas": ha.areas,
                "floors": ha.floors,
                "sensors": [public(s) for s in ha.specs.values()], "live": [ha.live(i) for i in ha.specs]}

    def web_app(self) -> web.Application:
        app = web.Application(middlewares=[self.guard], client_max_size=8 * 1024 * 1024)
        app.router.add_get("/", self.index)
        app.router.add_get("/health", self.health)
        app.router.add_get("/ws", self.socket)
        app.router.add_get("/api/layout", self.get_layout)
        app.router.add_put("/api/layout", self.put_layout)
        app.router.add_post("/api/live_tracking", self.live_tracking)
        self.circuits.routes(app)
        app.router.add_static("/web", WEB)
        app.cleanup_ctx.append(self.background)
        return app

    @web.middleware
    async def guard(self, request: web.Request, handler):  # noqa: ANN001, ANN201
        # Home Assistant checks the login and passes requests on from this one address; nobody else gets in
        if self.allowed is not None and request.remote not in self.allowed and request.path != "/health":
            raise web.HTTPForbidden(text="Open this page from the Home Assistant sidebar.")
        response = await handler(request)
        if not response.prepared:
            response.headers["Cache-Control"] = "no-cache"
        return response

    async def background(self, _app: web.Application):  # noqa: ANN201
        tasks = [asyncio.create_task(self.ha.run()), asyncio.create_task(self.pump())]
        yield
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for client in list(self.clients):
            await client.close()

    async def pump(self) -> None:
        """X and Y arrive as separate changes, so collect for a tick and send them together."""
        while True:
            await asyncio.sleep(TICK)
            try:
                if self.sensors_changed:
                    self.sensors_changed = False
                    self.dirty.clear()
                    await self.broadcast(self.sensors_message())
                elif self.dirty:
                    ids = [i for i in self.dirty if i in self.ha.specs]
                    self.dirty.clear()
                    if self.clients:
                        await self.broadcast({"type": "live", "live": [self.ha.live(i) for i in ids]})
            except Exception:  # one odd reading must not stop the stream for every sensor
                LOG.exception("Could not send an update")

    async def broadcast(self, message: dict) -> None:
        text = json.dumps(message)

        async def send(client: web.WebSocketResponse) -> None:
            try:
                await asyncio.wait_for(client.send_str(text), 5)
            except (ConnectionError, RuntimeError, asyncio.TimeoutError):
                self.clients.discard(client)

        await asyncio.gather(*(send(c) for c in list(self.clients)))

    async def index(self, _request: web.Request) -> web.StreamResponse:
        return web.FileResponse(WEB / "index.html")

    async def health(self, _request: web.Request) -> web.Response:
        return web.json_response({"ok": True})

    async def get_layout(self, _request: web.Request) -> web.Response:
        return web.json_response(self.store.layout)

    async def put_layout(self, request: web.Request) -> web.Response:
        try:
            body = await request.json()
            revision = self.store.save(body.get("layout"), body.get("base"))
        except Conflict:
            return web.json_response({"error": "The map was changed in another window."}, status=409)
        except (ValueError, AttributeError) as err:
            return web.json_response({"error": str(err)}, status=400)
        await self.broadcast({"type": "layout", "revision": revision})
        return web.json_response({"revision": revision})

    async def live_tracking(self, request: web.Request) -> web.Response:
        try:
            body = await request.json()
            await self.ha.set_live_tracking(body["id"], body["on"] is True)
        except (KeyError, TypeError, ValueError):
            return web.json_response({"error": "This sensor has no live tracking switch."}, status=400)
        except (ConnectionError, RuntimeError, asyncio.TimeoutError) as err:
            return web.json_response({"error": f"Home Assistant did not switch it: {err}"}, status=502)
        return web.json_response({"ok": True})

    async def socket(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        await ws.send_json(self.sensors_message())
        self.clients.add(ws)
        try:
            async for message in ws:
                if message.type is WSMsgType.ERROR:
                    break
        finally:
            self.clients.discard(ws)
        return ws


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    token = os.environ.get("SUPERVISOR_TOKEN") or os.environ.get("HA_TOKEN", "")
    url = os.environ.get("HA_WS_URL", "ws://supervisor/core/websocket")
    data = Path(os.environ.get("DATA_DIR", "/data"))
    allowed = None if os.environ.get("ALLOW_ALL") == "1" else {INGRESS, "127.0.0.1"}
    app = App(url, token, data, allowed)
    web.run_app(app.web_app(), port=int(os.environ.get("PORT", "8099")), print=None)


if __name__ == "__main__":
    main()
