#!/usr/bin/env python3
"""Fit a model to front/left/back/right drawings by solving for one smooth deformation.

Every rendered contour point (the silhouette, and the borders between painted colour areas) is
pulled to the nearest drawn contour that faces the same way. The unknowns are the control points of
a cubic B-spline lattice per part group, found by sparse least squares with a bending penalty.
Vertex counts, UVs, materials and textures do not change. Runs on the CPU.

The GLB holds the character only, unrigged, face towards glTF +Z, Y up. Drawings are orthographic, named
front/left/back/right.png (any subset with front or back, and a side when depth matters), on a plain or
transparent background. `left` is the character's left side: the nose points to the left of the picture.

Needs numpy, scipy, pillow and numba:
  uv run --no-project --with numpy --with scipy --with pillow --with numba python fit_views.py \\
      --model work.glb --ref drawings --out fit-01 --group "Hair*" --lock "Buckle*"
"""
import argparse
import fnmatch
import io
import json
import shutil
import struct
import sys
from pathlib import Path

import numba
import numpy as np
import scipy.sparse as sp
from PIL import Image
from scipy import ndimage as ndi
from scipy.cluster.vq import kmeans2
from scipy.sparse.linalg import splu
from scipy.spatial import cKDTree
from scipy.spatial.distance import cdist

