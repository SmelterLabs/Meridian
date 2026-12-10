"""Render the Meridian app icon (apps/ui/public/meridian-192.png and -512.png).

Royal-blue rounded tile, a thin gold ring, and a white four-point compass star with a gold
north point: Meridian is the reference line you navigate by. Drawn at 4x and downsampled so
edges stay clean at 192 px. Run from the repo root: python scripts/make-icon.py
"""
import math
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "apps", "ui", "public")

ROYAL = (36, 71, 214)        # royal blue tile
ROYAL_DEEP = (22, 46, 150)   # soft inner shade at the bottom edge
GOLD = (245, 197, 66)
WHITE = (255, 255, 255)


def render(size: int) -> Image.Image:
    s = size * 4  # supersample
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Tile: maskable icons are cropped to a circle/rounded square by the OS, so keep the
    # art inside the middle 80 %.
    radius = int(s * 0.22)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=radius, fill=ROYAL)
    # A smooth top-to-bottom darkening gives the tile depth; clipped to the rounded shape.
    grad = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grad)
    for y in range(s):
        t = y / (s - 1)
        alpha = int(150 * (t ** 1.6))
        gd.line((0, y, s - 1, y), fill=ROYAL_DEEP + (alpha,))
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, s - 1, s - 1), radius=radius, fill=255)
    img = Image.composite(Image.alpha_composite(img, grad), img, mask)
    d = ImageDraw.Draw(img)

    cx = cy = s / 2
    # Gold ring: the horizon / compass rose rim.
    ring_r = s * 0.36
    ring_w = max(2, int(s * 0.018))
    d.ellipse((cx - ring_r, cy - ring_r, cx + ring_r, cy + ring_r), outline=GOLD, width=ring_w)

    # Four-point star: long N/S points, shorter E/W, each point a kite of two triangles so
    # the left and right halves shade differently (white and a soft blue-white).
    long_r = s * 0.30
    short_r = s * 0.19
    waist = s * 0.055
    shade = (214, 224, 255)

    def point(angle_deg: float, length: float, color_left, color_right):
        a = math.radians(angle_deg)
        tip = (cx + length * math.sin(a), cy - length * math.cos(a))
        # waist corners are perpendicular to the point direction
        px, py = math.cos(a), math.sin(a)  # perpendicular unit vector
        left = (cx - waist * px, cy - waist * py)
        right = (cx + waist * px, cy + waist * py)
        d.polygon([tip, left, (cx, cy)], fill=color_left)
        d.polygon([tip, (cx, cy), right], fill=color_right)

    point(0, long_r, GOLD, (222, 176, 52))        # north, gold
    point(180, long_r, WHITE, shade)
    point(90, short_r, WHITE, shade)
    point(270, short_r, shade, WHITE)

    # Centre pin
    pin = s * 0.028
    d.ellipse((cx - pin, cy - pin, cx + pin, cy + pin), fill=ROYAL)

    return img.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    for size in (192, 512):
        path = os.path.join(OUT, f"meridian-{size}.png")
        render(size).save(path, optimize=True)
        print("wrote", path)
