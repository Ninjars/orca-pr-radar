#!/usr/bin/env python3
"""Lays the showcase panel shots out as the catalog cover and screenshots.

Usage: scripts/compose-images.py <panel-dark.png> <panel-light.png>
Shots come from: orca plugin shot . --panel prs --scenario showcase --theme dark|light
"""

import sys

from PIL import Image, ImageDraw, ImageFont

FONT = "/System/Library/Fonts/HelveticaNeue.ttc"
LEGEND = [
    ("#f85149", "Fix", "Conflicts, failing checks, changes requested"),
    ("#d29922", "Reply / Review", "Comments waiting on you, reviews requested of you"),
    ("#3fb950", "Merge", "Approved and passing, ready to go"),
]
THEMES = {
    "dark": {"bg": "#0d1117", "text": "#e6edf3", "muted": "#8b949e", "border": "#30363d"},
    "light": {"bg": "#f6f8fa", "text": "#1f2328", "muted": "#59636e", "border": "#d1d9e0"},
}


def font(size, bold=False):
    return ImageFont.truetype(FONT, size, index=1 if bold else 0)


def compose(panel_path, theme, size, out):
    w, h = size
    s = w / 1280
    colors = THEMES[theme]
    img = Image.new("RGB", size, colors["bg"])
    draw = ImageDraw.Draw(img)

    panel = Image.open(panel_path).convert("RGB")
    scale = min((h - 80 * s) / panel.height, 1.6 * s)
    panel = panel.resize((round(panel.width * scale), round(panel.height * scale)), Image.LANCZOS)
    px, py = w - panel.width - round(64 * s), (h - panel.height) // 2
    radius = round(10 * s)
    mask = Image.new("L", panel.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, *panel.size), radius=radius, fill=255)
    img.paste(panel, (px, py), mask)
    draw.rounded_rectangle(
        (px - 1, py - 1, px + panel.width, py + panel.height), radius=radius, outline=colors["border"]
    )

    x, y = round(72 * s), round(200 * s)
    draw.text((x, y), "PR Radar", font=font(round(64 * s), bold=True), fill=colors["text"])
    y += round(96 * s)
    for line in ("Every open pull request you wrote or review,", "grouped by repository, flagged when it needs you."):
        draw.text((x, y), line, font=font(round(26 * s)), fill=colors["muted"])
        y += round(38 * s)
    y += round(48 * s)
    for color, label, detail in LEGEND:
        r = round(9 * s)
        draw.ellipse((x, y + round(6 * s), x + 2 * r, y + round(6 * s) + 2 * r), fill=color)
        draw.text((x + round(36 * s), y), label, font=font(round(26 * s), bold=True), fill=colors["text"])
        draw.text((x + round(36 * s), y + round(34 * s)), detail, font=font(round(21 * s)), fill=colors["muted"])
        y += round(86 * s)

    img.save(out, optimize=True)


if __name__ == "__main__":
    dark, light = sys.argv[1:3]
    compose(dark, "dark", (1600, 1000), "assets/cover.png")
    compose(dark, "dark", (1280, 800), "assets/screenshot-dark.png")
    compose(light, "light", (1280, 800), "assets/screenshot-light.png")