# Screen-right axis as (x, z) signs, screen up is +Y. The viewer sees the side the name says.
VIEWS = {"front": (1, 0), "left": (0, -1), "back": (-1, 0), "right": (0, 1)}
SIDES = ("left", "right")
FIGURE = 0.915  # figure height as a fraction of the working image
FOOT = 0.957  # y of the lowest point
INK = 52  # a thin area darker than this is a drawn line, not paint
DTYPES = {5120: "i1", 5121: "u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
WIDTHS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


class Glb:
    """The meshes of a GLB in world space, one part per node, and a way to write moved vertices back."""

    def __init__(self, path):
        self.data = bytearray(Path(path).read_bytes())
        if self.data[:4] != b"glTF":
            sys.exit(f"{path} is not a GLB")
        size = struct.unpack_from("<I", self.data, 12)[0]
        self.doc = json.loads(self.data[20 : 20 + size])
        self.base = 20 + size + 8
        if self.doc.get("skins") or any(p.get("targets") for m in self.doc.get("meshes", []) for p in m["primitives"]):
            sys.exit("the GLB has a skin or shape keys; fit the model before rigging it")
        blocked = {"KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_meshopt_compression"}
        if blocked & set(self.doc.get("extensionsUsed", [])):
            sys.exit("the GLB is compressed; export it without mesh compression")
        self.images = {}
        self.parts = []
        scene = self.doc["scenes"][self.doc.get("scene", 0)]
        stack = [(n, np.eye(4)) for n in reversed(scene["nodes"])]
        while stack:
            index, parent = stack.pop()
            node = self.doc["nodes"][index]
            world = parent @ self.matrix(node)
            stack += [(n, world) for n in reversed(node.get("children", []))]
            if "mesh" in node:
                self.parts.append(self.part(node.get("name", f"node{index}"), node["mesh"], world))
        if not self.parts:
            sys.exit("the GLB has no mesh")

    @staticmethod
    def matrix(node):
        if "matrix" in node:
            return np.array(node["matrix"], float).reshape(4, 4).T
        x, y, z, w = node.get("rotation", (0, 0, 0, 1))
        turn = np.array(
            [
                [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
            ]
        )
        out = np.eye(4)
        out[:3, :3] = turn * np.array(node.get("scale", (1, 1, 1)), float)
        out[:3, 3] = node.get("translation", (0, 0, 0))
        return out

    def view(self, index):
        """A writable array over one accessor."""
        accessor = self.doc["accessors"][index]
        if "sparse" in accessor or "bufferView" not in accessor:
            sys.exit("the GLB uses sparse accessors; export it again without them")
        buffer = self.doc["bufferViews"][accessor["bufferView"]]
        kind = np.dtype(DTYPES[accessor["componentType"]])
        width = WIDTHS[accessor["type"]]
        start = self.base + buffer.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        stride = buffer.get("byteStride") or kind.itemsize * width
        return np.ndarray((accessor["count"], width), kind, self.data, start, (stride, kind.itemsize))

    def values(self, index):
        raw = self.view(index)
        if self.doc["accessors"][index].get("normalized"):
            return np.maximum(raw / np.iinfo(raw.dtype).max, -1.0)
        return raw.astype(float)

    def texture(self, slot):
        if slot is None:
            return None
        source = self.doc["textures"][slot["index"]]
        source = source.get("source", next((e["source"] for e in source.get("extensions", {}).values() if "source" in e), None))
        if source is None or "bufferView" not in self.doc["images"][source]:
            return None
        if source not in self.images:
            buffer = self.doc["bufferViews"][self.doc["images"][source]["bufferView"]]
            start = self.base + buffer.get("byteOffset", 0)
            image = Image.open(io.BytesIO(bytes(self.data[start : start + buffer["byteLength"]])))
            self.images[source] = np.asarray(image.convert("RGB"))
        return self.images[source]

    def part(self, name, mesh, world):
        points, faces, paints, prims, count = [], [], [], [], 0
        for prim in self.doc["meshes"][mesh]["primitives"]:
            if prim.get("mode", 4) != 4:
                continue
            attributes = prim["attributes"]
            local = self.values(attributes["POSITION"])
            index = self.view(prim["indices"])[:, 0].astype(np.int64) if "indices" in prim else np.arange(len(local))
            material = self.doc["materials"][prim["material"]] if "material" in prim else {}
            surface = material.get("pbrMetallicRoughness", {})
            slot = surface.get("baseColorTexture")
            image = self.texture(slot)
            uv = attributes.get(f"TEXCOORD_{slot.get('texCoord', 0)}") if slot else None
            colour = attributes.get("COLOR_0")
            corners = index.reshape(-1, 3)
            paints.append(
                dict(
                    faces=len(corners),
                    factor=np.array(surface.get("baseColorFactor", (1, 1, 1, 1))[:3], float),
                    colour=None if colour is None else self.values(colour)[:, :3][corners],
                    image=None if uv is None else image,
                    uv=None if uv is None or image is None else self.values(uv)[corners],
                )
            )
            points.append(local @ world[:3, :3].T + world[:3, 3])
            faces.append(corners + count)
            prims.append((attributes, count, len(local)))
            count += len(local)
        if not points:
            sys.exit(f"{name} has no triangles")
        return dict(name=name, points=np.vstack(points), faces=np.vstack(faces), paints=paints, prims=prims, world=world)

    def write(self, path, points, normals):
        """Save the GLB with each part's world points replaced; returns why it could not, or None."""
        used = [a["POSITION"] for p in self.parts for a, _, _ in p["prims"]]
        if len(set(used)) != len(used):
            return "two objects share one mesh; make them single-user to get fitted.glb"
        if any(self.doc["accessors"][i]["componentType"] != 5126 for i in used):
            return "positions are quantized; export plain floats to get fitted.glb"
        for part, moved, turned in zip(self.parts, points, normals):
            inverse = np.linalg.inv(part["world"])
            for attributes, start, count in part["prims"]:
                local = moved[start : start + count] @ inverse[:3, :3].T + inverse[:3, 3]
                self.view(attributes["POSITION"])[:] = local
                accessor = self.doc["accessors"][attributes["POSITION"]]
                stored = local.astype("<f4")
                accessor["min"], accessor["max"] = stored.min(0).tolist(), stored.max(0).tolist()
                if turned is not None and "NORMAL" in attributes:
                    normal = unit(turned[start : start + count] @ part["world"][:3, :3])
                    self.view(attributes["NORMAL"])[:] = normal
        head = json.dumps(self.doc, separators=(",", ":")).encode()
        head += b" " * (-len(head) % 4)
        rest = bytes(self.data[self.base - 8 :])
        size = 20 + len(head) + len(rest)
        Path(path).write_bytes(struct.pack("<4sIIII", b"glTF", 2, size, len(head), 0x4E4F534A) + head + rest)
        return None

    def normals(self, part):
        """World normals of a part, or None when a primitive has no float normals."""
        out = []
        for attributes, _, _ in part["prims"]:
            index = attributes.get("NORMAL")
            if index is None or self.doc["accessors"][index]["componentType"] != 5126:
                return None
            out.append(self.values(index))
        return unit(np.vstack(out) @ np.linalg.inv(part["world"][:3, :3]))


def unit(vectors):
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)


def srgb(linear):
    return np.where(linear <= 0.0031308, linear * 12.92, 1.055 * np.maximum(linear, 1e-9) ** (1 / 2.4) - 0.055) * 255


@numba.njit(cache=True)
def raster(points, faces, size):
    """points: pixel x, pixel y, depth (larger is nearer). Triangle id and barycentrics per pixel."""
    depth = np.full((size, size), -1e18)
    owner = np.full((size, size), -1, np.int64)
    bary = np.zeros((size, size, 2))
    for t in range(len(faces)):
        a, b, c = points[faces[t, 0]], points[faces[t, 1]], points[faces[t, 2]]
        area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(area) < 1e-12:
            continue
        x0 = max(0, int(np.ceil(min(a[0], b[0], c[0]) - 0.5)))
        x1 = min(size - 1, int(np.floor(max(a[0], b[0], c[0]) - 0.5)))
        y0 = max(0, int(np.ceil(min(a[1], b[1], c[1]) - 0.5)))
        y1 = min(size - 1, int(np.floor(max(a[1], b[1], c[1]) - 0.5)))
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                px, py = x + 0.5 - a[0], y + 0.5 - a[1]
                u = (px * (c[1] - a[1]) - py * (c[0] - a[0])) / area
                v = (py * (b[0] - a[0]) - px * (b[1] - a[1])) / area
                if u < -1e-9 or v < -1e-9 or u + v > 1 + 1e-9:
                    continue
                z = a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2])
                if z > depth[y, x]:
                    depth[y, x] = z
                    owner[y, x] = t
                    bary[y, x, 0] = u
                    bary[y, x, 1] = v
    return depth, owner, bary


