"""Clay (shape only) renders and per-region visible masks of the delivered GLB for spec.detail_review (numpy only, no Blender).

    detail = render_detail(geometry, unsupported, spec, out, errors, warnings)   # None when nothing could be measured

`geometry` is {object: (vertices, triangles[, .single_sided])} of the re-imported GLB, `unsupported` the result of
audit_asset.non_opaque_nodes, `spec` the spec with views, an optional outline_parts and detail_review.regions[{name,
view, objects, ...}] (the spec is validated elsewhere; only name, view and objects are read here). The renders reuse the
z-buffer of visibility.py, so a surface is seen exactly as in visible_parts, with one difference: the objects named in
spec.outline_parts are not part of the render at all (an outline shell hides nothing and is not shown), the real
meshes around a region stay in it and hide it where they are in front. The clay image has no colour and no texture:
grey from a key and a fill light on the face normal of the visible surface, darkened in cavities (a surface that is
farther away than its surroundings), black background; written as an 8-bit grayscale PNG.

One view at a time is rasterised and freed; the files wait in <out>/detail/.pending until every view is known to be
measurable and are moved into place then (on an error nothing stays).
Files, all under <out>/detail/ and full resolution:
    views/<view>.png      clay of the default camera of every view a region names
    extra/<key>.png       clay of the camera of spec.views[0] (size, centre, scale) turned around: mid_0..mid_7 at
                          elevation 0 and azimuth views[0].azimuth_deg + 22.5 + 45 * i (not wrapped), above and below at
                          views[0].azimuth_deg with elevation +45 and -45
    regions/<region>.png  white where an object of the region is the visible surface of its view, black elsewhere
                          (the union of its objects, before any crop)
Result {"views": {view: {"clay": abs path}}, "extra": {key: {"azimuth_deg", "elevation_deg", "clay", "areas": {object:
visible pixels}}}, "regions": {region: {"mask": abs path}}}. An object that is hidden in a view is not an error: its area
is 0 (a region without a single visible pixel only gets a warning). Errors, with nothing written and None returned:
non-finite vertices, a clay render without any pixel, a material that is not opaque on a region object or shown in front
of anything; a region that names a missing object (not in the GLB, no triangle, an outline part) or an unknown view
is an error and has no entry, the rest is still produced.
"""
import os
import shutil

import numpy as np

import visibility

MID_STEP = 45.0
MID_OFFSET = 22.5
ABOVE_BELOW = {"above": 45.0, "below": -45.0}
BACKGROUND = 0
SURFACE_MIN = 40  # darkest surface grey: always clearly apart from the background
KEY_LIGHT = np.array([-0.45, 0.55, 0.70])  # camera space: from the upper left, towards the viewer
FILL_LIGHT = np.array([0.60, -0.20, 0.50])
KEY_LIGHT = KEY_LIGHT / np.linalg.norm(KEY_LIGHT)
FILL_LIGHT = FILL_LIGHT / np.linalg.norm(FILL_LIGHT)
CAVITY_RADIUS_DIVISOR = 100  # pixel radius of the cavity window = longer side / this, at least 2
CAVITY_DEPTH = 0.04  # a surroundings this much (of ortho_scale) nearer than the pixel darkens it fully
CAVITY_STRENGTH = 0.55


def _box_sum(values, radius):
    """Sum of values over the (2r + 1)^2 window around every element, zeros outside."""
    size = 2 * radius + 1
    total = np.pad(values, ((radius + 1, radius), (radius + 1, radius))).cumsum(0).cumsum(1)
    return total[size:, size:] - total[:-size, size:] - total[size:, :-size] + total[:-size, :-size]


def shade(ids, depth, normal, view):
    """(height, width) uint8 grey clay image of a render_buffers result."""
    surface = ids > 0
    light = (0.16 + 0.62 * np.clip(normal @ KEY_LIGHT.astype(np.float32), 0, 1)
             + 0.14 * np.clip(normal @ FILL_LIGHT.astype(np.float32), 0, 1) + 0.08 * np.clip(normal[..., 2], 0, 1))
    if surface.any():
        radius = max(2, round(max(view["width"], view["height"]) / CAVITY_RADIUS_DIVISOR))
        shifted = np.where(surface, depth - depth[surface].min(), 0.0)
        near = _box_sum(surface.astype(np.float64), radius)
        mean = _box_sum(shifted, radius) / np.maximum(near, 1.0)
        cavity = np.clip((mean - shifted) / (CAVITY_DEPTH * view["ortho_scale"]), 0, 1)
        light = light * (1 - CAVITY_STRENGTH * cavity)
    grey = np.where(surface, np.clip(SURFACE_MIN + light * (255 - SURFACE_MIN), SURFACE_MIN, 255), BACKGROUND)
    return np.rint(grey).astype(np.uint8)


def extra_views(base):
    """[(key, view)] of the eight middle azimuths at elevation 0 and the views above and below, from the camera `base`."""
    azimuth = float(base["azimuth_deg"])
    views = [(f"mid_{i}", {**base, "azimuth_deg": azimuth + MID_OFFSET + MID_STEP * i, "elevation_deg": 0.0}) for i in range(8)]
    views += [(key, {**base, "azimuth_deg": azimuth, "elevation_deg": elevation}) for key, elevation in ABOVE_BELOW.items()]
    return views


