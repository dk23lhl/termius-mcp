"""Tests for auto-waking a closed Termius main window when CDP port 9222 is open."""
import asyncio
import json
import threading

import pytest
from websockets.asyncio.server import serve as ws_serve

import server
from conftest import run
from test_multi_window import FakeOpener, FakeResponse, UA, target


@pytest.fixture
def wake_env(monkeypatch, tmp_path, lockdir):
    app_dir = tmp_path / "Termius.app"
    app_dir.mkdir()
    monkeypatch.setattr(server, "TERMIUS_APP", app_dir)
    monkeypatch.setattr(server.sys, "platform", "darwin")
    monkeypatch.delenv("TERMIUS_AUTO_WAKE", raising=False)
    monkeypatch.setattr(server, "WAKE_TIMEOUT", 1.5)
    monkeypatch.setattr(server, "WAKE_POLL", 0.02)

    state = {
        "has_primary": False,
        "primary_id": 1,
        "list_polls_after_wake": 0,
        "appear_after_polls": 1,
        "ready_calls": 0,
        "ready_after_calls": 1,
        "transient_eval_failures": 0,
        "wakes": 0,
        "ws_conns": 0,
        "bridge_installed": False,
        "foreign_only": False,
        "ua": UA.format("10.4.1"),
    }
    mock = {}
    ready = threading.Event()

    async def answer(ws):
        state["ws_conns"] += 1
        async for raw in ws:
            req = json.loads(raw)
            expr = req["params"]["expression"]

            if "window.__kcBridges &&" in expr and "return __b." not in expr:
                val = state["bridge_installed"]
            elif "const all = window.__kcBridges" in expr:
                state["bridge_installed"] = True
                val = True
            elif "return __b.ready()" in expr:
                if state["transient_eval_failures"] > 0:
                    state["transient_eval_failures"] -= 1
                    await ws.send(json.dumps({
                        "id": req["id"],
                        "result": {"exceptionDetails": {"text": "Execution context was destroyed."}},
                    }))
                    continue
                state["ready_calls"] += 1
                val = state["ready_calls"] >= state["ready_after_calls"]
            elif "return __b.sessions()" in expr:
                val = [{"id": "s1", "name": "box"}] if state["bridge_installed"] else server.BRIDGE_MISSING
            else:
                val = True
            await ws.send(json.dumps({"id": req["id"], "result": {"result": {"value": val}}}))

    def http_pages(connection, request):
        port = mock["port"]
        if request.path == "/json/version":
            return connection.respond(200, json.dumps({"User-Agent": state["ua"]}))
        if request.path == "/json/list":
            if state["foreign_only"]:
                targets = [{"url": "file:///Applications/Other.app/main.html?type=primary&id=1",
                            "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/page/99"}]
                return connection.respond(200, json.dumps(targets))
            if state["wakes"] > 0 and not state["has_primary"]:
                state["list_polls_after_wake"] += 1
                if state["list_polls_after_wake"] >= state["appear_after_polls"]:
                    state["has_primary"] = True
            targets = [
                {"url": f"{server.TERMIUS_ORIGIN}settings.html?type=preferences&id=2",
                 "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/page/2"},
                {"url": f"{server.TERMIUS_ORIGIN}background.html",
                 "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/page/0"},
            ]
            if state["has_primary"]:
                pid = state["primary_id"]
                targets.append({
                    "url": f"{server.TERMIUS_ORIGIN}main.html?type=primary&id={pid}",
                    "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/page/{pid}",
                })
            return connection.respond(200, json.dumps(targets))
        return None

    async def serve_loop():
        mock["stop"] = asyncio.get_running_loop().create_future()
        mock["loop"] = asyncio.get_running_loop()
        async with ws_serve(answer, "127.0.0.1", 0, process_request=http_pages) as srv:
            mock["port"] = srv.sockets[0].getsockname()[1]
            ready.set()
            await mock["stop"]

    thread = threading.Thread(target=lambda: asyncio.run(serve_loop()), daemon=True)
    thread.start()
    assert ready.wait(5)
    monkeypatch.setattr(server, "PORT", mock["port"])

    def fake_reopen():
        state["wakes"] += 1

    monkeypatch.setattr(server, "_reopen_termius_window", fake_reopen)
    yield state
    mock["loop"].call_soon_threadsafe(mock["stop"].set_result, None)
    thread.join(5)