class Camera:
    """Orthographic views of the model on the drawings' pixel grid: same figure height, same foot line."""

    def __init__(self, points, scale, size):
        low, high = points.min(0), points.max(0)
        self.size = size
        self.height = high[1] - low[1]
        self.k = scale / self.height
        self.low = low[1]
        self.middle = (low + high) / 2
        self.shift = dict.fromkeys(VIEWS, 0.0)

    def axes(self, view):
        x, z = VIEWS[view]
        return np.array([x, 0.0, z]), np.array([-z, 0.0, x])  # screen right, towards the viewer

    def project(self, points, view):
        x, z = VIEWS[view]
        axis, sign = (0, x) if x else (2, z)
        projected = np.empty_like(points)
        projected[:, 0] = (points[:, axis] - self.middle[axis]) * (sign * self.k) + (self.size / 2 + self.shift[view])
        projected[:, 1] = FOOT * self.size - (points[:, 1] - self.low) * self.k
        projected[:, 2] = points[:, 2] * (x * self.k) if x else points[:, 0] * (-z * self.k)
        return projected


class Shader:
    """Unlit base colour per pixel, read from textures, vertex colours and material factors."""

    def __init__(self, parts):
        self.paints = [p for part in parts for p in part["paints"]]
        self.ends = np.cumsum([p["faces"] for p in self.paints])

    def __call__(self, owner, bary, mask):
        image = np.full((*owner.shape, 3), 255.0)
        face, weights = owner[mask], np.c_[1 - bary[mask].sum(1), bary[mask]]
        which = np.searchsorted(self.ends, face, "right")
        out = np.empty((len(face), 3))
        for index in np.unique(which):
            paint, pick = self.paints[index], which == index
            local, w = face[pick] - (self.ends[index] - paint["faces"]), weights[pick][..., None]
            tint = paint["factor"] * np.ones((len(local), 3))
            if paint["colour"] is not None:
                tint = tint * (paint["colour"][local] * w).sum(1)
            if paint["image"] is None:
                out[pick] = srgb(tint)
                continue
            high, wide = paint["image"].shape[:2]
            uv = (paint["uv"][local] * w).sum(1) % 1.0
            texel = paint["image"][np.minimum((uv[:, 1] * high).astype(int), high - 1), np.minimum((uv[:, 0] * wide).astype(int), wide - 1)]
            out[pick] = texel * srgb(tint) / 255
        image[mask] = np.clip(out, 0, 255)
        return image


def features(rgb):
    """Colour space where shading counts for little and hue for much."""
    rgb = np.asarray(rgb, float)
    return np.concatenate([3 * rgb / np.maximum(rgb.sum(-1, keepdims=True), 1), 0.6 * rgb.max(-1, keepdims=True) / 255], -1)


def ink_lines(rgb, mask):
    """Thin dark strokes. A wide dark area is paint (black hair, a dark coat)."""
    dark = (rgb.max(-1) < INK) & mask
    wide = max(2, round(mask.shape[0] / 170))
    return dark & ~ndi.binary_dilation(ndi.binary_erosion(dark, iterations=wide), iterations=wide + 1)


