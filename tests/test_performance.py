"""Performance and multiplexing tests for persistent CDP connections and event-driven waits."""
import asyncio
import json
import threading

import pytest
from websockets.asyncio.server import serve as ws_serve

import server
from conftest import FakeBridge, FakeTerm, run
from test_multi_window import FakeResponse, UA, target


@pytest.fixture
def cdp_server(monkeypatch):
    """Real local HTTP + WebSocket CDP mock tracking discovery counts, WS connections, and calls."""
    stats = {"version_reqs": 0, "list_reqs": 0, "ws_conns": 0, "evals": [], "windows": 1,
             "bridge_installed": True}
    state = {}
    ready = threading.Event()

    async def answer(ws):
        stats["ws_conns"] += 1
        async for raw in ws:
            req = json.loads(raw)
            expr = req["params"]["expression"]
            stats["evals"].append(expr)

            async def handle(msg_id, expression):
                if "SLOW_CALL" in expression:
                    await asyncio.sleep(0.25)
                    val = "slow-ok"
                elif "FAST_CALL" in expression:
                    val = "fast-ok"
                elif "window.__kcBridges &&" in expression and "return __b." not in expression:
                    val = stats["bridge_installed"]
                elif "const all = window.__kcBridges" in expression:
                    stats["bridge_installed"] = True
                    val = True
                elif "return __b." in expression:
                    if not stats["bridge_installed"]:
                        val = server.BRIDGE_MISSING
                    else:
                        val = [{"id": "s1", "name": "box"}]
                elif ".sessions(" in expression:
                    val = [{"id": "s1", "name": "box"}]
                else:
                    val = True
                await ws.send(json.dumps({"id": msg_id, "result": {"result": {"value": val}}}))

            asyncio.create_task(handle(req["id"], expr))

    def http_pages(connection, request):
        port = state["port"]
        if request.path == "/json/version":
            stats["version_reqs"] += 1
            return connection.respond(200, json.dumps({"User-Agent": UA.format("10.4.1")}))
        if request.path == "/json/list":
            stats["list_reqs"] += 1
            targets = [
                {"url": f"{server.TERMIUS_ORIGIN}main.html?type=primary&id={i}",
                 "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/page/1"}
                for i in range(1, stats["windows"] + 1)
            ]
            return connection.respond(200, json.dumps(targets))
        return None

    async def serve_loop():
        state["stop"] = asyncio.get_running_loop().create_future()
        state["loop"] = asyncio.get_running_loop()
        async with ws_serve(answer, "127.0.0.1", 0, process_request=http_pages) as srv:
            state["port"] = srv.sockets[0].getsockname()[1]
            ready.set()
            await state["stop"]

    thread = threading.Thread(target=lambda: asyncio.run(serve_loop()), daemon=True)
    thread.start()
    assert ready.wait(5)
    monkeypatch.setattr(server, "PORT", state["port"])
    yield stats
    state["loop"].call_soon_threadsafe(state["stop"].set_result, None)
    thread.join(5)


def test_persistent_cdp_connection_reuses_websocket_and_version_check(cdp_server):
    async def go():
        for _ in range(5):
            async with server.Page() as page:
                assert page.windows == 1
                res = await page.call("sessions")
                assert res == [{"id": "s1", "name": "box"}]
        # Multi-window detection still refreshes via /json/list on every enter.
        cdp_server["windows"] = 2
        async with server.Page() as page:
            assert page.windows == 2

    run(go())
    assert cdp_server["ws_conns"] == 1
    assert cdp_server["version_reqs"] == 1
    assert cdp_server["list_reqs"] == 6


def test_multiplexed_concurrent_evals_do_not_head_of_line_block(cdp_server):
    async def go():
        async with server.Page() as p1, server.Page() as p2:
            t_slow = asyncio.create_task(p1.eval("'SLOW_CALL'"))
            await asyncio.sleep(0.02)
            t0 = asyncio.get_running_loop().time()
            fast_res = await p2.eval("'FAST_CALL'")
            fast_elapsed = asyncio.get_running_loop().time() - t0
            assert fast_res == "fast-ok"
            assert fast_elapsed < 0.15
            assert await t_slow == "slow-ok"

    run(go())
    assert cdp_server["ws_conns"] == 1


def test_reinstalls_bridge_when_renderer_reloads_on_reused_connection(cdp_server):
    async def go():
        async with server.Page() as page:
            assert await page.call("sessions") == [{"id": "s1", "name": "box"}]
        # Simulate renderer reload dropping window.__kcBridges.
        cdp_server["bridge_installed"] = False
        async with server.Page() as page:
            res = await page.call("sessions")
            assert res == [{"id": "s1", "name": "box"}]

    run(go())
    assert cdp_server["ws_conns"] == 1
    assert cdp_server["bridge_installed"] is True


def test_list_sftp_sessions_uses_embedded_sessions_in_single_call(bridge, monkeypatch):
    calls = []

    async def call(fn, *args):
        calls.append(fn)
        if fn == "sftpPanes":
            return {
                "view_open": True,
                "panes": [{"side": "left", "status": "connected"}],
                "sessions": [{"id": "remote-Right", "side": "right", "local": False}],
            }
        raise AssertionError(f"unexpected extra call: {fn}")

    monkeypatch.setattr(bridge, "call", call)
    res = run(server.list_sftp_sessions())
    assert calls == ["sftpPanes"]
    assert res["sessions"] == [{"id": "remote-Right", "side": "right", "local": False}]


def test_run_command_uses_wait_capture_when_supported(lockdir, monkeypatch):
    t = FakeTerm("aaaa1111-0000-0000-0000-000000000001")
    t.outputs["echo fast"] = ["fast"]

    class WaitBridge(FakeBridge):
        supports_wait = True

        def __init__(self, terms):
            super().__init__(terms)
            self.calls = []

        async def call(self, fn, *args):
            self.calls.append((fn, args))
            if fn == "readCapture":
                res = super()._readCapture(*args)
                return {**res, "sig": "sig-1"}
            if fn == "waitCapture":
                tid, token, known, head, tail, wait_ms = args
                await asyncio.sleep(min(wait_ms / 1000.0, 0.25))
                return {"same": True, "sig": known}
            return await super().call(fn, *args)

    wb = WaitBridge([t])
    monkeypatch.setattr(server, "Page", lambda: wb)
    run(server.claim_terminal(t.id))
    out = run(server.run_command("echo fast", t.id, timeout=5))
    assert "status: prompt-observed" in out
    assert out.splitlines()[-1] == "fast"
    wait_calls = [c for c in wb.calls if c[0] == "waitCapture"]
    read_calls = [c for c in wb.calls if c[0] == "readCapture"]
    assert len(read_calls) == 1
    assert len(wait_calls) >= 1


def test_sftp_upload_uses_wait_transfer_when_supported(bridge, monkeypatch, tmp_path):
    f = tmp_path / "sample.txt"
    f.write_text("abc")
    bridge.supports_wait = True
    calls = []

    async def call(fn, *args):
        calls.append((fn, args))
        if fn == "startUpload":
            return {"transfer_id": args[0]["token"], "status": "running"}
        if fn == "waitTransfer":
            await asyncio.sleep(0.01)
            return {"transfer_id": args[0], "status": "completed"}
        raise AssertionError(f"unexpected call: {fn}")

    monkeypatch.setattr(bridge, "call", call)
    res = run(server.sftp_upload(str(f), "remote-a", "/upload", timeout=5))
    assert res["status"] == "completed"
    assert [c[0] for c in calls] == ["startUpload", "waitTransfer"]
