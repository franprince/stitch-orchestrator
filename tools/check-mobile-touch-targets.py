#!/usr/bin/env python3
"""Playwright audit verifying 44x44px mobile touch targets and zero overflow across all 6 views."""

from __future__ import annotations

import argparse
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

MIN_TOUCH_PX = 44
VIEWPORTS = [(390, 844), (360, 844)]
VIEWS = [
    ("resumen", ""),
    ("pull-requests", "#prs"),
    ("releases", "#releases"),
    ("loops", "#loops"),
    ("tareas", "#tareas"),
    ("configuracion", "#configuracion"),
]

REQUIRED_SELECTORS: dict[str, list[str]] = {
    "resumen": [
        "#menu-button",
        "#quick-search",
        "#account summary",
        "#refresh",
        "#queue-preview .queue-item",
        "#pr-overview .queue-count",
        "#search",
    ],
    "pull-requests": [
        "#unblock",
        "#processing-trigger",
        "#search",
    ],
    "releases": [
        ".actions .btn",
        ".policy-edit",
    ],
    "loops": [
        "#loop-select",
        "#loop-search",
        ".loop-filters button",
        ".loop-row input",
    ],
    "configuracion": ["#settings-view .view-tabs button", ".preference .btn"],
    "tareas": [
        ".task-source",
    ],
}

AUDIT_JS = """
(minPx) => {
  const selector = 'a, button, input, select, textarea, summary, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])';
  const els = Array.from(document.querySelectorAll(selector));
  const small = [];
  for (const el of els) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (el.closest('[hidden]') || el.closest('dialog:not([open])')) continue;
    const details = el.closest('details');
    if (details && !details.open && !el.closest('summary')) continue;
    if (rect.width < minPx || rect.height < minPx) {
      const id = el.id ? '#' + el.id : '';
      const cls = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\\s+/).join('.')
        : '';
      small.push({
        tag: el.tagName.toLowerCase(),
        id,
        cls,
        text: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.type || '').trim().slice(0, 40),
        w: Math.round(rect.width * 10) / 10,
        h: Math.round(rect.height * 10) / 10,
      });
    }
  }
  // A badge can clip inside its grid cell without widening the page.
  const clippedStatuses = Array.from(document.querySelectorAll('#queue-preview .queue-state, #queue-preview .queue-state span'))
    .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
    .map(el => el.textContent);
  const searchInputs = Array.from(document.querySelectorAll('.search input')).filter((el) => {
    const s = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.display !== 'none' && !el.closest('[hidden]') && r.width > 0 && r.height > 0;
  });
  const smallFonts = searchInputs
    .map((el) => ({ id: el.id, fontSize: parseFloat(window.getComputedStyle(el).fontSize) }))
    .filter((entry) => entry.fontSize < 16);
  return {
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    small,
    smallFonts,
    clippedStatuses,
  };
}
"""


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_server(url: str, timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as res:
                if res.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"Preview server did not become ready at {url}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="Existing dashboard URL (e.g. http://127.0.0.1:3181/dashboard)")
    args = parser.parse_args()

    proc: subprocess.Popen[bytes] | None = None
    try:
        if args.url:
            base_url = args.url.rstrip("/")
        else:
            repo_root = Path(__file__).resolve().parent.parent
            port = find_free_port()
            env = {**os.environ, "PREVIEW_PORT": str(port)}
            proc = subprocess.Popen(
                ["bun", "--no-env-file", "preview.ts"],
                cwd=str(repo_root),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            base_url = f"http://127.0.0.1:{port}/dashboard"
            wait_for_server(base_url)

        failures: list[str] = []
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            for vp_w, vp_h in VIEWPORTS:
                context = browser.new_context(viewport={"width": vp_w, "height": vp_h})
                page = context.new_page()
                for name, suffix in VIEWS:
                    page.goto(base_url + suffix, wait_until="networkidle")
                    page.wait_for_timeout(300)
                    view_failures: list[str] = []
                    res = page.evaluate(AUDIT_JS, MIN_TOUCH_PX)
                    if res["overflow"]:
                        view_failures.append(
                            f"{vp_w}x{vp_h} [{name}] horizontal overflow: "
                            f"scrollWidth={res['scrollWidth']} > clientWidth={res['clientWidth']}"
                        )
                    if res["small"]:
                        for item in res["small"]:
                            view_failures.append(
                                f"{vp_w}x{vp_h} [{name}] undersized {item['w']}x{item['h']} "
                                f"<{item['tag']}{item['id']}{item['cls']}> {item['text']!r}"
                            )
                    if res["clippedStatuses"]:
                        view_failures.append(
                            f"{vp_w}x{vp_h} [{name}] clipped queue status: {res['clippedStatuses']}"
                        )
                    if res["smallFonts"]:
                        view_failures.append(
                            f"{vp_w}x{vp_h} [{name}] mobile .search input font-size < 16px: {res['smallFonts']}"
                        )
                    selectors = REQUIRED_SELECTORS.get(name, [])
                    if name == "resumen":
                        page.click("#menu-button")
                        selectors = [*selectors, "#close-nav", "a.home", "nav a", ".scope-link"]
                    for sel in selectors:
                        matches = page.eval_on_selector_all(
                            sel,
                            """(els, minPx) => els
                                .filter(el => {
                                    const s = getComputedStyle(el);
                                    const r = el.getBoundingClientRect();
                                    return s.display !== 'none' && s.visibility !== 'hidden'
                                        && s.opacity !== '0' && !el.closest('[hidden]')
                                        && !el.closest('dialog:not([open])') && (r.width > 0 || r.height > 0);
                                })
                                .map(el => {
                                    const r = el.getBoundingClientRect();
                                    return { w: r.width, h: r.height, ok: r.width >= minPx && r.height >= minPx };
                                })""",
                            MIN_TOUCH_PX,
                        )
                        if not matches:
                            view_failures.append(
                                f"{vp_w}x{vp_h} [{name}] required selector not visible: {sel}"
                            )
                        elif any(not m["ok"] for m in matches):
                            view_failures.append(
                                f"{vp_w}x{vp_h} [{name}] selector below {MIN_TOUCH_PX}px: {sel} -> {matches}"
                            )
                    if name == "resumen":
                        page.click("#close-nav")
                    failures.extend(view_failures)
                    status = "FAIL" if view_failures else "OK"
                    print(
                        f"{status} {vp_w}x{vp_h} [{name}]: overflow={res['overflow']}, "
                        f"undersized={len(res['small'])}"
                    )
                context.close()
            browser.close()

        if failures:
            print("FAILURES:", file=sys.stderr)
            for f in failures:
                print(" -", f, file=sys.stderr)
            return 1
        print("All 6 mobile views passed 44x44px touch target and zero-overflow checks.")
        return 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