def find_palette(drawings):
    """The painted colours of the drawings, with the shade tones of one colour merged."""
    pixels = np.vstack([d["rgb"][d["mask"] & ~ink_lines(d["rgb"], d["mask"])] for d in drawings.values()]).astype(float)
    pixels = pixels[np.random.default_rng(0).permutation(len(pixels))[:20_000]]
    space = features(pixels)
    centres, label = kmeans2(space, min(12, len(space)), seed=0, minit="++")
    counts = np.bincount(label, minlength=len(centres)).astype(float)
    centres, counts = centres[counts > 0], counts[counts > 0]
    while len(centres) > 1:
        gap = np.linalg.norm(centres[:, None] - centres[None], axis=2) + np.eye(len(centres)) * 9
        i, j = np.unravel_index(gap.argmin(), gap.shape)
        if gap[i, j] > 0.26:
            break
        centres[i] = (centres[i] * counts[i] + centres[j] * counts[j]) / (counts[i] + counts[j])
        counts[i] += counts[j]
        centres, counts = np.delete(centres, j, 0), np.delete(counts, j)
    return centres[counts > 0.01 * counts.sum()]


def classify(rgb, mask, palette):
    """Colour area per pixel; drawn lines take the area of the nearest painted pixel."""
    ink = ink_lines(rgb, mask)
    paint = mask & ~ink
    label = np.full(mask.shape, -1, dtype=np.intp)
    if paint.any():
        label[paint] = cdist(features(rgb[paint]), palette, "sqeuclidean").argmin(1)
        if ink.any():
            y, x = ndi.distance_transform_edt(~paint, return_distances=False, return_indices=True)
            label[ink] = label[y[ink], x[ink]]
    else:
        label[mask] = cdist(features(rgb[mask]), palette, "sqeuclidean").argmin(1)
    return label


def figure_mask(image):
    """Opaque pixels, or everything not joined to the plain border colour."""
    alpha = np.asarray(image.getchannel("A"))
    rgb = np.asarray(image.convert("RGB")).astype(int)
    if alpha.min() < 128:
        mask = alpha >= 128
    else:
        border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
        ground = np.median(border, 0)
        if (np.abs(border - ground).max(1) > 18).mean() > 0.2:
            sys.exit("a drawing has no plain or transparent background; cut the figure out first")
        far = np.abs(rgb - ground).max(-1)
        label, count = ndi.label(far < 19)
        outside = np.unique(np.concatenate([label[0], label[-1], label[:, 0], label[:, -1]]))
        mask = ~np.isin(label, outside[outside > 0])
        if count:  # background seen through a closed loop, such as a curl of hair
            index = np.arange(1, count + 1)
            hole = (ndi.sum(label > 0, label, index) > 6e-5 * mask.size) & (ndi.maximum(far, label, index) < 6)
            mask &= ~np.isin(label, index[hole])
    label, count = ndi.label(mask)
    if not count:
        sys.exit("a drawing is empty")
    sizes = ndi.sum(mask, label, np.arange(1, count + 1))
    return np.isin(label, 1 + np.flatnonzero(sizes > max(4e-5 * mask.size, 0.0005 * sizes.max())))


def load_drawings(folder, size, ignore):
    """Drawings on one grid: same figure height and foot line, figure centred. Also returns that height in px."""
    found = {}
    for view in VIEWS:
        path = Path(folder) / f"{view}.png"
        if path.is_file():
            image = Image.open(path).convert("RGBA")
            mask = figure_mask(image)
            rows, cols = np.flatnonzero(mask.any(1)), np.flatnonzero(mask.any(0))
            found[view] = (image, mask, (cols[0], rows[0], cols[-1] + 1, rows[-1] + 1))
    if not {"front", "back"} & set(found):
        sys.exit(f"{folder} needs at least front.png or back.png")
    widest = max((x1 - x0) / (y1 - y0) for _, _, (x0, y0, x1, y1) in found.values())
    height = min(FIGURE, 0.96 / widest) * size
    out = {}
    for view, (image, mask, (x0, y0, x1, y1)) in found.items():
        scale = (y1 - y0) / height  # source pixels per working pixel
        box = np.array([(x0 + x1) / 2 - size / 2 * scale, y1 - FOOT * size * scale])
        flat = Image.new("RGB", image.size, "white")
        flat.paste(image, mask=Image.fromarray((mask * 255).astype("u1")))
        extent = (*box, *(box + size * scale))
        pad = int(max(0, -min(extent), extent[2] - image.width, extent[3] - image.height)) + 2
        window = tuple(v + pad for v in extent)

        def resample(source, fill):
            wide = Image.new(source.mode, (image.width + 2 * pad, image.height + 2 * pad), fill)
            wide.paste(source, (pad, pad))
            return np.asarray(wide.resize((size, size), Image.LANCZOS, box=window))

        hold = np.zeros((size, size), bool)
        for x, y, right, bottom in ignore.get(view, []):
            a, b = ((np.array([x, y]) - box) / scale).round().astype(int), ((np.array([right, bottom]) - box) / scale).round().astype(int)
            hold[max(a[1], 0) : max(b[1], 0), max(a[0], 0) : max(b[0], 0)] = True
        out[view] = dict(rgb=resample(flat, "white"), mask=resample(Image.fromarray((mask * 255).astype("u1")), 0) >= 128, hold=hold)
    return out, height


