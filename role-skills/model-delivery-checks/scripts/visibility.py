"""Which parts of a model are really visible from a fixed orthographic camera (numpy only, no Blender).

    ids = render_ids(parts, view)          # (height, width) int32: 0 = background, k + 1 = parts[k]
    rows = measure(ids, len(parts))        # [{"area_px", "width_px", "height_px"}, ...] per part
    ids, depth, normal = render_buffers(parts, view)   # the same ids, plus the depth and camera-space normal of the visible surface

`parts` is a list of (vertices (N, 3), triangles (M, 3), single_sided (M,) bool or None) in world space,
`view` the spec view (azimuth_deg, elevation_deg, center, ortho_scale, width, height). The camera is the one of
inspect_delivery: azimuth from -Y towards +X, Z up, ortho_scale spans the longer side, origin of the pixels at the
top-left corner. A z-buffer keeps only the surface nearest to the camera in every pixel (sampled at the pixel
centre, edges included), so a part behind another one counts only where it shows. A triangle is front-facing when
it is counter-clockwise seen from the camera; a single-sided triangle seen from behind is culled like a game
engine does with backface culling, anything else is drawn from both sides. Materials are not looked at: the
caller has to refuse transparent ones. width_px and height_px are the inclusive pixel extent of the visible
pixels of a part (its bounding box), area_px their count; a hidden part measures 0, 0, 0.
"""
import math
import struct
import zlib

import numpy as np

CHUNK = 2_000_000  # pixel tests per batch


def project(verts, view):
    """Pixel x, y of world points, and their depth along the view axis (larger = nearer to the camera)."""
    azimuth, elevation = math.radians(view["azimuth_deg"]), math.radians(view["elevation_deg"])
    right = np.array([math.cos(azimuth), math.sin(azimuth), 0.0])
    back = np.array([math.sin(azimuth) * math.cos(elevation), -math.cos(azimuth) * math.cos(elevation), math.sin(elevation)])
    up = np.cross(back, right)  # the camera sits at +back and looks along -back
    local = np.asarray(verts, np.float64) - np.asarray(view["center"], np.float64)
    scale = view["ortho_scale"] / max(view["width"], view["height"])
    return view["width"] / 2 + local @ right / scale, view["height"] / 2 - local @ up / scale, local @ back


def render_ids(parts, view):
    return _rasterize(parts, view, False)[0]


def render_buffers(parts, view):
    """(ids, depth, normal) of the nearest surface per pixel, found exactly like render_ids does it.
    depth (height, width) float64: the view-axis depth of project(), -inf on the background.
    normal (height, width, 3) float32: unit face normal of that triangle in camera space (x right, y up, z towards
    the camera), turned to face the camera also for a triangle drawn from behind; zeros on the background."""
    return _rasterize(parts, view, True)


def _camera_normals(x, y, z, scale):
    """Unit normals of pixel-space triangles (n, 3) in camera space (x right, y up, z towards the camera), facing the camera."""
    edge_a = np.stack([(x[:, 1] - x[:, 0]) * scale, -(y[:, 1] - y[:, 0]) * scale, z[:, 1] - z[:, 0]], axis=1)
    edge_b = np.stack([(x[:, 2] - x[:, 0]) * scale, -(y[:, 2] - y[:, 0]) * scale, z[:, 2] - z[:, 0]], axis=1)
    normal = np.cross(edge_a, edge_b)
    normal = normal / np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-300)
    normal[normal[:, 2] < 0] *= -1
    return normal.astype(np.float32)