def test_auto_wake_reopens_closed_window_and_waits_for_ready(wake_env):
    wake_env["appear_after_polls"] = 2
    wake_env["ready_after_calls"] = 2

    async def go():
        async with server.Page() as page:
            return await page.call("sessions")

    assert run(go()) == [{"id": "s1", "name": "box"}]
    assert wake_env["wakes"] == 1
    assert wake_env["ready_calls"] == 2
    assert wake_env["ws_conns"] == 1


def test_auto_wake_never_triggers_when_port_is_closed(monkeypatch, wake_env):
    def boom(*a, **k):
        raise OSError("refused")

    monkeypatch.setattr(server, "LOOPBACK", FakeOpener(boom))
    with pytest.raises(RuntimeError, match="remote-debugging-port"):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 0


@pytest.mark.parametrize("ua, match", [
    ("Mozilla/5.0 HeadlessChrome/120.0.0.0 Safari/537.36", "does not report a Termius"),
    (UA.format("9.39.0"), "running Termius reports 9.39.0"),
])
def test_auto_wake_never_triggers_on_non_termius_or_unsupported_version(wake_env, ua, match):
    wake_env["ua"] = ua
    with pytest.raises(RuntimeError, match=match):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 0


def test_auto_wake_never_triggers_on_foreign_origin(wake_env):
    wake_env["foreign_only"] = True
    with pytest.raises(RuntimeError, match="no Termius main window"):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 0


def test_auto_wake_respects_disable_env_var(monkeypatch, wake_env):
    monkeypatch.setenv("TERMIUS_AUTO_WAKE", "0")
    with pytest.raises(RuntimeError, match="no Termius main window"):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 0


def test_auto_wake_disabled_on_non_darwin(monkeypatch, wake_env):
    monkeypatch.setattr(server.sys, "platform", "linux")
    with pytest.raises(RuntimeError, match="no Termius main window"):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 0


def test_auto_wake_timeout_when_window_never_appears(monkeypatch, wake_env):
    monkeypatch.setattr(server, "WAKE_TIMEOUT", 0.15)
    wake_env["appear_after_polls"] = 9999
    with pytest.raises(RuntimeError, match="attempted to reopen.*within"):
        run(server.Page().__aenter__())
    assert wake_env["wakes"] == 1


def test_auto_wake_timeout_when_renderer_never_becomes_ready(monkeypatch, wake_env):
    monkeypatch.setattr(server, "WAKE_TIMEOUT", 0.2)
    wake_env["ready_after_calls"] = 9999

    async def go():
        with pytest.raises(RuntimeError, match="did not finish initializing"):
            async with server.Page():
                pass
        assert len(server._CDP_POOL) == 0

    run(go())
    assert wake_env["wakes"] == 1


def test_concurrent_page_entries_wake_only_once(wake_env):
    wake_env["appear_after_polls"] = 2

    async def enter():
        async with server.Page() as page:
            return await page.call("sessions")

    async def go():
        return await asyncio.gather(enter(), enter())

    res = run(go())
    assert res == [[{"id": "s1", "name": "box"}], [{"id": "s1", "name": "box"}]]
    assert wake_env["wakes"] == 1
    assert wake_env["ws_conns"] == 1


def test_cached_connection_invalidated_when_window_closes_triggers_wake(wake_env):
    wake_env["has_primary"] = True

    async def go():
        async with server.Page() as p1:
            assert await p1.call("sessions") == [{"id": "s1", "name": "box"}]
        # User closes the main window; background/preferences stay open.
        wake_env["has_primary"] = False
        wake_env["primary_id"] = 8
        wake_env["bridge_installed"] = False
        wake_env["ready_calls"] = 0
        async with server.Page() as p2:
            assert await p2.call("sessions") == [{"id": "s1", "name": "box"}]

    run(go())
    assert wake_env["wakes"] == 1
    assert wake_env["ws_conns"] == 2


def test_wake_retries_transient_eval_failure_during_startup(wake_env):
    wake_env["transient_eval_failures"] = 1

    async def go():
        async with server.Page() as page:
            return await page.call("sessions")

    assert run(go()) == [{"id": "s1", "name": "box"}]
    assert wake_env["wakes"] == 1
    assert wake_env["ws_conns"] == 2
