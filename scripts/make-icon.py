#!/usr/bin/env python3
"""Render the tracked Sekaiju brand SVGs into the desktop icon assets.

The SVG sources live in ``docs/assets/guanyuan-qianshu``. This script rasterizes
them through an installed Chromium/Chrome/Edge (or Playwright's bundled
Chromium) with Pillow deriving every platform format:

  apps/desktop/build/icon_1024.png          canonical 1024px app icon
  apps/desktop/build/icon.png               512px Linux/Windows package icon
  apps/desktop/build/icon.ico               multi-size Windows icon
  apps/desktop/build/icon.icns              macOS application icon
  apps/desktop/build/tray-icon-mac.png      transparent macOS template mask
  apps/desktop/build/logo_dark.png          legacy 1254px dark logo
  apps/desktop/src/assets/brand/logo-dark.png
  apps/desktop/src/assets/brand/logo-light.png

Run: python3 scripts/make-icon.py [--browser <path>]
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "docs" / "assets" / "guanyuan-qianshu"
BUILD = ROOT / "apps" / "desktop" / "build"
BRAND = ROOT / "apps" / "desktop" / "src" / "assets" / "brand"


def find_browser(explicit: str | None) -> str:
    candidates = [explicit, os.environ.get("SEKAIJU_BROWSER")]
    candidates += [
        shutil.which(name)
        for name in ("chrome", "chromium", "chromium-browser", "google-chrome", "msedge")
    ]
    if sys.platform == "win32":
        candidates += [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ]
        playwright = Path.home() / "AppData" / "Local" / "ms-playwright"
        if playwright.is_dir():
            candidates += [
                str(path)
                for pattern in (
                    "chromium-*/chrome-win64/chrome.exe",
                    "chromium_headless_shell-*/chrome-headless-shell-win64/chrome-headless-shell.exe",
                )
                for path in sorted(playwright.glob(pattern), reverse=True)
            ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return str(candidate)
    raise SystemExit(
        "No Chromium/Chrome/Edge executable found; pass --browser <path> or set SEKAIJU_BROWSER."
    )


def render_svg(browser: str, svg: Path, target: Path, width: int, height: int) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="sekaiju-brand-") as temp:
        temp_dir = Path(temp)
        html = temp_dir / "render.html"
        html.write_text(
            "<!doctype html><html><head><style>"
            "html,body{margin:0;padding:0;background:transparent;overflow:hidden}"
            f"img{{display:block;width:{width}px;height:{height}px}}"
            f'</style></head><body><img src="{svg.as_uri()}"></body></html>',
            encoding="utf-8",
        )
        screenshot = temp_dir / "shot.png"
        result = subprocess.run(
            [
                browser,
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--hide-scrollbars",
                "--default-background-color=00000000",
                f"--window-size={width},{height}",
                f"--screenshot={screenshot}",
                html.as_uri(),
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )
        if not screenshot.is_file():
            raise SystemExit(
                f"Headless browser failed to render {svg.name}:\n{result.stderr[-2000:]}"
            )
        with Image.open(screenshot) as image:
            rendered = image.convert("RGBA")
        if rendered.size != (width, height):
            raise SystemExit(f"Unexpected render size for {svg.name}: {rendered.size}")
        rendered.save(target)


def template_mask(mark: Image.Image, size: int = 1024) -> Image.Image:
    """Convert the dark-background mark into a black template image with alpha."""
    rgba = mark.convert("RGBA")
    channels = rgba.split()
    # Use the strongest colour channel so green strokes and light node rings are
    # both retained while the dark node interiors become transparent cut-outs.
    strength = ImageChops.lighter(ImageChops.lighter(channels[0], channels[1]), channels[2])
    alpha = strength.point(lambda value: max(0, min(255, int((value - 32) * 255 / 190))))
    alpha = ImageChops.multiply(alpha, channels[3])
    mask = Image.new("L", rgba.size, 0)
    mask.paste(alpha)
    bounds = mask.getbbox()
    if bounds is None:
        raise SystemExit("The tray mark rendered empty.")
    glyph = mask.crop(bounds)
    glyph_size = int(size * 0.75)
    glyph = glyph.resize((glyph_size, glyph_size), Image.LANCZOS)
    centered = Image.new("L", (size, size), 0)
    offset = (size - glyph_size) // 2
    centered.paste(glyph, (offset, offset))
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.putalpha(centered)
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", help="Chromium/Chrome/Edge executable path")
    args = parser.parse_args()
    browser = find_browser(args.browser)
    BUILD.mkdir(parents=True, exist_ok=True)
    BRAND.mkdir(parents=True, exist_ok=True)

    windows_icon = BUILD / "icon.ico"
    package_icon = BUILD / "icon.png"
    icns_icon = BUILD / "icon.icns"
    tray_icon_mac_path = BUILD / "tray-icon-mac.png"

    with tempfile.TemporaryDirectory(prefix="sekaiju-brand-masters-") as temp:
        master_path = Path(temp) / "icon_1024.png"
        render_svg(browser, ASSETS / "icon.svg", master_path, 1024, 1024)
        with Image.open(master_path) as image:
            master = image.convert("RGBA")
        master.save(BUILD / "icon_1024.png")
        master.resize((512, 512), Image.LANCZOS).save(package_icon)
        master.save(
            windows_icon,
            format="ICO",
            sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
        )
        master.save(icns_icon, format="ICNS")
        master.resize((1254, 1254), Image.LANCZOS).save(BUILD / "logo_dark.png")

        dark_mark_path = Path(temp) / "mark-on-dark.png"
        light_mark_path = Path(temp) / "mark-on-light.png"
        render_svg(browser, ASSETS / "mark-on-dark.svg", dark_mark_path, 1024, 1024)
        render_svg(browser, ASSETS / "mark-on-light.svg", light_mark_path, 1024, 1024)
        with Image.open(dark_mark_path) as dark_image:
            dark_large = dark_image.convert("RGBA")
            tray = template_mask(dark_large)
            dark_large.resize((192, 192), Image.LANCZOS).save(BRAND / "logo-dark.png")
            tray.save(tray_icon_mac_path)
        with Image.open(light_mark_path) as light_image:
            light_image.convert("RGBA").resize((192, 192), Image.LANCZOS).save(
                BRAND / "logo-light.png"
            )

    print(f"used {ASSETS / 'icon.svg'}")
    print(f"wrote {BUILD / 'icon_1024.png'}")
    print(f"wrote {windows_icon}")
    print(f"wrote {package_icon}")
    print(f"wrote {icns_icon}")
    print(f"wrote {tray_icon_mac_path}")
    print(f"wrote {BRAND / 'logo-dark.png'}")
    print(f"wrote {BRAND / 'logo-light.png'}")


if __name__ == "__main__":
    main()