def edge(mask):
    return mask & ~ndi.binary_erosion(mask)


def contours(mask, label, classes, depth=None):
    """{key: (x, y, normal)}; key -1 is the silhouette, (a, b) the border between two colour areas."""

    def slope(area):
        blurred = ndi.gaussian_filter(area.astype(float), 2.0)
        return np.gradient(blurred, axis=1), np.gradient(blurred, axis=0)

    found = {-1: (*np.nonzero(edge(mask)), slope(mask))}
    for a in range(classes):
        first = label == a
        if not first.any():
            continue
        towards = slope(first)
        for b in range(a + 1, classes):
            second = label == b
            border = first & ndi.binary_dilation(second)
            if depth is not None and border.any():  # the nearer side owns the border
                border |= second & ndi.binary_dilation(first)
                border &= depth >= ndi.grey_dilation(np.where(border, depth, -1e18), size=3) - 0.5
            y, x = np.nonzero(border)
            if len(y) > 12:
                found[a, b] = (y, x, towards)
    return {key: (x, y, unit(-np.stack([gx[y, x], gy[y, x]], 1))) for key, (y, x, (gx, gy)) in found.items()}


def weights(points, low, step, counts):
    """Cubic B-spline basis: 64 flat control indices and weights per point."""
    t = (points - low) / step
    cell = np.clip(np.floor(t).astype(int), 0, np.array(counts) - 4)
    u = t - cell
    w = np.stack([(1 - u) ** 3, 3 * u**3 - 6 * u**2 + 4, -3 * u**3 + 3 * u**2 + 3 * u + 1, u**3], -1) / 6
    a, b, c = (q.ravel() for q in np.indices((4, 4, 4)))
    index = ((cell[:, :1] + a) * counts[1] + cell[:, 1:2] + b) * counts[2] + cell[:, 2:] + c
    return index, w[:, 0, a] * w[:, 1, b] * w[:, 2, c]


@numba.njit(inline="always")
def spline_axis(p, lo, h, n):
    t = (p - lo) / h
    cell = min(max(int(np.floor(t)), 0), n - 4)
    u = t - cell
    return cell, ((1 - u) ** 3 / 6, (3 * u**3 - 6 * u**2 + 4) / 6, (-3 * u**3 + 3 * u**2 + 3 * u + 1) / 6, u**3 / 6)


@numba.njit(cache=True)
def warp_lattice(points, lo, h, counts, control):
    """Apply one lattice in place without building 64 samples per mesh vertex."""
    nx, ny, nz = counts
    for i in range(len(points)):
        x, wx = spline_axis(points[i, 0], lo[0], h, nx)
        y, wy = spline_axis(points[i, 1], lo[1], h, ny)
        z, wz = spline_axis(points[i, 2], lo[2], h, nz)
        dx, dy, dz = 0.0, 0.0, 0.0
        for a in range(4):
            for b in range(4):
                start = ((x + a) * ny + y + b) * nz + z
                weight = wx[a] * wy[b]
                for c in range(4):
                    w = weight * wz[c]
                    dx += w * control[start + c, 0]
                    dy += w * control[start + c, 1]
                    dz += w * control[start + c, 2]
        points[i, 0] += dx
        points[i, 1] += dy
        points[i, 2] += dz


def warp(steps, group, points):
    """Move world points (glTF axes) by the solved field of one group."""
    points = np.array(points, float)
    for step in steps:
        lattice = step["groups"].get(group)
        if lattice is not None:
            warp_lattice(points, np.asarray(lattice["lo"]), lattice["h"], tuple(lattice["n"]), np.asarray(lattice["d"]))
    return points


def warp_normals(steps, group, points, normals, moved, height):
    """Normals carried by the field, from two moved tangents; keeps split and smoothed normals."""
    helper = np.where(np.abs(normals[:, :1]) < 0.7, [[1.0, 0, 0]], [[0, 1.0, 0]])
    first = unit(np.cross(normals, helper))
    second = np.cross(normals, first)
    tiny = height * 1e-4
    return unit(np.cross(warp(steps, group, points + first * tiny) - moved, warp(steps, group, points + second * tiny) - moved))


