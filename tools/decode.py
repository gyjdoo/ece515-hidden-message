#!/usr/bin/env python3
"""Independent decoder for ECE 515 Hidden Message Exchange PNGs.

Reads the hidden sentence straight from pixel values with Pillow — a second
implementation of the rule, handy for homework checks or for showing that
nothing but pixel parity is involved.

    pip install pillow
    python tools/decode.py photo.png [--bits]
"""
import sys
from PIL import Image

TILE, LEN_BITS = 16, 8


def read_bits(path):
    im = Image.open(path).convert("RGB")
    w, h = im.size
    px = im.load()
    cols, rows = w // TILE, h // TILE

    def bit(t):
        x0, y0 = (t % cols) * TILE, (t // cols) * TILE
        odd = sum(px[x0 + dx, y0 + dy][2] & 1 for dy in range(TILE) for dx in range(TILE))
        return 1 if odd > 128 else 0 if odd < 128 else None  # None = 128/128 tie

    return bit, cols * rows, (w, h)


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    bit, tiles, size = read_bits(sys.argv[1])
    to_byte = lambda bits: None if None in bits else int("".join(map(str, bits)), 2)

    length_bits = [bit(t) for t in range(LEN_BITS)]
    length = to_byte(length_bits)
    print(f"{size[0]}x{size[1]} px, {tiles} full 16x16 tiles")
    print(f"length field {''.join('?' if b is None else str(b) for b in length_bits)} = {length}")
    if length is None or LEN_BITS + 8 * length > tiles:
        sys.exit("No valid message found.")

    text = []
    for k in range(length):
        bits = [bit(LEN_BITS + 8 * k + i) for i in range(8)]
        v = to_byte(bits)
        ch = "?" if v is None else chr(v)
        text.append(ch)
        if "--bits" in sys.argv:
            print(f"letter {k + 1:3d}: {''.join('?' if b is None else str(b) for b in bits)} = {v} -> {ch!r}")
    print("message:", "".join(text))


if __name__ == "__main__":
    main()
