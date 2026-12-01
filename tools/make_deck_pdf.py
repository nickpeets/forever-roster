#!/usr/bin/env python3
"""Turn one order's card images into the single PDF SuperiorPOD asks for.

Their file guide: one multi-page PDF per deck, one card per page, all faces first,
then all backs (unique backs: an 18-card deck is pages 1-18 faces, 19-36 backs).
Page size is the poker canvas with bleed: 2.625 x 3.625 in.

Usage: make_deck_pdf.py <folder with NN-name-front.png / NN-name-back.png> <out.pdf>
"""
import io, sys, pathlib
import img2pdf
from PIL import Image

W_IN, H_IN = 2.625, 3.625

def rgb_png(path):
    im = Image.open(path)
    if abs(im.width / im.height - W_IN / H_IN) > 0.002:
        sys.exit(f"{path.name}: {im.width}x{im.height} is not the SuperiorPOD card shape")
    if im.width / W_IN < 300:
        sys.exit(f"{path.name}: under 300 dpi")
    buf = io.BytesIO(); im.convert("RGB").save(buf, "PNG"); return buf.getvalue()

def main(src, out):
    src = pathlib.Path(src)
    fronts = sorted(src.glob("*-front.png")); backs = sorted(src.glob("*-back.png"))
    if not fronts or len(fronts) != len(backs):
        sys.exit(f"need matching fronts and backs, found {len(fronts)} and {len(backs)}")
    layout = img2pdf.get_layout_fun((img2pdf.in_to_pt(W_IN), img2pdf.in_to_pt(H_IN)))
    with open(out, "wb") as f:
        f.write(img2pdf.convert([rgb_png(p) for p in fronts + backs], layout_fun=layout))
    print(f"{out}: {len(fronts)} faces then {len(backs)} backs")

if __name__ == "__main__":
    if len(sys.argv) != 3: sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