class Fit:
    def __init__(self, glb, drawings, scale, size, groups, lock, stiff):
        self.glb, self.drawings, self.stiff = glb, drawings, stiff
        parts = glb.parts
        self.names = [p["name"] for p in parts]
        self.ids = [self.group_of(name, groups, lock) for name in self.names]
        self.offsets = np.cumsum([0] + [len(p["points"]) for p in parts])
        self.start = np.vstack([p["points"] for p in parts])
        self.points = self.start.copy()
        self.faces = np.vstack([p["faces"] + o for p, o in zip(parts, self.offsets)])
        self.owner = np.repeat(self.ids, [len(p["points"]) for p in parts])
        self.active = sorted(set(self.ids) - {-1})
        self.camera = Camera(self.points, scale, size)
        self.shader = Shader(parts)
        self.palette = find_palette(drawings)
        self.steps = []
        for view, d in drawings.items():
            d["label"] = classify(d["rgb"], d["mask"], self.palette)
            d["lines"] = {
                key: (np.stack([x + 0.5, y + 0.5], 1), n, cKDTree(np.c_[x, y, n * 18]))
                for key, (x, y, n) in contours(d["mask"], d["label"], len(self.palette)).items()
            }
            if view in SIDES:  # where depth zero sits is free; start with the bodies on top of each other
                band = slice(int(0.12 * size), int(0.95 * size))
                mask = self.render(view)["mask"]
                self.camera.shift[view] = np.nonzero(d["mask"][band])[1].mean() - np.nonzero(mask[band])[1].mean()

    @staticmethod
    def group_of(name, groups, lock):
        if any(fnmatch.fnmatchcase(name, p) for p in lock):
            return -1
        return next((i for i, g in enumerate(groups) if any(fnmatch.fnmatchcase(name, p) for p in g)), len(groups))

    def render(self, view):
        projected = self.camera.project(self.points, view)
        depth, owner, bary = raster(projected, self.faces, self.camera.size)
        mask = owner >= 0
        return dict(depth=depth, owner=owner, bary=bary, mask=mask, rgb=self.shader(owner, bary, mask))

    def measure(self, sheet=None):
        rows, strips = {}, []
        for view, d in self.drawings.items():
            shot = self.render(view)
            mask = shot["mask"]
            both, either = mask & d["mask"], mask | d["mask"]
            ours, theirs = edge(mask), edge(d["mask"])
            gaps = np.r_[ndi.distance_transform_edt(~theirs)[ours], ndi.distance_transform_edt(~ours)[theirs]]
            label = classify(shot["rgb"], mask, self.palette)
            rows[view] = dict(
                iou=round(float(both.sum() / max(either.sum(), 1)), 4),
                contour_pct=round(float(gaps.mean() / (self.camera.k * self.camera.height) * 100), 3),
                colour=round(float((label == d["label"])[either].mean()), 4),
            )
            if sheet:
                over = np.full((*mask.shape, 3), 255, "u1")
                over[mask & d["mask"]] = 205
                over[d["mask"] & ~mask] = (225, 60, 50)
                over[mask & ~d["mask"]] = (40, 110, 230)
                over[d["hold"]] = over[d["hold"]] // 2 + 90
                strips.append(np.hstack([d["rgb"], shot["rgb"].astype("u1"), over]))
        rows["mean"] = {k: round(float(np.mean([r[k] for r in rows.values()])), 4) for k in ("iou", "contour_pct", "colour")}
        if sheet:
            Image.fromarray(np.vstack(strips)).reduce(2).save(sheet)
        return rows

    def matches(self, view, gate):
        """Model contour points paired with drawn ones: face, barycentrics, pixel offset, drawn normal, weight."""
        d, shot = self.drawings[view], self.render(view)
        label = classify(shot["rgb"], shot["mask"], self.palette)
        out = []
        for key, (x, y, n) in contours(shot["mask"], label, len(self.palette), shot["depth"]).items():
            if key not in d["lines"]:
                continue
            target, facing, tree = d["lines"][key]
            free = ~d["hold"][y, x]
            x, y, n = x[free], y[free], n[free]
            if not len(x):
                continue
            nearest = tree.query(np.c_[x, y, n * 18])[1]
            goal, facing = target[nearest], facing[nearest]
            offset = goal - np.stack([x + 0.5, y + 0.5], 1)
            far = np.linalg.norm(offset, axis=1)
            held = d["hold"][goal[:, 1].astype(int), goal[:, 0].astype(int)]
            face = self.faces[shot["owner"][y, x]]
            ok = (far < gate) & ((n * facing).sum(1) > 0.5) & ~held & (self.owner[face[:, 0]] >= 0)
            trust = np.sqrt((1.0 if key == -1 else 0.35) / (1 + (far / (gate * 0.4)) ** 2))
            bary = shot["bary"][y, x]
            out.append((face[ok], np.c_[1 - bary.sum(1), bary][ok], offset[ok], facing[ok], trust[ok]))
        return [np.concatenate(q) for q in zip(*out)] if out else None

    def round(self, percent, gate):
        camera = self.camera
        step = camera.height * percent / 100
        lattices, total = {}, 0
        for g in self.active:
            cloud = self.points[self.owner == g]
            low = cloud.min(0) - step * 1.01
            counts = [int(q) + 4 for q in np.ceil((cloud.max(0) - low) / step)]
            lattices[g] = (low, counts, total)
            total += int(np.prod(counts))
        slide = {view: 3 * total + i for i, view in enumerate(SIDES)}
        rows, cols, values, target, count = [], [], [], [], 0
        for view in self.drawings:
            pairs = self.matches(view, gate)
            if pairs is None:
                continue
            face, bary, offset, facing, trust = pairs
            where = (self.points[face] * bary[..., None]).sum(1)
            owner = self.owner[face[:, 0]]
            right = camera.axes(view)[0]
            along = np.stack([-facing[:, 1], facing[:, 0]], 1)
            for direction, share in ((facing, 1.0), (along, 0.12)):  # sliding along the contour is nearly free
                pull = (direction[:, :1] * right + direction[:, 1:] * np.array([0, -1.0, 0])) * camera.k
                for g in np.unique(owner):
                    pick = owner == g
                    low, counts, base = lattices[g]
                    index, w = weights(where[pick], low, step, counts)
                    row, strength = count + np.arange(pick.sum()), trust[pick] * share
                    for axis in range(3):
                        if pull[:, axis].any():
                            rows.append(np.repeat(row, 64))
                            cols.append(((base + index) * 3 + axis).ravel())
                            values.append((w * (pull[pick, axis] * strength)[:, None]).ravel())
                    if view in slide:
                        rows.append(row)
                        cols.append(np.full(len(row), slide[view]))
                        values.append(direction[pick, 0] * strength)
                    target.append((offset[pick] * direction[pick]).sum(1) * strength)
                    count += len(row)
        if not count:
            sys.exit("no contour matched; check that the model faces +Z and its size and colours resemble the drawings")
        pulls = sp.csr_matrix((np.concatenate(values), (np.concatenate(rows), np.concatenate(cols))), (count, 3 * total + 2))
        smooth = self.bending(lattices, total) * (self.stiff * camera.k**2 * (6 / percent) ** 0.5) + sp.identity(total) * (0.02 * camera.k**2)
        normal = (pulls.T @ pulls + sp.block_diag([sp.kron(smooth, sp.identity(3)), sp.identity(2) * 1e-3])).tocsc()
        solved = splu(normal, permc_spec="MMD_AT_PLUS_A", options=dict(SymmetricMode=True)).solve(pulls.T @ np.concatenate(target))
        control = solved[: 3 * total].reshape(-1, 3)
        move = dict(groups={})
        for g, (low, counts, base) in lattices.items():
            move["groups"][str(g)] = dict(lo=low.tolist(), h=step, n=counts, d=control[base : base + int(np.prod(counts))].round(7).tolist())
            self.points[self.owner == g] = warp([move], str(g), self.points[self.owner == g])
        for view, column in slide.items():
            camera.shift[view] += solved[column]
        self.steps.append(move)

    @staticmethod
    def bending(lattices, total):
        blocks = []
        for _, counts, base in lattices.values():
            index = base + np.arange(int(np.prod(counts))).reshape(counts)
            for axis in range(3):
                f = np.moveaxis(index, axis, 0)
                for nodes, factors, weight in (((f[:-2], f[1:-1], f[2:]), (1, -2, 1), 5.0), ((f[:-1], f[1:]), (-1, 1), 0.9)):
                    n = nodes[0].size
                    place = (np.tile(np.arange(n), len(factors)), np.concatenate([q.ravel() for q in nodes]))
                    blocks.append(sp.csr_matrix((np.repeat(np.array(factors) * weight, n), place), (n, total)))
        stacked = sp.vstack(blocks)
        return stacked.T @ stacked

    def movement(self):
        before, after = self.start[self.faces], self.points[self.faces]
        n0, n1 = (np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]) for t in (before, after))
        area = np.linalg.norm(n0, axis=1)
        far = np.linalg.norm(self.points - self.start, axis=1) / self.camera.height * 100
        return dict(
            mean_pct=round(float(far.mean()), 2),
            p95_pct=round(float(np.percentile(far, 95)), 2),
            max_pct=round(float(far.max()), 2),
            flipped_area_pct=round(float(area[(n0 * n1).sum(1) < 0].sum() / max(area.sum(), 1e-12) * 100), 4),
        )

    def save(self, out):
        """field.json with apply_field.js for the working scene, and fitted.glb."""
        field = dict(up="Y", groups={n: str(g) for n, g in zip(self.names, self.ids)}, steps=self.steps)
        (out / "field.json").write_text(json.dumps(field))
        shutil.copy(Path(__file__).with_name("apply_field.js"), out)
        moved, turned = [], []
        for part, group, a, b in zip(self.glb.parts, self.ids, self.offsets, self.offsets[1:]):
            normals = self.glb.normals(part)
            if normals is not None and group >= 0:
                normals = warp_normals(self.steps, str(group), part["points"], normals, self.points[a:b], self.camera.height)
            moved.append(self.points[a:b])
            turned.append(normals)
        return self.glb.write(out / "fitted.glb", moved, turned)


