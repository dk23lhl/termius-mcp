import pytest
import server
from conftest import run


def test_switch_verifies_active_session(bridge, term, monkeypatch):
    original = bridge.call
    async def call(fn, *args):
        if fn == "activateSession":
            bridge.active = args[0]
            return {"requested": True}
        return await original(fn, *args)
    monkeypatch.setattr(bridge, "call", call)
    assert "active" in run(server.switch_terminal(term.id))


def test_close_requires_claim_and_refuses_busy_session(bridge, term):
    with pytest.raises(RuntimeError, match="claim_terminal"):
        run(server.close_terminal(term.id))
    run(server.claim_terminal(term.id))
    term.busy = True
    with pytest.raises(RuntimeError, match="busy|prompt"):
        run(server.close_terminal(term.id))


def test_close_confirms_removal_not_just_dispatch(bridge, term, monkeypatch):
    run(server.claim_terminal(term.id))
    original = bridge.call
    async def call(fn, *args):
        if fn == "closeSession":
            del bridge.terms[args[0]]
            return {"requested": True}
        return await original(fn, *args)
    monkeypatch.setattr(bridge, "call", call)
    assert "closed" in run(server.close_terminal(term.id))
    assert server._read_claim(term.id) is None


def test_upload_rejects_non_file_and_relative_destination(bridge, tmp_path):
    f = tmp_path / "sample.txt"; f.write_text("abc")
    with pytest.raises(ValueError, match="absolute"):
        run(server.sftp_upload(str(f), "remote", "relative"))
    with pytest.raises(ValueError, match="regular file"):
        run(server.sftp_upload(str(tmp_path), "remote", "/upload"))


def test_upload_uses_size_path_and_returns_terminal_error(bridge, monkeypatch, tmp_path):
    f = tmp_path / "sample.txt"; f.write_text("abc")
    requests = []
    async def call(fn, *args):
        if fn == "startUpload":
            requests.append(args[0]); return {"status": "running"}
        if fn == "transferStatus":
            return {"transfer_id": args[0], "status": "failed", "error": "disk full"}
        raise AssertionError(fn)
    monkeypatch.setattr(bridge, "call", call)
    result = run(server.sftp_upload(str(f), "remote-a", "/upload", timeout=1))
    assert result["status"] == "failed"
    assert result["error"] == "disk full"
    assert requests[0]["local_path"] == str(f)
    assert requests[0]["size"] == 3
    assert len(requests) == 1


def test_sftp_multiple_windows_refused_before_upload(bridge, monkeypatch, tmp_path):
    f = tmp_path / "a.txt"; f.write_text("a")
    bridge.windows = 2
    with pytest.raises(RuntimeError, match="windows"):
        run(server.sftp_upload(str(f), "remote", "/upload"))


# ---- upload source policy ---------------------------------------------------

@pytest.fixture
def home(tmp_path, monkeypatch):
    h = tmp_path / "home"
    h.mkdir()
    monkeypatch.setenv("HOME", str(h))
    monkeypatch.delenv("TERMIUS_UPLOAD_ROOTS", raising=False)
    return h


@pytest.fixture
def uploads(bridge, monkeypatch):
    started = []

    async def call(fn, *args):
        if fn == "startUpload":
            started.append(args[0]); return {"status": "running"}
        if fn == "transferStatus":
            return {"transfer_id": args[0], "status": "completed"}
        raise AssertionError(fn)
    monkeypatch.setattr(bridge, "call", call)
    return started


