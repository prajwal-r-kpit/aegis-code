#!/usr/bin/env python3
"""Generate the provisional Aegis Code icons without macOS-only tooling."""

from pathlib import Path
import shutil

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
COLORS = {"dev": "#155e75", "nightly": "#4338ca", "prod": "#111827"}
PREFIXES = {"dev": "blueprint", "nightly": "nightly", "prod": "t3-black"}
SVG = '''<svg width="128" height="128" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">
  <title>Aegis Code</title>
  <g transform="translate(24 24) scale(1.25)" fill="white" fill-rule="evenodd">
    <path d="M32 3 57 13v19c0 14-10 23-25 29C17 55 7 46 7 32V13L32 3Zm0 7L14 17v15c0 10 7 18 18 23 11-5 18-13 18-23V17L32 10Z"/>
    <path d="m32 17 14 27h-8l-2-5h-8l-2 5h-8l14-27Zm0 12-2 5h4l-2-5Z"/>
  </g>
</svg>
'''


def render(size, color, macos=False):
    scale = 4
    image = Image.new("RGBA", (size * scale, size * scale))
    draw = ImageDraw.Draw(image)
    inset = size * scale * (100 / 1024 if macos else 0)
    edge = size * scale - inset
    draw.rounded_rectangle((inset, inset, edge - 1, edge - 1), radius=(edge - inset) * 0.22, fill=color)
    unit = (edge - inset) * 0.012
    offset = (size * scale - 64 * unit) / 2

    def polygon(points, fill):
        draw.polygon([(offset + x * unit, offset + y * unit) for x, y in points], fill=fill)

    polygon([(32, 3), (57, 13), (57, 32), (55, 41), (50, 49), (42, 56), (32, 61),
             (22, 56), (14, 49), (9, 41), (7, 32), (7, 13)], "white")
    polygon([(32, 10), (50, 17), (50, 32), (48, 39), (43, 47), (32, 55),
             (21, 47), (16, 39), (14, 32), (14, 17)], color)
    polygon([(32, 17), (46, 44), (38, 44), (36, 39), (28, 39), (26, 44), (18, 44)], "white")
    polygon([(32, 29), (30, 34), (34, 34)], color)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def main():
    logo = SVG.replace('<title>Aegis Code</title>', '<title>Aegis Code</title><rect width="128" height="128" rx="28" fill="#111827"/>')
    (ROOT / "assets" / "prod" / "logo.svg").write_text(logo)
    for variant, color in COLORS.items():
        directory = ROOT / "assets" / variant
        (directory / "app-icon.icon" / "Assets" / "text.svg").write_text(SVG)
        prefix = PREFIXES[variant]
        base = "black" if variant == "prod" else prefix
        icon = render(1024, color)
        for platform in ("ios", "universal"):
            icon.save(directory / f"{base}-{platform}-1024.png")
        render(1024, color, macos=True).save(directory / f"{base}-macos-1024.png")
        for label, size in (("favicon-16x16", 16), ("favicon-32x32", 32),
                            ("apple-touch-180", 180), ("icon-192x192", 192), ("icon-512x512", 512)):
            render(size, color).save(directory / f"{prefix}-web-{label}.png")
        icon.save(directory / f"{prefix}-web-favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
        icon.save(directory / f"{prefix}-windows.ico", sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])

    public = ROOT / "apps" / "web" / "public"
    for source, target in (("favicon.ico", "favicon.ico"), ("favicon-16x16.png", "favicon-16x16.png"),
                           ("favicon-32x32.png", "favicon-32x32.png"), ("apple-touch-180.png", "apple-touch-icon.png"),
                           ("icon-192x192.png", "icon-192x192.png"), ("icon-512x512.png", "icon-512x512.png")):
        shutil.copyfile(ROOT / "assets" / "dev" / f"blueprint-web-{source}", public / target)


if __name__ == "__main__":
    main()
