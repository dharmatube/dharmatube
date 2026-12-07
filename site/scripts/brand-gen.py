#!/usr/bin/env python3
"""Writes the four 2026-11 DharmaTube logo drafts to public/brand/options/<a|b|c|d>/ as outlined SVG (no font needed to
view). Fonts come in by argument, they are not in the repo: Inter static woff files and the Literata variable woff2 from
fontsource. Usage: python3 scripts/brand-gen.py <inter-700.woff> <inter-300.woff> <literata-wght.woff2>
These are drafts only, not published. The installed mark since 2026-12-07 is the bodhi leaf:
public/brand/logo.svg, logo-dark.svg, icon.svg, icon-mono.svg, public/favicon.svg and the app tile sources in brand-src/,
which `node scripts/brand-png.mjs` rasterises. Its wordmark is the one outlined here (Inter 700 + 300)."""
import math
import sys
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

OUT = Path(__file__).resolve().parent.parent / "public" / "brand" / "options"
SAFFRON = "#D9730B"
SAFFRON_DARK = "#E88A1E"  # the same block on near-black
INK = "#1F1A13"
PAPER = "#F6EFE2"


def text_path(font: TTFont, s: str, size: float, x: float, baseline: float, tracking: float = 0.0):
    """SVG path data for s, plus the x where the run ends. Kerning is left to the tracking value on purpose: these are
    short runs and the sidebearings of both faces hold up."""
    gs = font.getGlyphSet()
    cmap = font.getBestCmap()
    upem = font["head"].unitsPerEm
    k = size / upem
    parts = []
    for ch in s:
        name = cmap[ord(ch)]
        pen = SVGPathPen(gs, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip("."))
        gs[name].draw(TransformPen(pen, (k, 0, 0, -k, x, baseline)))
        parts.append(pen.getCommands())
        x += gs[name].width * k + tracking
    return "".join(parts), x


def rect(w, h, r):
    return f"M{r} 0H{w - r}A{r} {r} 0 0 1 {w} {r}V{h - r}A{r} {r} 0 0 1 {w - r} {h}H{r}A{r} {r} 0 0 1 0 {h - r}V{r}A{r} {r} 0 0 1 {r} 0Z"


def wheel(cx, cy, r, stroke, color):
    """Dharma wheel: rim, eight spokes, hub. Eight is the count that matters."""
    spokes = "".join(
        f'<line x1="{cx}" y1="{cy}" x2="{cx + r * math.cos(i * math.pi / 4 + math.pi / 8):.2f}" y2="{cy + r * math.sin(i * math.pi / 4 + math.pi / 8):.2f}"/>'
        for i in range(8)
    )
    return (
        f'<g fill="none" stroke="{color}" stroke-width="{stroke}" stroke-linecap="round"><circle cx="{cx}" cy="{cy}" r="{r}"/>{spokes}</g>'
        f'<circle cx="{cx}" cy="{cy}" r="{stroke * 1.35:.2f}" fill="{color}"/>'
    )


def svg(w, h, body, title="DharmaTube"):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.2f} {h}" width="{w:.2f}" height="{h}"><title>{title}</title>{body}</svg>\n'


def write(opt, logo_light, logo_dark, icon):
    d = OUT / opt
    d.mkdir(parents=True, exist_ok=True)
    (d / "logo.svg").write_text(logo_light)
    (d / "logo-dark.svg").write_text(logo_dark)
    (d / "icon.svg").write_text(icon)


def sans_word(bold, light, x):
    d1, x1 = text_path(bold, "Dharma", 82.5, x, 80, -1.6)
    d2, x2 = text_path(light, "Tube", 82.5, x1 + 1.0, 80, -1.0)
    return d1, d2, x2