def _file(path, text="secret"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


@pytest.mark.parametrize("rel", [".ssh/id_ed25519", ".aws/credentials", ".netrc", ".codex/auth.json",
                                 "Library/Keychains/login.keychain-db", ".SSH/id_rsa",
                                 "backup/.ssh/id_rsa", "old/.gnupg/secring.gpg"])
def test_upload_refuses_credential_stores(home, uploads, rel):
    f = _file(home / rel)
    with pytest.raises(ValueError, match="upload refused"):
        run(server.sftp_upload(str(f), "remote", "/upload"))
    assert uploads == []


def test_upload_refuses_a_key_reached_through_a_symlinked_directory(home, uploads):
    _file(home / ".ssh" / "id_ed25519")
    (home / "innocent").symlink_to(home / ".ssh")
    with pytest.raises(ValueError, match="protected ~/.ssh"):
        run(server.sftp_upload(str(home / "innocent" / "id_ed25519"), "remote", "/upload"))
    assert uploads == []


def test_upload_roots_limit_sources(home, uploads, monkeypatch):
    monkeypatch.setenv("TERMIUS_UPLOAD_ROOTS", f"{home / 'uploads'}:{home / 'more'}")
    ok = _file(home / "uploads" / "report.txt")
    other = _file(home / "docs" / "notes.txt")
    with pytest.raises(ValueError, match="outside TERMIUS_UPLOAD_ROOTS"):
        run(server.sftp_upload(str(other), "remote", "/upload"))
    assert uploads == []
    assert run(server.sftp_upload(str(ok), "remote", "/upload"))["status"] == "completed"
    assert [u["filename"] for u in uploads] == ["report.txt"]


def test_protected_locations_stay_refused_inside_upload_roots(home, uploads, monkeypatch):
    monkeypatch.setenv("TERMIUS_UPLOAD_ROOTS", str(home))
    f = _file(home / ".ssh" / "id_ed25519")
    with pytest.raises(ValueError, match="upload refused"):
        run(server.sftp_upload(str(f), "remote", "/upload"))
    assert uploads == []


def test_relative_upload_root_is_a_configuration_error(home, uploads, monkeypatch):
    monkeypatch.setenv("TERMIUS_UPLOAD_ROOTS", "uploads")
    f = _file(home / "uploads" / "report.txt")
    with pytest.raises(ValueError, match="not absolute"):
        run(server.sftp_upload(str(f), "remote", "/upload"))
    assert uploads == []


def test_ordinary_file_uploads_without_roots(home, uploads):
    f = _file(home / "projects" / "build.tar", "data")
    assert run(server.sftp_upload(str(f), "remote", "/upload"))["status"] == "completed"
    assert len(uploads) == 1


@pytest.mark.parametrize("value", [":", " : ", "::", "   "])
def test_upload_roots_naming_no_directory_is_a_configuration_error(home, uploads, monkeypatch, value):
    """Regression: these parsed to an empty list, which meant 'no limit configured'."""
    monkeypatch.setenv("TERMIUS_UPLOAD_ROOTS", value)
    f = _file(home / "docs" / "notes.txt")
    with pytest.raises(ValueError, match="names no directory"):
        run(server.sftp_upload(str(f), "remote", "/upload"))
    assert uploads == []


def test_empty_upload_roots_means_unset(home, uploads, monkeypatch):
    monkeypatch.setenv("TERMIUS_UPLOAD_ROOTS", "")
    f = _file(home / "docs" / "notes.txt")
    assert run(server.sftp_upload(str(f), "remote", "/upload"))["status"] == "completed"


# ---- open_sftp / list_sftp_sessions ------------------------------------------

def _pane(side, host, status, session_id=None, directory=None, prompt=None, error=None):
    return {"side": side, "host": host, "address": None, "local": host == "Local",
            "status": status, "session_id": session_id, "directory": directory,
            "loading": False, "error": error, "prompt": prompt}


@pytest.fixture
def sftp(bridge, monkeypatch):
    """A fake SFTP view: `panes` is what sftpPanes returns on each poll (the last entry
    repeats); every call is recorded."""
    s = {"calls": [], "plan": {"label": "web", "address": "192.0.2.7", "dry_run": False,
                               "view_opened": False, "side": "right", "action": "connect",
                               "replaced": None, "local_pane": "already"},
         "polls": [[_pane("left", "Local", "connected", "local-session", "/Users/me"),
                    _pane("right", "web", "connected", "sid-1", "/home/web")]],
         "nav": {"session": "sid-1", "side": "right", "directory": "/srv", "reached": True,
                 "error": None, "error_dialog_closed": False}}

    async def call(fn, *args):
        s["calls"].append((fn, args))
        if fn == "openSftp":
            return {**s["plan"], "dry_run": args[0]["dry_run"]}
        if fn == "sftpPanes":
            polls = s["polls"]
            return {"view_open": True, "panes": polls.pop(0) if len(polls) > 1 else polls[0]}
        if fn == "sftpSessions":
            return []
        if fn == "sftpChangeDirectory":
            return s["nav"]
        raise AssertionError(fn)
    monkeypatch.setattr(bridge, "call", call)
    return s


def test_open_sftp_dry_run_only_plans(sftp):
    result = run(server.open_sftp("web", dry_run=True, directory="/srv/"))
    assert result["dry_run"] is True and result["directory"] == "/srv"
    assert [c[0] for c in sftp["calls"]] == ["openSftp"]


def test_open_sftp_waits_for_the_new_host_and_navigates(sftp):
    # The pane first still describes the host it is replacing: that is not success.
    sftp["polls"] = [[_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "old", "connected", "sid-old", "/")],
                     [_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "web", "connecting")],
                     [_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "web", "connected", "sid-1", "/home/web")]]
    result = run(server.open_sftp("web", directory="/srv", wait=10))
    assert result["status"] == "connected" and result["session_id"] == "sid-1"
    assert result["directory"] == "/srv" and result["error"] is None
    assert ("sftpChangeDirectory", ("sid-1", "/srv")) in sftp["calls"]
    assert "sftp_upload" in result["next_step"]


def test_open_sftp_never_reports_the_replaced_host_as_connected(sftp):
    sftp["polls"] = [[_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "old", "connected", "sid-old", "/")]]
    result = run(server.open_sftp("web", wait=1))
    assert result["status"] == "connecting" and result["session_id"] is None
    assert "do not call open_sftp again" in result["next_step"]


def test_open_sftp_reports_a_waiting_password_prompt(sftp):
    sftp["polls"] = [[_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "web", "connecting", prompt="password")]]
    result = run(server.open_sftp("web", wait=1))
    assert result["prompt"] == "password" and "password prompt" in result["next_step"]
    assert not any(c[0] == "answerHostKey" for c in sftp["calls"])


