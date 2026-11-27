from PIL import Image, ImageDraw
for size in (192, 512):
    s = size * 4
    im = Image.new("RGB", (s, s), "#f59e0b")
    d = ImageDraw.Draw(im)
    c = s / 2
    def ell(cx, cy, rx, ry):
        d.ellipse([c + cx * s - rx * s, c + cy * s - ry * s, c + cx * s + rx * s, c + cy * s + ry * s], fill="white")
    ell(0, 0.09, 0.16, 0.13)           # 肉球
    ell(-0.17, -0.07, 0.05, 0.07)      # 指
    ell(-0.06, -0.15, 0.05, 0.07)
    ell(0.06, -0.15, 0.05, 0.07)
    ell(0.17, -0.07, 0.05, 0.07)
    im.resize((size, size), Image.LANCZOS).save(f"icons/icon-{size}.png")
