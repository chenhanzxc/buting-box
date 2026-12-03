# -*- coding: utf-8 -*-
"""从用户选定的参考图生成应用图标与托盘图标。
严格照图：不加大、不加粗、不改形态；只把方块外浅色画布抠成透明，去掉白边。
"""
import sys
import struct
import zlib
from collections import deque
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
# 源图路径由命令行传入，不写死本机路径：python make_icons.py <源图.png>
SOURCE = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else BASE_DIR / "icon_source.png"

# 原图中深色圆角方块的边界（实测）
X0, Y0, X1, Y1 = 4, 10, 509, 503
RADIUS = 103


def read_png(path):
    d = path.read_bytes()
    assert d[:8] == b"\x89PNG\r\n\x1a\n"
    pos = 8
    idat = b""
    w = h = c = None
    while pos < len(d):
        ln = struct.unpack(">I", d[pos:pos + 4])[0]
        ct = d[pos + 4:pos + 8]
        ch = d[pos + 8:pos + 8 + ln]
        if ct == b"IHDR":
            w, h, bd, c, _, _, _ = struct.unpack(">IIBBBBB", ch)
        elif ct == b"IDAT":
            idat += ch
        pos += 12 + ln
    bpp = 3 if c == 2 else 4
    raw = zlib.decompress(idat)
    stride = w * bpp
    rows = []
    prev = bytearray(stride)
    i = 0
    for y in range(h):
        f = raw[i]
        i += 1
        line = bytearray(raw[i:i + stride])
        i += stride
        out = bytearray(stride)
        for j in range(stride):
            a = out[j - bpp] if j >= bpp else 0
            b = prev[j]
            cc = prev[j - bpp] if j >= bpp else 0
            if f == 0:
                v = line[j]
            elif f == 1:
                v = (line[j] + a) & 255
            elif f == 2:
                v = (line[j] + b) & 255
            elif f == 3:
                v = (line[j] + ((a + b) >> 1)) & 255
            else:
                pp = a + b - cc
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - cc)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else cc)
                v = (line[j] + pr) & 255
            out[j] = v
        rows.append(out)
        prev = out
    return rows, w, h


def round_rect_alpha(x, y):
    """圆角矩形覆盖率，4x4 超采样抗锯齿。"""
    r = RADIUS
    cx0, cx1 = X0 + r, X1 - r
    cy0, cy1 = Y0 + r, Y1 - r
    inside = 0
    for sy in range(4):
        yy = y + (sy + 0.5) / 4
        for sx in range(4):
            xx = x + (sx + 0.5) / 4
            cx = min(cx1, max(cx0, xx))
            cy = min(cy1, max(cy0, yy))
            if (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r:
                inside += 1
    return inside * 255 // 16


def find_canvas(rows, w, h):
    """从四角 flood-fill 标记浅色画布（∞ 被深色包围不会被误判）。"""
    visited = [[False] * w for _ in range(h)]
    q = deque()
    for x, y in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]:
        visited[y][x] = True
        q.append((x, y))
    while q:
        x, y = q.popleft()
        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < w and 0 <= ny < h and not visited[ny][nx]:
                r, g, b = rows[ny][nx * 3:nx * 3 + 3]
                if (r + g + b) / 3 >= 170:  # 浅色：画布或方块边缘抗锯齿
                    visited[ny][nx] = True
                    q.append((nx, ny))
    return visited


def make_master(rows, w, h):
    """生成正方形 RGBA 母版：
    - 画布（四角连通的浅色）→ 透明
    - 方块内深色与白色 ∞ → 原样保留
    - 方块边缘：按原图像素在深色/浅色间的混合比例做反混合，
      还原成半透明深色，消除白边且边缘平滑。
    """
    S = 512
    x0 = (w - S) // 2
    y0 = (h - S) // 2
    canvas = find_canvas(rows, w, h)
    DARK = (38, 38, 45)     # 方块固有色
    LIGHT = (250, 250, 253)  # 画布色
    DRANGE = LIGHT[0] - DARK[0]
    master = []
    for y in range(y0, y0 + S):
        row = bytearray()
        for x in range(x0, x0 + S):
            if not (0 <= x < w and 0 <= y < h):
                row.extend((0, 0, 0, 0))
                continue
            r, g, b = rows[y][x * 3:x * 3 + 3]
            if canvas[y][x]:
                # 画布及其抗锯齿边缘：反混合成半透明深色
                lum = (r + g + b) / 3
                alpha = max(0, min(255, int((LIGHT[0] - lum) / DRANGE * 255)))
                row.extend((DARK[0], DARK[1], DARK[2], alpha))
            else:
                # 方块内部：深色或白色 ∞，原样保留
                row.extend((r, g, b, 255))
        master.append(row)
    return master, S


def resize(src, S, T):
    """带 alpha 的盒式平均缩放。"""
    out = []
    for ty in range(T):
        row = bytearray()
        sy0 = int(ty * S / T)
        sy1 = max(sy0 + 1, int((ty + 1) * S / T))
        for tx in range(T):
            sx0 = int(tx * S / T)
            sx1 = max(sx0 + 1, int((tx + 1) * S / T))
            rs = gs = bs = a8 = n = 0
            for sy in range(sy0, sy1):
                for sx in range(sx0, sx1):
                    px = src[sy][sx * 4:sx * 4 + 4]
                    a = px[3]
                    rs += px[0] * a
                    gs += px[1] * a
                    bs += px[2] * a
                    a8 += a
                    n += 1
            if a8 == 0:
                row.extend((0, 0, 0, 0))
            else:
                row.extend((rs // a8, gs // a8, bs // a8, a8 // n))
        out.append(row)
    return out


def chunk(t, data):
    body = t + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def png_bytes(rows, size):
    out = bytearray()
    for row in rows:
        out.append(0)
        out.extend(row)
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(out), 9))
            + chunk(b"IEND", b""))


def make_ico(sizes, src, S):
    entries = []
    off = 6 + 16 * len(sizes)
    data = b""
    for s in sizes:
        png = png_bytes(resize(src, S, s), s)
        dim = 0 if s >= 256 else s
        entries.append(struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(png), off))
        data += png
        off += len(png)
    return struct.pack("<HHH", 0, 1, len(sizes)) + b"".join(entries) + data


def main():
    rows, w, h = read_png(SOURCE)
    master, S = make_master(rows, w, h)
    icon_sizes = [16, 32, 48, 64, 128, 256]
    tray_sizes = [16, 20, 24, 32, 48]
    (BASE_DIR / "icon.ico").write_bytes(make_ico(icon_sizes, master, S))
    (BASE_DIR / "tray.ico").write_bytes(make_ico(tray_sizes, master, S))
    (BASE_DIR / "preview.png").write_bytes(png_bytes(resize(master, S, 512), 512))
    print("icon.ico:", icon_sizes)
    print("tray.ico:", tray_sizes)
    print("preview.png: 512x512 RGBA (transparent outside rounded square)")


if __name__ == "__main__":
    main()