def _rasterize(parts, view, shade):
    width, height = view["width"], view["height"]
    ids = np.zeros((height, width), np.int32)
    depth = np.full(height * width, -np.inf)
    ids_flat = ids.reshape(-1)  # a view: writes land in `ids`
    tri_x, tri_y, tri_z, tri_id, tri_n = [], [], [], [], []
    scale = view["ortho_scale"] / max(width, height)
    for index, (verts, tris, single_sided) in enumerate(parts):
        if not len(tris):
            continue
        px, py, pz = project(verts, view)
        x, y, z = px[tris], py[tris], pz[tris]
        twice = (x[:, 1] - x[:, 0]) * (y[:, 2] - y[:, 0]) - (x[:, 2] - x[:, 0]) * (y[:, 1] - y[:, 0])
        keep = np.abs(twice) > 1e-12
        if single_sided is not None:
            keep &= ~np.asarray(single_sided, bool) | (twice < 0)  # pixel y points down: front faces have negative area
        tri_x.append(x[keep])
        tri_y.append(y[keep])
        tri_z.append(z[keep])
        tri_id.append(np.full(int(keep.sum()), index + 1, np.int32))
        if shade:
            tri_n.append(_camera_normals(x[keep], y[keep], z[keep], scale))
    normal = np.zeros((height * width, 3), np.float32) if shade else None
    if not tri_x:
        return ids, depth.reshape(height, width), normal.reshape(height, width, 3) if shade else None
    x, y, z, who = np.concatenate(tri_x), np.concatenate(tri_y), np.concatenate(tri_z), np.concatenate(tri_id)
    x0, x1 = np.maximum(np.floor(x.min(1)), 0).astype(np.int64), np.minimum(np.floor(x.max(1)), width - 1).astype(np.int64)
    y0, y1 = np.maximum(np.floor(y.min(1)), 0).astype(np.int64), np.minimum(np.floor(y.max(1)), height - 1).astype(np.int64)
    inside = (x1 >= x0) & (y1 >= y0) & (x.max(1) >= 0) & (y.max(1) >= 0)
    x, y, z, who, x0, x1, y0, y1 = x[inside], y[inside], z[inside], who[inside], x0[inside], x1[inside], y0[inside], y1[inside]
    nrm = np.concatenate(tri_n)[inside] if shade else None
    cost = (x1 - x0 + 1) * (y1 - y0 + 1)
    order = np.argsort(cost, kind="stable")
    x, y, z, who, x0, y0, x1, y1, cost = x[order], y[order], z[order], who[order], x0[order], y0[order], x1[order], y1[order], cost[order]
    if shade:
        nrm = nrm[order]
    start = 0
    while start < len(cost):
        end = min(len(cost), start + max(1, CHUNK // int(cost[start])))
        while True:  # the padded batch box must stay small, also for one wide and one tall triangle
            side_w = int((x1[start:end] - x0[start:end]).max()) + 1
            side_h = int((y1[start:end] - y0[start:end]).max()) + 1
            if end - start == 1 or (end - start) * side_w * side_h <= CHUNK:
                break
            end = start + (end - start) // 2
        bx, by, bz = x[start:end], y[start:end], z[start:end]
        cx = x0[start:end, None, None] + np.arange(side_w)[None, None, :] + 0.5
        cy = y0[start:end, None, None] + np.arange(side_h)[None, :, None] + 0.5
        twice = ((bx[:, 1] - bx[:, 0]) * (by[:, 2] - by[:, 0]) - (bx[:, 2] - bx[:, 0]) * (by[:, 1] - by[:, 0]))[:, None, None]
        # weight of corner k = edge function of the opposite edge / area; all >= 0 inside, either winding
        weights = []
        for k in range(3):
            a, b = (k + 1) % 3, (k + 2) % 3
            edge = (bx[:, b, None, None] - bx[:, a, None, None]) * (cy - by[:, a, None, None]) \
                - (by[:, b, None, None] - by[:, a, None, None]) * (cx - bx[:, a, None, None])
            weights.append(edge / twice)
        hit = (weights[0] >= 0) & (weights[1] >= 0) & (weights[2] >= 0)
        k, r, c = np.nonzero(hit)
        gx, gy = x0[start:end][k] + c, y0[start:end][k] + r
        ok = (gx < width) & (gy < height)
        k, r, c, gx, gy = k[ok], r[ok], c[ok], gx[ok], gy[ok]
        near = weights[0][k, r, c] * bz[k, 0] + weights[1][k, r, c] * bz[k, 1] + weights[2][k, r, c] * bz[k, 2]
        pix, owner = gy * width + gx, who[start:end][k]
        by_pixel = np.lexsort((near, pix))  # per pixel ascending depth: the last of each pixel is its nearest
        pix, near, owner = pix[by_pixel], near[by_pixel], owner[by_pixel]
        last = np.append(pix[1:] != pix[:-1], True) if len(pix) else np.zeros(0, bool)
        pix, near, owner = pix[last], near[last], owner[last]
        win = near > depth[pix]
        depth[pix[win]] = near[win]
        ids_flat[pix[win]] = owner[win]
        if shade:
            normal[pix[win]] = nrm[start:end][k[by_pixel][last][win]]
        start = end
    return ids, depth.reshape(height, width), normal.reshape(height, width, 3) if shade else None


def measure(ids, count):
    """Visible pixel area and inclusive pixel extent of every part 1..count."""
    rows = []
    for part in range(1, count + 1):
        ys, xs = np.nonzero(ids == part)
        rows.append({"area_px": int(len(xs)), "width_px": int(xs.max() - xs.min() + 1) if len(xs) else 0,
                     "height_px": int(ys.max() - ys.min() + 1) if len(ys) else 0})
    return rows


def palette(count):
    """count distinct, clearly separated RGB colours (uint8), the same for the same count."""
    colors = np.zeros((count, 3), np.uint8)
    for i in range(count):
        hue, level = (i * 0.61803398875) % 1.0, (0.95, 0.65, 0.8)[i % 3]
        sector, frac = int(hue * 6), hue * 6 - int(hue * 6)
        p, q, t = 0.0, level * (1 - frac), level * frac
        red, green, blue = [(level, t, p), (q, level, p), (p, level, t), (p, q, level), (t, p, level), (level, p, q)][sector % 6]
        colors[i] = [round(255 * red), round(255 * green), round(255 * blue)]
    return colors


def write_png(path, image):
    """8-bit RGB PNG of an (height, width, 3) uint8 image; an (height, width) image is written as grayscale."""
    rows = np.ascontiguousarray(image, np.uint8)
    raw = b"".join(b"\0" + row.tobytes() for row in rows)

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", rows.shape[1], rows.shape[0], 8, 2 if rows.ndim == 3 else 0, 0, 0, 0)
    with open(path, "wb") as file:
        file.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def colorize(ids, colors):
    """RGB image of an id image: black background, colors[k] for part k + 1."""
    table = np.vstack([np.zeros((1, 3), np.uint8), colors]) if len(colors) else np.zeros((1, 3), np.uint8)
    return table[ids]
