#!/usr/bin/env python3
"""Writes the 3D layer's test environment maps. Self-made, CC0.

    studio.hdr  128x64 equirectangular Radiance picture, linear light: a dim
                blue sky over a warm dark floor, a bright key softbox above and
                toward +x, a blue fill toward -x and a thin rim light behind.
    studio.exr  the same picture as OpenEXR: half floats, scan lines, ZIP
                compressed. It holds the values `studio.hdr` rounds to 8 bits.
    tiles.exr   16x8 OpenEXR picture in 32-bit floats and 6x6 tiles (so the
                tiles at the right and the bottom are cut), ZIP compressed,
                with an alpha channel. The texel (x, y) is red x / 4, green
                y / 2, blue 2 to the power x - 4; (15, 7) is red 1e9, which no
                half can hold, and (0, 7) is green -1.
    flat.png    16x8 equirectangular sRGB picture of plain white: a white
                furnace, which lights a white surface to its own colour.
    bands.png   64x32 equirectangular sRGB picture of four vertical bands, one
                centred on each horizontal direction: red toward -x, green
                toward -z, blue toward +x, yellow toward +z.

    python3 make_env.py

The layout is the one `scene3d::environment` documents: the centre of the
picture is toward +x, the top is +y, and the picture runs counter-clockwise
seen from above.
"""
import math
import struct
import zlib


def direction(x, y, w, h):
    """The world direction the texel (x, y) of a w x h picture looks at."""
    u, v = (x + 0.5) / w, (y + 0.5) / h
    azimuth = (u - 0.5) * 2 * math.pi
    elevation = (0.5 - v) * math.pi
    return (
        math.cos(elevation) * math.cos(azimuth),
        math.sin(elevation),
        math.cos(elevation) * math.sin(azimuth),
    )


def rgbe(r, g, b):
    m = max(r, g, b)
    if m < 1e-32:
        return (0, 0, 0, 0)
    mantissa, exponent = math.frexp(m)
    scale = mantissa * 256.0 / m
    return (int(r * scale), int(g * scale), int(b * scale), exponent + 128)


def softbox(d, centre, size, power):
    """1 inside a soft round light toward `centre` of angular radius `size`."""
    dot = sum(a * b for a, b in zip(d, centre))
    angle = math.acos(max(-1.0, min(1.0, dot)))
    return power * max(0.0, 1.0 - angle / size) ** 0.5 if angle < size else 0.0


def normalised(v):
    n = math.sqrt(sum(c * c for c in v))
    return tuple(c / n for c in v)


def studio_light(w, h):
    """The studio picture's rows of (r, g, b), linear light."""
    key = normalised((1.0, 0.9, 0.4))
    fill = normalised((-1.0, 0.2, -0.3))
    rim = normalised((-0.2, 0.4, 1.0))
    rows = []
    for y in range(h):
        row = []
        for x in range(w):
            d = direction(x, y, w, h)
            up = d[1]
            if up >= 0:
                t = up ** 0.6
                r, g, b = 0.55 * (1 - t) + 0.12 * t, 0.62 * (1 - t) + 0.2 * t, 0.75 * (1 - t) + 0.45 * t
            else:
                t = (-up) ** 0.5
                r, g, b = 0.35 * (1 - t) + 0.05 * t, 0.3 * (1 - t) + 0.04 * t, 0.26 * (1 - t) + 0.035 * t
            k = softbox(d, key, 0.5, 14.0)
            f = softbox(d, fill, 0.6, 2.5)
            m = softbox(d, rim, 0.25, 6.0)
            row.append((r + k + 0.35 * f + m, g + 0.95 * k + 0.55 * f + m, b + 0.8 * k + f + m))
        rows.append(row)
    return rows


def studio(w=128, h=64):
    rows = []
    for light in studio_light(w, h):
        row = b""
        for x, (r, g, b) in enumerate(light):
            px = rgbe(r, g, b)
            # A flat scanline must not start like a run-length encoded one.
            if x == 0 and px[0] == 2 and px[1] == 2 and px[2] < 128:
                px = (px[0], px[1] + 1, px[2], px[3])
            row += bytes(px)
        rows.append(row)
    header = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n" + f"-Y {h} +X {w}\n".encode()
    return header + b"".join(rows)