def test_open_sftp_reports_a_directory_it_could_not_reach(sftp):
    sftp["nav"] = {**sftp["nav"], "directory": "/home/web", "reached": False, "error": "No such file"}
    result = run(server.open_sftp("web", directory="/missing", wait=5))
    assert result["status"] == "connected" and result["error"] == "No such file"
    assert result["directory"] == "/home/web"


def test_open_sftp_connection_error_is_final(sftp):
    sftp["polls"] = [[_pane("left", "Local", "connected", "local-session"),
                      _pane("right", "web", "error", error="Authentication failed")]]
    result = run(server.open_sftp("web", wait=5))
    assert result["status"] == "error" and result["error"] == "Authentication failed"
    assert "do not retry" in result["next_step"]


def test_open_sftp_validates_before_touching_termius(sftp, monkeypatch):
    with pytest.raises(ValueError, match="side"):
        run(server.open_sftp("web", side="middle"))
    with pytest.raises(ValueError, match="absolute"):
        run(server.open_sftp("web", directory="srv"))
    monkeypatch.setenv("TERMIUS_CONNECT_ALLOW", "other")
    with pytest.raises(RuntimeError, match="CONNECT_ALLOW"):
        run(server.open_sftp("web"))
    assert sftp["calls"] == []


def test_open_sftp_refuses_with_several_windows(sftp, bridge):
    bridge.windows = 2
    with pytest.raises(RuntimeError, match="windows"):
        run(server.open_sftp("web"))
    assert sftp["calls"] == []


def test_list_sftp_sessions_without_a_view_points_to_open_sftp(bridge, monkeypatch):
    calls = []

    async def call(fn, *args):
        calls.append(fn)
        if fn == "sftpPanes":
            return {"view_open": False, "panes": []}
        raise AssertionError(fn)
    monkeypatch.setattr(bridge, "call", call)
    result = run(server.list_sftp_sessions())
    assert result["view_open"] is False and result["sessions"] == []
    assert "open_sftp" in result["hint"] and calls == ["sftpPanes"]


def test_sftp_upload_on_conflict_validation_and_env(home, uploads, monkeypatch):
    f = _file(home / "docs" / "notes.txt")
    with pytest.raises(ValueError, match="on_conflict"):
        run(server.sftp_upload(str(f), "remote", "/upload", on_conflict="skip"))
    monkeypatch.setenv("TERMIUS_SFTP_OVERWRITE", "invalid")
    with pytest.raises(ValueError, match="TERMIUS_SFTP_OVERWRITE"):
        run(server.sftp_upload(str(f), "remote", "/upload"))
    assert uploads == []

    monkeypatch.delenv("TERMIUS_SFTP_OVERWRITE", raising=False)
    assert run(server.sftp_upload(str(f), "remote", "/upload"))["status"] == "completed"
    assert uploads[-1]["on_conflict"] == "ask"

    monkeypatch.setenv("TERMIUS_SFTP_OVERWRITE", "replace")
    assert run(server.sftp_upload(str(f), "remote", "/upload"))["status"] == "completed"
    assert uploads[-1]["on_conflict"] == "replace"


def test_sftp_upload_pauses_immediately_on_awaiting_confirmation(bridge, monkeypatch, tmp_path):
    f = tmp_path / "sample.txt"
    f.write_text("abc")
    calls = []

    async def call(fn, *args):
        calls.append(fn)
        if fn == "startUpload":
            return {"transfer_id": None, "status": "awaiting_confirmation",
                    "needs_confirmation": True, "prompt": "overwrite"}
        raise AssertionError(f"unexpected call: {fn}")

    monkeypatch.setattr(bridge, "call", call)
    res = run(server.sftp_upload(str(f), "remote-a", "/upload", timeout=30))
    assert res["status"] == "awaiting_confirmation"
    assert res["needs_confirmation"] is True
    assert res["prompt"] == "overwrite"
    assert calls == ["startUpload"]


def test_sftp_upload_stops_waiting_when_native_overwrite_dialog_appears(bridge, monkeypatch, tmp_path):
    f = tmp_path / "sample.txt"
    f.write_text("abc")
    bridge.supports_wait = True
    calls = []

    async def call(fn, *args):
        calls.append(fn)
        if fn == "startUpload":
            return {"transfer_id": args[0]["token"], "status": "preparing",
                    "needs_confirmation": False, "prompt": None}
        if fn == "waitTransfer":
            return {"transfer_id": args[0], "status": "preparing",
                    "needs_confirmation": True, "prompt": "overwrite"}
        raise AssertionError(f"unexpected call: {fn}")

    monkeypatch.setattr(bridge, "call", call)
    res = run(server.sftp_upload(str(f), "remote-a", "/upload", timeout=30))
    assert res["status"] == "preparing"
    assert res["needs_confirmation"] is True
    assert res["prompt"] == "overwrite"
    assert "native overwrite confirmation dialog" in res["next_step"]
    assert calls == ["startUpload", "waitTransfer"]
