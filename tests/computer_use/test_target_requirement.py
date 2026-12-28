"""An explicit CUA target narrows an already-authorized backend; it never creates a route."""

import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from tools.computer_use import cua_backend_driver, target


@pytest.mark.parametrize(
    ("platform", "wsl", "custom", "placement", "selected", "provider", "requested", "expected_choices", "error"),
    [
        ("linux", False, False, "gateway", True, "cua", "linux", ("auto", "linux"), False),
        ("linux", False, True, "gateway", True, "cua", "linux", ("auto",), True),
        ("win32", False, True, "gateway", True, "cua", "windows", ("auto",), True),
        ("win32", False, False, "gateway", True, "cua", "windows", ("auto", "windows"), False),
        ("linux", True, False, "gateway", True, "cua", "linux", ("auto", "linux"), False),
        ("linux", True, True, "gateway", True, "cua", "linux", ("auto",), True),
        ("linux", True, True, "gateway", True, "cua", "windows", ("auto",), True),
        ("linux", True, False, "gateway", True, "cua", "windows", ("auto", "linux"), True),
        ("linux", False, False, "terminal", True, "cua", "linux", ("auto",), True),
        ("win32", False, False, "refused", True, "cua", "windows", ("auto",), True),
        ("linux", False, False, "gateway", False, "cua", "linux", ("auto",), True),
        ("linux", False, False, "gateway", True, "other", "linux", ("auto",), True),
        ("darwin", False, False, "gateway", True, "cua", "windows", ("auto",), True),
        ("linux", False, False, "gateway", True, "cua", "unknown", ("auto", "linux"), True),
        ("linux", True, True, "gateway", True, "cua", "auto", ("auto",), False),
        ("linux", False, False, "terminal", False, "other", "auto", ("auto",), False),
    ],
)
def test_target_requirement_only_admits_existing_native_gateway_driver(
    platform, wsl, custom, placement, selected, provider, requested, expected_choices, error
):
    result = target.target_status(
        requested, provider=provider, platform=platform, placement=placement,
        selected_driver=selected, wsl=wsl, custom_driver=custom,
    )
    assert result.choices == expected_choices
    assert bool(result.error) is error


def test_auto_does_not_resolve_any_additional_driver_or_placement(monkeypatch):
    monkeypatch.setattr(target, "configured_target", lambda: "auto")
    resolve = Mock(side_effect=AssertionError("automatic behavior already owns selection"))
    monkeypatch.setattr(cua_backend_driver, "resolve_cua_driver_cmd", resolve)
    monkeypatch.setattr(target, "current_target_status", resolve)
    assert target.require_current_target() == "auto"
    resolve.assert_not_called()


def test_explicit_target_status_never_probes_an_unsupported_wsl_host(monkeypatch):
    from bots.desktop import placement
    from plugins import computer_use
    from tools.computer_use import permissions
    import hermes_constants

    monkeypatch.setattr(target, "configured_target", lambda: "windows")
    monkeypatch.setattr(target, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(placement, "resolve", lambda: SimpleNamespace(where="gateway"))
    monkeypatch.setattr(hermes_constants, "is_wsl", lambda: True)
    monkeypatch.setattr(computer_use, "configured_backend_name", lambda: "cua")
    monkeypatch.setattr(cua_backend_driver, "resolve_cua_driver_cmd", lambda *_: "already-selected-fixture")
    probe = Mock(side_effect=AssertionError("cannot probe a refused target"))
    monkeypatch.setattr(permissions, "_run", probe)
    status = permissions.computer_use_status()
    assert status["target"] == "windows"
    assert "windows" not in status["target_choices"]
    assert status["ready"] is False
    assert status["can_grant"] is False
    assert "not supported" in status["target_error"]
    probe.assert_not_called()


def test_wsl_custom_override_is_not_guessed_to_be_guest_local(monkeypatch):
    from bots.desktop import placement
    import hermes_constants

    monkeypatch.setattr(target, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(placement, "resolve", lambda: SimpleNamespace(where="gateway"))
    monkeypatch.setattr(hermes_constants, "is_wsl", lambda: True)
    monkeypatch.delenv("HERMES_CUA_DRIVER_CMD", raising=False)
    explicit = target.current_target_status("cua", "chosen-fixture", target="linux", explicit_override=True)
    pm_native = target.current_target_status("cua", "chosen-fixture", target="linux")
    assert explicit.error
    assert pm_native.error is None


def test_rejected_target_never_starts_screen_or_dispatch(monkeypatch):
    from bots.desktop import lease, runtime
    from tools.computer_use import tool
    from tools.user_device import binding

    monkeypatch.setattr(binding, "device_task_for", lambda *_: None)
    monkeypatch.setattr(lease, "assert_agent_may_act", lambda: SimpleNamespace(epoch=0))
    monkeypatch.setattr(target, "require_current_target", Mock(side_effect=target.ComputerUseTargetError("unsupported target")))
    start = Mock(side_effect=AssertionError("screen must not start"))
    dispatch = Mock(side_effect=AssertionError("input must not run"))
    monkeypatch.setattr(runtime, "ensure_started_for_tool", start)
    monkeypatch.setattr(tool, "_dispatch", dispatch)
    result = json.loads(tool.handle_computer_use({"action": "get_window_state"}, session_id="target-fixture"))
    assert result == {"error": "unsupported target"}
    start.assert_not_called()
    dispatch.assert_not_called()


def test_cached_auto_backend_is_not_replayed_or_repurposed_on_target_change(monkeypatch):
    from tools.computer_use import tool

    cached = Mock()
    cached._configured_target = "auto"
    monkeypatch.setattr(tool, "_backends", {"fixture": cached})
    monkeypatch.setattr(tool, "_scoped_sid", lambda *_: "fixture")
    monkeypatch.setattr(tool, "_cua_permission_mode", lambda *_: "standard")
    monkeypatch.setattr(target, "require_current_target", lambda: "linux")
    create = Mock(side_effect=AssertionError("not a request to restart or change drivers"))
    monkeypatch.setattr(tool, "_new_backend", create)
    with pytest.raises(target.ComputerUseTargetError, match="start a new session"):
        tool._get_backend("fixture")
    create.assert_not_called()
    cached.stop.assert_not_called()


def test_registered_provider_preserves_permission_mode_and_target_requirement(monkeypatch):
    from plugins.computer_use.cua import CuaDriverProvider
    from tools.computer_use import cua_backend

    monkeypatch.setattr(target, "require_current_target", lambda: "linux")
    backend = Mock()
    create = Mock(return_value=backend)
    monkeypatch.setattr(cua_backend, "CuaDriverBackend", create)
    assert CuaDriverProvider().create_backend(permission_mode="bounded") is backend
    create.assert_called_once_with(permission_mode="bounded")
    assert backend._configured_target == "linux"