def parse_ignore(items):
    out = {}
    for item in items:
        view, _, box = item.partition(":")
        try:
            x0, y0, x1, y1 = (float(q) for q in box.split(","))
        except ValueError:
            view = ""
        if view not in VIEWS:
            sys.exit(f"--ignore {item}: write view:x0,y0,x1,y1 in the drawing's own pixels")
        out.setdefault(view, []).append((x0, y0, x1, y1))
    return out


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--model", required=True, help="GLB with the character only")
    p.add_argument("--ref", required=True, help="folder with front/left/back/right.png")
    p.add_argument("--out", required=True, help="new folder for the results")
    p.add_argument("--check", action="store_true", help="measure and draw overlay.png only; move nothing")
    p.add_argument("--group", action="append", default=[], metavar="GLOBS", help="objects that move as one body of their own, e.g. 'Hair*,Ahoge'; repeatable, the rest form one group")
    p.add_argument("--lock", default="", metavar="GLOBS", help="objects that must not move")
    p.add_argument("--ignore", action="append", default=[], metavar="VIEW:X0,Y0,X1,Y1", help="area of a drawing excluded from fitting but still measured, in its own pixels; repeatable")
    p.add_argument("--stiff", type=float, default=1.0, help="bending resistance; raise it when faces flip")
    p.add_argument("--rounds", default="16,16,9,9,6,6,4.5,4.5", help="lattice spacing per round, %% of figure height, coarse to fine")
    p.add_argument("--size", type=int, default=1024, help="working image size")
    o = p.parse_args(argv)

    drawings, scale = load_drawings(o.ref, o.size, parse_ignore(o.ignore))
    split = lambda text: [q.strip() for q in text.split(",") if q.strip()]
    groups, lock = [split(g) for g in o.group], split(o.lock)
    glb = Glb(o.model)
    names = [part["name"] for part in glb.parts]
    for pattern in [q for g in groups for q in g] + lock:
        if not fnmatch.filter(names, pattern):
            sys.exit(f"no object matches '{pattern}'; the GLB has: {', '.join(names)}")
    fit = Fit(glb, drawings, scale, o.size, groups, lock, o.stiff)
    if not o.check and not fit.active:
        sys.exit("every object is locked")
    out = Path(o.out)
    out.mkdir(parents=True, exist_ok=True)
    before = fit.measure(out / "overlay.png" if o.check else None)
    print("before", before["mean"], flush=True)
    report = dict(model=str(o.model), views=list(drawings), colour_areas=len(fit.palette), before=before)
    if not o.check:
        for i, percent in enumerate(float(q) for q in o.rounds.split(",")):
            fit.round(percent, o.size * (0.05 if i < 3 else 0.03 if i < 6 else 0.018))
            print(f"round {i + 1} lattice {percent}%", fit.measure()["mean"], flush=True)
        report["after"], report["moved"] = fit.measure(out / "overlay.png"), fit.movement()
        report["warnings"] = []
        problem = fit.save(out)
        if problem:
            report["warnings"].append(f"fitted.glb not written: {problem}")
        if report["moved"]["flipped_area_pct"] > 0:
            report["warnings"].append("faces flipped: raise --stiff, or split the parts with --group")
        if report["moved"]["max_pct"] > 5:
            report["warnings"].append("moved more than 5% of the height: look for a missing or misplaced part before fitting")
        print("after", report["after"]["mean"], "moved", report["moved"])
        for line in report["warnings"]:
            print("warning:", line)
    (out / "report.json").write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
