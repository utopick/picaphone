"""Draws the Picaphone icon as 32x32 pixel art and writes it as SVG and as PNGs scaled by whole pixels.
Run: python3 branding/icon.py  (no dependencies). Change the shapes below and run it again.
With --viewer it draws the web viewer's variant, the same camera on mint instead of lavender.
After a change, copy the results where they are used:
  icon-192.png  -> android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png and public/icons/camera-192.png
  icon-512.png  -> android/app/src/main/res/drawable-nodpi/logo.png, public/icons/camera-512.png and img/icon.png
  icon-1024.png -> desktop/build/icon.png
  icon.svg      -> public/icons/camera.svg and desktop/renderer/logo.svg
  viewer-*      -> public/icons/viewer-192.png, viewer-512.png and viewer.svg"""
import math, struct, zlib, os, sys

N = 32
C = {
    'bg': (201, 184, 255), 'bg2': (184, 164, 250), 'line': (58, 40, 96), 'body': (255, 246, 236), 'shade': (243, 226, 214),
    'iris': (93, 184, 255), 'iris2': (61, 143, 230), 'pupil': (30, 24, 56), 'white': (255, 255, 255),
    'pink': (255, 122, 168), 'blush': (255, 158, 192), 'flash': (255, 212, 92),
}
if '--viewer' in sys.argv:
    C['bg'], C['bg2'] = (172, 234, 208), (150, 220, 190)
g = [[None] * N for _ in range(N)]

def rrect(x0, y0, x1, y1, r):
    """Pixels of a rounded rectangle, inclusive bounds."""
    out = set()
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            cx = min(max(x, x0 + r), x1 - r); cy = min(max(y, y0 + r), y1 - r)
            if (x - cx) ** 2 + (y - cy) ** 2 <= r * r + 0.5: out.add((x, y))
    return out

def fill(px, col):
    for x, y in px: g[y][x] = C[col]

def outlined(px, col):
    """Fill a shape and draw its edge pixels in the line colour."""
    for x, y in px:
        edge = any((x + dx, y + dy) not in px for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)))
        g[y][x] = C['line'] if edge else C[col]

# Background tile, a little darker at the bottom.
bg = rrect(0, 0, N - 1, N - 1, 5)
fill(bg, 'bg'); fill({p for p in bg if p[1] >= 27}, 'bg2')
# Camera body with the viewfinder hump, and the shutter button.
body = rrect(4, 10, 27, 27, 4) | rrect(8, 7, 14, 12, 2)
outlined(rrect(19, 6, 24, 12, 1), 'pink')  # drawn first, so the body covers its foot
outlined(body, 'body')
fill({(x, y) for x, y in body if y in (25, 26) and g[y][x] == C['body']}, 'shade')
fill({(23, 13), (24, 13), (23, 14), (24, 14)}, 'flash')
# The eye is the lens.
cx, cy = 15.5, 18.5
for y in range(N):
    for x in range(N):
        d = math.hypot(x - cx, y - cy)
        if d <= 7.1: g[y][x] = C['line']
        if d <= 6.1: g[y][x] = C['iris2'] if y < cy - 1.5 else C['iris']
        if d <= 3.0: g[y][x] = C['pupil']
for p in [(12, 15), (13, 15), (12, 16), (13, 16), (11, 17), (18, 21), (19, 20)]:  # sparkles
    g[p[1]][p[0]] = C['white']
fill({(6, 21), (7, 21), (24, 21), (25, 21)}, 'blush')
# A little twinkle on the tile.
fill({(27, 2), (26, 3), (27, 3), (28, 3), (27, 4)}, 'white')

def svg():
    rects = []
    for y, row in enumerate(g):
        x = 0
        while x < N:
            c = row[x]
            if c is None: x += 1; continue
            run = 1
            while x + run < N and row[x + run] == c: run += 1
            rects.append(f'<rect x="{x}" y="{y}" width="{run}" height="1" fill="#{c[0]:02x}{c[1]:02x}{c[2]:02x}"/>')
            x += run
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {N} {N}" shape-rendering="crispEdges">'
            + ''.join(rects) + '</svg>\n')

def png(scale, pad=0):
    """The icon at [scale] screen pixels per art pixel, with [pad] transparent art pixels around it."""
    size = (N + 2 * pad) * scale
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        gy = y // scale - pad
        for x in range(size):
            gx = x // scale - pad
            c = g[gy][gx] if 0 <= gx < N and 0 <= gy < N else None
            raw += bytes((*c, 255)) if c else b'\0\0\0\0'
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b''))

if __name__ == '__main__':
    out = os.path.dirname(os.path.abspath(__file__))
    base = 'viewer' if '--viewer' in sys.argv else 'icon'
    open(os.path.join(out, base + '.svg'), 'w').write(svg())
    for size, scale in [(1024, 32), (512, 16), (192, 6), (64, 2)]:
        open(os.path.join(out, f'{base}-{size}.png'), 'wb').write(png(scale))
    print('wrote', out)
