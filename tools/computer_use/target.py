"""Optional platform requirement for the already selected CUA driver.

This is a narrowing policy, not a second resolver or a host bridge. In auto
mode the existing provider, placement, driver and permissions are unchanged.
"""
from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from typing import Optional


class ComputerUseTargetError(ValueError):
    """The configured requirement cannot be established without changing route."""


@dataclass(frozen=True)
class TargetStatus:
    target: str
    choices: tuple[str, ...]
    error: Optional[str] = None
    note: Optional[str] = None


def configured_target() -> str:
    from hermes_cli.config import load_config_readonly

    raw = ((load_config_readonly() or {}).get("computer_use") or {}).get("target", "auto")
    return raw.strip().lower() if isinstance(raw, str) else ""


def target_status(
    target: str,
    *,
    provider: str,
    platform: str,
    placement: str,
    selected_driver: bool,
    wsl: bool,
    custom_driver: bool,
) -> TargetStatus:
    """Pure eligibility check; never starts, probes or searches for a driver."""
    native = {"linux": "linux", "win32": "windows"}.get(platform)
    choices = ("auto",)
    note = None
    if wsl:
        note = ("Selecting a Windows host from WSL is not supported. "
                "The existing driver and desktop placement are not changed.")
    if (provider == "cua" and native and placement == "gateway" and selected_driver
            and not custom_driver):
        choices += (native,)

    if target not in {"auto", "linux", "windows"}:
        error = "Unknown Computer Use target; choose auto, linux or windows."
    elif target == "auto" or target in choices:
        error = None
    elif provider != "cua":
        error = "An explicit platform target is supported only by the built-in CUA backend."
    elif wsl and target == "windows":
        error = "Windows-host selection from WSL is not supported; no host driver was started."
    elif placement != "gateway":
        error = "An explicit platform target cannot verify the current terminal/sandbox desktop placement."
    elif not native or target != native:
        error = "The selected target does not match the backend's native platform."
    elif custom_driver:
        error = "The custom driver has no verified native platform registration; use the existing automatic selection."
    else:
        error = "No driver is already selected for this platform target."
    return TargetStatus(target, choices, error, note)


def current_target_status(
    provider: str, driver: Optional[str], *, target: Optional[str] = None, explicit_override: bool = False
) -> TargetStatus:
    """Describe the configured driver and placement, without probing or switching either."""
    target = configured_target() if target is None else target
    from bots.desktop import placement
    from hermes_constants import is_wsl

    try:
        where = placement.resolve().where
        wsl = bool(is_wsl()) if sys.platform == "linux" else False
    except Exception:
        # Keep legacy auto behavior while refusing an explicit requirement
        # whose platform / placement cannot be established.
        return TargetStatus(target, ("auto",),
                            None if target == "auto" else "Cannot verify the current desktop placement or platform.")
    return target_status(
        target, provider=provider, platform=sys.platform, placement=where,
        selected_driver=bool(driver), wsl=wsl,
        custom_driver=explicit_override or bool(os.environ.get("HERMES_CUA_DRIVER_CMD", "").strip()),
    )


def require_current_target() -> str:
    """Fail closed on an explicit target before any local CUA activity."""
    target = configured_target()
    if target == "auto":
        return target

    from plugins.computer_use import DEFAULT_BACKEND, configured_backend_name
    from tools.computer_use.cua_backend_driver import resolve_cua_driver_cmd

    provider = configured_backend_name()
    driver = resolve_cua_driver_cmd() if provider == DEFAULT_BACKEND else None
    result = current_target_status(provider, driver, target=target)
    if result.error:
        raise ComputerUseTargetError(result.error)
    return target


def require_backend_target(backend, target: str) -> None:
    """An existing backend cannot be silently repurposed after a target write."""
    if target != "auto" and getattr(backend, "_configured_target", "auto") != target:
        raise ComputerUseTargetError(
            "Computer Use target changed; start a new session before using this target."
        )
