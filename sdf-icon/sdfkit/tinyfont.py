"""Tiny 3x5 bitmap font for numeric preview annotations.

Only uppercase letters, digits and a few symbols are defined.  The goal is
legible labels inside generated PNG previews without any font dependency.
"""

_GLYPHS = {
    " ": ("   ", "   ", "   ", "   ", "   "),
    "0": ("###", "# #", "# #", "# #", "###"),
    "1": (" # ", "## ", " # ", " # ", " # "),
    "2": ("###", "  #", " # ", "#  ", "###"),
    "3": ("###", "  #", "###", "  #", "###"),
    "4": ("# #", "###", "  #", "  #", "  #"),
    "5": ("###", "#  ", "###", "  #", "###"),
    "6": ("###", "#  ", "###", "# #", "###"),
    "7": ("###", "  #", "  #", "  #", "  #"),
    "8": ("###", "# #", "###", "# #", "###"),
    "9": ("###", "# #", "###", "  #", "###"),
    "A": (" # ", "# #", "###", "# #", "# #"),
    "B": ("## ", "# #", "## ", "# #", "## "),
    "C": (" ###", "#  ", "#  ", "#  ", " ###"),
    "D": ("## ", "# #", "# #", "# #", "## "),
    "E": ("###", "#  ", "## ", "#  ", "###"),
    "F": ("###", "#  ", "## ", "#  ", "#  "),
    "G": (" ###", "#  ", "# #", "# #", " ##"),
    "H": ("# #", "# #", "###", "# #", "# #"),
    "I": ("###", " # ", " # ", " # ", "###"),
    "J": ("  #", "  #", "  #", "# #", "## "),
    "K": ("# #", "# #", "## ", "# #", "# #"),
    "L": ("#  ", "#  ", "#  ", "#  ", "###"),
    "M": ("# #", "###", "# #", "# #", "# #"),
    "N": ("# #", "# #", "## ", "# #", "# #"),
    "O": ("###", "# #", "# #", "# #", "###"),
    "P": ("###", "# #", "## ", "#  ", "#  "),
    "Q": ("###", "# #", "# #", "# #", "## "),
    "R": ("###", "# #", "## ", "# #", "#  "),
    "S": ("###", "#  ", "###", "  #", "###"),
    "T": ("###", " # ", " # ", " # ", " # "),
    "U": ("# #", "# #", "# #", "# #", "###"),
    "V": ("# #", "# #", "# #", "# #", " # "),
    "W": ("# #", "# #", "# #", "###", "# #"),
    "X": ("# #", "# #", " # ", "# #", "# #"),
    "Y": ("# #", "# #", " # ", " # ", " # "),
    "Z": ("###", "  #", " # ", "#  ", "###"),
    "+": ("   ", " # ", "###", " # ", "   "),
    "-": ("   ", "   ", "###", "   ", "   "),
    ".": ("   ", "   ", "   ", "   ", " # "),
    ",": ("   ", "   ", "   ", " # ", " # "),
    "/": ("  #", "  #", " # ", "#  ", "#  "),
    ":": ("   ", " # ", "   ", " # ", "   "),
    "=": ("   ", "###", "   ", "###", "   "),
    "%": ("# #", " # ", "   ", " # ", "# #"),
    "(": (" # ", "#  ", "#  ", "#  ", " # "),
    ")": (" # ", "  #", "  #", "  #", " # "),
    "?": ("###", "  #", " # ", "   ", " # "),
}


def glyph_rows(ch):
    return _GLYPHS.get(ch, _GLYPHS["?"])


def text_width(text, scale=2, spacing=1):
    if not text:
        return 0
    return len(text) * (3 * scale + spacing * scale) - spacing * scale


def text_height(scale=2):
    return 5 * scale


def draw_text(image, x, y, text, colour=(255, 255, 255), scale=2, spacing=1, background=None):
    """Draw ``text`` into an :class:`sdfkit.pngcodec.Image` (RGBA8)."""
    if background is not None:
        w = text_width(text.upper(), scale, spacing)
        h = text_height(scale)
        for yy in range(y - scale, y + h + scale):
            if yy < 0 or yy >= image.height:
                continue
            for xx in range(x - scale, x + w + scale):
                if xx < 0 or xx >= image.width:
                    continue
                o = (yy * image.width + xx) * 4
                image.pixels[o:o + 4] = bytes((background[0], background[1],
                                               background[2], 255))
    pen = x
    for ch in text.upper():
        rows = glyph_rows(ch)
        for ry, row in enumerate(rows):
            for rx, cell in enumerate(row):
                if cell != "#":
                    continue
                for sy in range(scale):
                    for sx in range(scale):
                        px = pen + rx * scale + sx
                        py = y + ry * scale + sy
                        if px < 0 or py < 0 or px >= image.width or py >= image.height:
                            continue
                        o = (py * image.width + px) * 4
                        image.pixels[o:o + 4] = bytes((colour[0], colour[1], colour[2], 255))
        pen += 3 * scale + spacing * scale
    return text_width(text.upper(), scale, spacing)