def _safe_name(name):
    return isinstance(name, str) and name not in ("", ".", "..") and not any(c in name for c in "/\\\0")


def render_detail(geometry, unsupported, spec, out, errors, warnings):
    label = "detail_review"
    regions = spec["detail_review"]["regions"]
    views = {view["name"]: view for view in spec.get("views", [])}
    if not views:
        errors.append(f"{label}: needs spec.views for the camera; nothing is rendered")
        return None
    base = spec["views"][0]
    outline = set(spec.get("outline_parts", []))
    names = sorted(name for name in geometry if name not in outline)
    index = {name: i + 1 for i, name in enumerate(names)}
    parts = [(geometry[name][0], geometry[name][1], getattr(geometry[name], "single_sided", None)) for name in names]
    if not all(np.isfinite(verts).all() for verts, _t, _s in parts):
        errors.append(f"{label}: a mesh has non-finite vertex coordinates, nothing is measured")
        return None

    valid = []  # (region name, view name, [object, ...])
    for region in regions:
        name, view_name = region["name"], region["view"]
        text = f"{label} region {name}"
        if not _safe_name(name):
            errors.append(f"{text}: the name cannot be a file name")
            continue
        if view_name not in views:
            errors.append(f"{text}: view {view_name} is not in spec.views")
            continue
        bad = [obj for obj in region["objects"]
               if obj in outline or obj not in geometry or not len(geometry[obj][1])]
        for obj in bad:
            why = "is an outline part, not a real mesh" if obj in outline else "has no measured mesh in the GLB"
            errors.append(f"{text}: object {obj} {why}")
        if not bad:
            valid.append((name, view_name, list(region["objects"])))
    wanted = {obj for _n, _v, objects in valid for obj in objects}

    # what cannot be measured whatever the renders show: no render is made for it
    blocked = []
    for node, reasons in sorted(unsupported.items()):
        if node in outline:
            continue
        text = "; ".join(reasons)
        if node not in geometry:
            blocked.append(f"{label}: {node} uses {text} and matches no mesh of the GLB; the depth render cannot be trusted")
        elif node in wanted:
            blocked.append(f"{label}: {node} uses {text}; its visible area cannot be measured as an opaque surface")
    if blocked:
        errors.extend(blocked)
        return None

    # one view at a time: rasterise, count, stage the clay image and the masks of the regions that look through it, free
    # the buffers. The files wait in <out>/detail/.pending until every view is known to be measurable.
    root = os.path.join(out, "detail")
    pending = os.path.join(root, ".pending")
    staged, counts, hidden = [], {}, []  # staged: (pending path, final path)

    def stage(kind, name, image):
        path = os.path.join(pending, kind, name + ".png")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        visibility.write_png(path, image)
        staged.append((path, os.path.join(root, kind, name + ".png")))

    def discard():
        shutil.rmtree(pending, ignore_errors=True)
        try:
            os.rmdir(root)
        except OSError:
            pass

    jobs = [("views", view_name, views[view_name]) for view_name in dict.fromkeys(v for _n, v, _o in valid)]
    jobs += [("extra", key, view) for key, view in extra_views(base)]
    result = {"views": {}, "extra": {}, "regions": {}}
    try:
        for kind, key, view in jobs:
            ids, depth, normal = visibility.render_buffers(parts, view)
            image = shade(ids, depth, normal, view)
            del depth, normal
            counts[kind, key] = np.bincount(ids.ravel(), minlength=len(names) + 1)
            if not counts[kind, key][1:].any():
                blocked.append(f"{label}: the clay render of {'view ' if kind == 'views' else ''}{key} is empty; the asset does not appear in the frame")
            stage(kind, key, image)
            del image
            for name, view_name, objects in valid:
                if kind == "views" and view_name == key:
                    mask = np.isin(ids, [index[obj] for obj in objects])
                    stage("regions", name, np.where(mask, 255, 0).astype(np.uint8))
                    result["regions"][name] = {"mask": os.path.join(root, "regions", name + ".png")}
                    if not mask.any():
                        hidden.append(f"{label} region {name}: no object of it is visible in view {view_name}")
            del ids
            if kind == "views":
                result["views"][key] = {"clay": os.path.join(root, kind, key + ".png")}
            else:
                result["extra"][key] = {"azimuth_deg": view["azimuth_deg"], "elevation_deg": view["elevation_deg"],
                                        "clay": os.path.join(root, kind, key + ".png")}
        for node, reasons in sorted(unsupported.items()):
            if node not in outline and node in geometry and node not in wanted \
                    and any(count[index[node]] for count in counts.values()):
                blocked.append(f"{label}: {node} uses {'; '.join(reasons)} and shows in front; what it covers cannot be measured as opaque")
        if blocked:
            discard()
            errors.extend(blocked)
            return None
        for tmp, final in staged:
            os.makedirs(os.path.dirname(final), exist_ok=True)
            os.replace(tmp, final)
        shutil.rmtree(pending, ignore_errors=True)
    except BaseException:
        discard()
        raise
    for key, extra in result["extra"].items():
        extra["areas"] = {obj: int(counts["extra", key][index[obj]]) for obj in sorted(wanted)}
    warnings.extend(hidden)
    return result