def exr(rows, names, sample, tile=None):
    """An OpenEXR file of one part and one level, ZIP compressed.

    `rows` holds a tuple per pixel with one value per channel, in the order of
    `names`; `sample` is "e" for half floats and "f" for 32-bit ones. With
    `tile`, the picture is stored in tiles of that many pixels a side, and
    otherwise in blocks of 16 scan lines.
    """
    w, h = len(rows[0]), len(rows)
    # A file lists its channels by name, and stores them in that order.
    order = sorted(range(len(names)), key=lambda c: names[c])

    def attribute(name, kind, value):
        return name.encode() + b"\0" + kind.encode() + b"\0" + struct.pack("<i", len(value)) + value

    def packed(x0, y0, x1, y1):
        """The pixels of a rectangle: line by line, and channel by channel in a line."""
        raw = b""
        for y in range(y0, y1):
            for c in order:
                raw += struct.pack(f"<{x1 - x0}{sample}", *(rows[y][x][c] for x in range(x0, x1)))
        # OpenEXR's ZIP: the odd bytes after the even ones, each byte as its difference from the one before.
        mixed = raw[0::2] + raw[1::2]
        delta = bytes([mixed[0]]) + bytes((mixed[i] - mixed[i - 1] + 128) & 255 for i in range(1, len(mixed)))
        deflated = zlib.compress(delta, 9)
        # A block that does not shrink is stored as it is.
        return deflated if len(deflated) < len(raw) else raw

    channels = b"".join(
        names[c].encode() + b"\0" + struct.pack("<iB3xii", {"e": 1, "f": 2}[sample], 0, 1, 1) for c in order
    )
    window = struct.pack("<4i", 0, 0, w - 1, h - 1)
    header = (
        attribute("channels", "chlist", channels + b"\0")
        + attribute("compression", "compression", b"\x03")
        + attribute("dataWindow", "box2i", window)
        + attribute("displayWindow", "box2i", window)
        + attribute("lineOrder", "lineOrder", b"\0")
        + attribute("pixelAspectRatio", "float", struct.pack("<f", 1.0))
        + attribute("screenWindowCenter", "v2f", struct.pack("<2f", 0.0, 0.0))
        + attribute("screenWindowWidth", "float", struct.pack("<f", 1.0))
    )
    if tile:
        header += attribute("tiles", "tiledesc", struct.pack("<IIB", tile, tile, 0))
        chunks = []
        for ty, y in enumerate(range(0, h, tile)):
            for tx, x in enumerate(range(0, w, tile)):
                data = packed(x, y, min(x + tile, w), min(y + tile, h))
                chunks.append(struct.pack("<5i", tx, ty, 0, 0, len(data)) + data)
    else:
        chunks = []
        for y in range(0, h, 16):
            data = packed(0, y, w, min(y + 16, h))
            chunks.append(struct.pack("<2i", y, len(data)) + data)
    # The magic number, then version 2 with the "tiled" bit.
    head = b"\x76\x2f\x31\x01" + struct.pack("<I", 2 | (0x200 if tile else 0)) + header + b"\0"
    offsets, at = [], len(head) + 8 * len(chunks)
    for chunk in chunks:
        offsets.append(at)
        at += len(chunk)
    return head + struct.pack(f"<{len(chunks)}Q", *offsets) + b"".join(chunks)


def studio_exr(w=128, h=64):
    return exr(studio_light(w, h), "RGB", "e")


def tiles_exr(w=16, h=8):
    rows = [[(x / 4, y / 2, 2.0 ** (x - 4), 0.5) for x in range(w)] for y in range(h)]
    rows[7][15] = (1e9, 3.5, 2048.0, 0.5)
    rows[7][0] = (0.0, -1.0, 0.0625, 0.5)
    return exr(rows, "RGBA", "f", tile=6)


def png(w, h, rgb_rows):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    raw = b"".join(b"\x00" + row for row in rgb_rows)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def bands(w=64, h=32):
    colours = [(230, 40, 40), (40, 200, 60), (50, 80, 235), (240, 220, 50)]
    row = b""
    for x in range(w):
        u = (x + 0.5) / w
        # Band k is centred on u = k / 4: -x (0), -z (0.25), +x (0.5), +z (0.75).
        row += bytes(colours[int((u + 0.125) * 4) % 4])
    return png(w, h, [row] * h)


def flat(w=16, h=8):
    return png(w, h, [b"\xff" * 3 * w] * h)


if __name__ == "__main__":
    open("studio.hdr", "wb").write(studio())
    open("studio.exr", "wb").write(studio_exr())
    open("tiles.exr", "wb").write(tiles_exr())
    open("flat.png", "wb").write(flat())
    open("bands.png", "wb").write(bands())