def main(inter_bold, inter_light, literata):
    bold, light = TTFont(inter_bold), TTFont(inter_light)
    tri = 'M52.48 27L92.32 50L52.48 73Z'

    # A: the FashionTube pattern in saffron
    d1, d2, x2 = sans_word(bold, light, 151)
    block = f'<path fill="{{c}}" d="{rect(140, 100, 28)}"/><path fill="#FFFFFF" d="{tri}"/>'
    a_icon = svg(100, 100, f'<path fill="{SAFFRON}" d="M21.88 12.5H78.12A21.88 21.88 0 0 1 100 34.38V65.62A21.88 21.88 0 0 1 78.12 87.5H21.88A21.88 21.88 0 0 1 0 65.62V34.38A21.88 21.88 0 0 1 21.88 12.5Z"/><path fill="#FFFFFF" d="M37.5 31.25L69.98 50L37.5 68.75Z"/>')
    word = lambda c: f'<path fill="{c}" d="{d1}"/><path fill="{c}" d="{d2}"/>'
    write("a", svg(x2 + 2, 100, block.format(c=SAFFRON) + word(INK)), svg(x2 + 2, 100, block.format(c=SAFFRON_DARK) + word(PAPER)), a_icon)

    # B: square block with a white eight-spoke wheel
    d1, d2, x2 = sans_word(bold, light, 112)
    block = lambda c: f'<path fill="{c}" d="{rect(100, 100, 24)}"/>' + wheel(50, 50, 31, 6.4, "#FFFFFF")
    write("b", svg(x2 + 2, 100, block(SAFFRON) + word(INK)), svg(x2 + 2, 100, block(SAFFRON_DARK) + word(PAPER)), svg(100, 100, block(SAFFRON)))

    # C: type only, in the page's own serif, with a small saffron play mark standing in for a logo block
    fat = instancer.instantiateVariableFont(TTFont(literata), {"wght": 640})
    thin = instancer.instantiateVariableFont(TTFont(literata), {"wght": 320})
    t1, x1 = text_path(fat, "Dharma", 88, 42, 80, -1.2)
    t2, x2 = text_path(thin, "Tube", 88, x1 + 1.5, 80, -0.6)
    mark = lambda c: f'<path fill="{c}" d="M2 38.5a3.5 3.5 0 0 1 5.25-3l22 12.7a3.5 3.5 0 0 1 0 6.06l-22 12.7a3.5 3.5 0 0 1-5.25-3Z"/>'
    tword = lambda c: f'<path fill="{c}" d="{t1}"/><path fill="{c}" d="{t2}"/>'
    c_icon = svg(100, 100, f'<rect width="100" height="100" rx="24" fill="{PAPER}"/><path fill="{SAFFRON}" d="M33 26.5a4 4 0 0 1 6-3.46l39 23a4 4 0 0 1 0 6.92l-39 23a4 4 0 0 1-6-3.46Z"/>')
    write("c", svg(x2 + 2, 100, mark(SAFFRON) + tword(INK)), svg(x2 + 2, 100, mark(SAFFRON_DARK) + tword(PAPER)), c_icon)

    # D: a saffron disc: eight short spokes around a play triangle, so the hub of the wheel is the play button
    ticks = "".join(
        f'<line x1="{50 + 33 * math.cos(i * math.pi / 4 + math.pi / 8):.2f}" y1="{50 + 33 * math.sin(i * math.pi / 4 + math.pi / 8):.2f}" x2="{50 + 42 * math.cos(i * math.pi / 4 + math.pi / 8):.2f}" y2="{50 + 42 * math.sin(i * math.pi / 4 + math.pi / 8):.2f}"/>'
        for i in range(8)
    )
    disc = lambda c: f'<circle cx="50" cy="50" r="50" fill="{c}"/><g stroke="#FFFFFF" stroke-width="6.4" stroke-linecap="round">{ticks}</g><path fill="#FFFFFF" d="M40 32.5L67 50L40 67.5Z"/>'
    d1, d2, x2 = sans_word(bold, light, 112)
    write("d", svg(x2 + 2, 100, disc(SAFFRON) + word(INK)), svg(x2 + 2, 100, disc(SAFFRON_DARK) + word(PAPER)), svg(100, 100, disc(SAFFRON)))


if __name__ == "__main__":
    main(*sys.argv[1:4])
