"""Detail-region checks: reference art against the real GLB, region by region, plus ten extra viewpoints.

    from detail_checks import check_details, validate_reference
    validate_reference(region)                        # the reference art of one region itself; raises ValueError
    result = check_details(spec, detail, out_dir)     # detail = inspection['detail'], out_dir = attempt-NNN/detail

`spec` is the normalised delivery spec: `spec['views']` (name, width, height, azimuth_deg, ...) and
`spec['detail_review']['regions']`, each {name, view, structure, objects, image, mask, crop [x, y, w, h],
lobes {edge, count, min_depth_px?}?, min_iou?} with absolute `image` and `mask` paths. `image` is the coloured
reference art, `mask` a white-on-black mask of this region only, same full size as `image`; `crop` encloses
the part. Names, paths, sizes and the lock are checked by the callers; this module re-checks what it needs
and raises ValueError for a contract or reference file that is badly wrong.

`detail` is what the inspection measured from the real GLB (outline shell and colour removed):
  views:   {view name: {clay: PNG path}}                    flat clay shading of the standard view
  regions: {region name: {mask: PNG path}}                  white/black, full size, depth aware, this region's objects
  extra:   {mid_0..mid_7, above, below: {azimuth_deg, elevation_deg, clay: PNG path, areas: {object: pixels}}}
Extra cameras share the size of spec.views[0]: mid_i looks from azimuth(views[0]) + 22.5 + 45 * i at elevation 0,
above / below from the azimuth of views[0] at +45 / -45 degrees. `areas` carries every individual object named by a region.

Per region the report holds `iou` (full-frame, reference mask against measured mask: a diagnostic, it fails
only below the region's own `min_iou`), `contour_px` (Hausdorff distance between the two outlines after the
centroids are aligned; smaller is more alike, also a diagnostic), `lobes` (measured count, only when the region
sets `lobes`), `pass`, `comparison` (enlarged reference / clay / mask-difference board) and `errors`.
A region passes without errors only: a missing or empty (switched off) measurement, a mask that leaves the crop,
a size mismatch, a blank clay frame, a lobe count that differs from the spec or a failed `min_iou` are errors.
Counting lobes: the outer profile along `edge` (top / bottom / left / right) is scanned for protrusions standing at
least `min_depth_px` (default 2) above the valleys around them, so toes or crest spikes count and fine ripples do not.

Result: {regions: {name: {...}}, sheet: path, errors: [str], warnings: [str], pass: bool}. Needs cv2 and numpy.
"""
import math
import re
from pathlib import Path

import cv2
import numpy as np

EXTRA_NAMES = tuple(f"mid_{i}" for i in range(8)) + ("above", "below")
EDGES = ("top", "bottom", "left", "right")
DEFAULT_MIN_DEPTH = 2
ANGLE_TOLERANCE_DEG = 1e-3
PANEL = 480  # long side of an enlarged panel
TILE_WIDTH, SHEET_COLUMNS, LABEL_HEIGHT = 320, 5, 24
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
FONT = cv2.FONT_HERSHEY_SIMPLEX


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


# ---------------------------------------------------------------------------------------------- images

def _read_image(path, what):
    """Read an 8-bit BGR(A) image; ValueError if it cannot be read."""
    if not isinstance(path, str) or not path:
        raise ValueError(f"{what}: path is missing")
    if not Path(path).is_file():
        raise ValueError(f"{what}: {path} does not exist")
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"{what}: {path} is not a readable image")
    if img.dtype == np.uint16:
        img = (img // 257).astype(np.uint8)
    elif img.dtype != np.uint8:
        raise ValueError(f"{what}: {path} has unsupported pixel type {img.dtype}")
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    return img


def _flat(img):
    """BGR copy; transparent pixels go to white."""
    if img.shape[2] == 4:
        alpha = img[:, :, 3:4].astype(np.float32) / 255.0
        return (img[:, :, :3] * alpha + 255.0 * (1.0 - alpha)).round().astype(np.uint8)
    return img[:, :, :3]


def _blank(img):
    """True when a frame shows nothing: fully transparent or a single flat colour."""
    if img.shape[2] == 4 and not (img[:, :, 3] > 0).any():
        return True
    flat = _flat(img)
    return bool((flat == flat[0, 0]).all())


def _read_mask(path, what):
    img = _read_image(path, what)
    gray = cv2.cvtColor(_flat(img) if img.shape[2] == 4 else img, cv2.COLOR_BGR2GRAY)
    return gray > 127


# ------------------------------------------------------------------------------------------------ lobes

def _profile(mask, edge):
    """Outward extent of the mask along `edge`, one value per line from the first to the last occupied one.
    A line with no foreground gets the inner bound: the mask's most inward pixel minus one."""
    a = mask if edge in ("top", "bottom") else mask.T  # a[depth, line]
    occupied = a.any(axis=0)
    lines = np.flatnonzero(occupied)
    if lines.size == 0:
        return np.zeros(0, dtype=np.int64)
    first = np.argmax(a, axis=0)
    last = a.shape[0] - 1 - np.argmax(a[::-1], axis=0)
    if edge in ("bottom", "right"):
        values, inner = last, int(first[lines].min()) - 1
    else:
        values, inner = -first, -int(last[lines].max()) - 1
    span = values[lines[0]:lines[-1] + 1].astype(np.int64)
    span[~occupied[lines[0]:lines[-1] + 1]] = inner
    return np.concatenate(([inner], span, [inner]))


def count_lobes(mask, edge, min_depth_px=DEFAULT_MIN_DEPTH):
    """Protrusions of the mask's outer outline along `edge`, each at least `min_depth_px` above the valleys beside it.
    A plain rectangle is one lobe; ripples smaller than `min_depth_px` are ignored."""
    if edge not in EDGES:
        raise ValueError(f"lobes edge must be one of {EDGES}, not {edge!r}")
    profile = _profile(np.asarray(mask, dtype=bool), edge)
    if profile.size == 0:
        return 0
    depth, peaks = min_depth_px, 0
    rising, top, low = True, int(profile[0]), int(profile[0])
    for value in profile[1:].tolist():
        if rising:
            if value > top:
                top = value
            elif value <= top - depth:
                peaks, rising, low = peaks + 1, False, value
        elif value < low:
            low = value
        elif value >= low + depth:
            rising, top = True, value
    return peaks


# ------------------------------------------------------------------------------------------- contracts

def _check_lobes_spec(region):
    lobes = region.get("lobes")
    if lobes is None:
        return None
    name = region["name"]
    if (not isinstance(lobes, dict) or lobes.get("edge") not in EDGES or not _integer(lobes.get("count")) or lobes["count"] < 1
            or not (lobes.get("min_depth_px") is None or (_integer(lobes["min_depth_px"]) and lobes["min_depth_px"] >= 1))):
        raise ValueError(f"region {name}: lobes must be {{edge: one of {EDGES}, count: integer >= 1, min_depth_px?: integer >= 1}}")
    return lobes["edge"], lobes["count"], lobes.get("min_depth_px") or DEFAULT_MIN_DEPTH


def _check_region_shape(region):
    if not isinstance(region, dict):
        raise ValueError(f"detail_review region must be an object: {region!r}")
    name = region.get("name")
    if not isinstance(name, str) or not NAME.match(name):
        raise ValueError(f"detail_review region needs a plain file-safe name: {name!r}")
    crop = region.get("crop")
    if not (isinstance(crop, (list, tuple)) and len(crop) == 4 and all(_integer(v) for v in crop)
            and crop[0] >= 0 and crop[1] >= 0 and crop[2] > 0 and crop[3] > 0):
        raise ValueError(f"region {name}: crop must be [x, y, w, h] integers with x, y >= 0 and w, h > 0")
    objects = region.get("objects")
    if not (isinstance(objects, list) and objects and all(isinstance(o, str) and o for o in objects) and len(set(objects)) == len(objects)):
        raise ValueError(f"region {name}: objects must be a non-empty list of unique object names")
    if "min_iou" in region and not (_number(region["min_iou"]) and 0 < region["min_iou"] <= 1):
        raise ValueError(f"region {name}: min_iou must be a number above 0 and at most 1")
    _check_lobes_spec(region)


def _load_reference(region):
    """Validate one region's reference art; returns (BGR image, boolean mask, info). ValueError on any contradiction."""
    _check_region_shape(region)
    name = region["name"]
    image = _read_image(region.get("image"), f"region {name}: image")
    mask = _read_mask(region.get("mask"), f"region {name}: mask")
    height, width = image.shape[:2]
    if mask.shape != (height, width):
        raise ValueError(f"region {name}: mask is {mask.shape[1]}x{mask.shape[0]} but the image is {width}x{height}")
    x, y, w, h = region["crop"]
    if x + w > width or y + h > height:
        raise ValueError(f"region {name}: crop {[x, y, w, h]} lies outside the {width}x{height} image")
    if not mask.any():
        raise ValueError(f"region {name}: reference mask is empty")
    ys, xs = np.nonzero(mask)
    box = [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]
    if box[0] < x or box[1] < y or box[2] > x + w or box[3] > y + h:
        outside = int(mask.sum() - mask[y:y + h, x:x + w].sum())
        raise ValueError(f"region {name}: reference mask is cut off by the crop {[x, y, w, h]} ({outside} px outside, mask spans "
                         f"x {box[0]}..{box[2]}, y {box[1]}..{box[3]})")
    flat = _flat(image)[y:y + h, x:x + w]
    if (flat == flat[0, 0]).all():
        raise ValueError(f"region {name}: the reference image shows nothing inside the crop (one flat colour)")
    info = {"mask_px": int(mask.sum()), "bbox": [box[0], box[1], box[2] - box[0], box[3] - box[1]]}
    lobes = _check_lobes_spec(region)
    if lobes:
        edge, count, depth = lobes
        found = count_lobes(mask, edge, depth)
        info["lobes"] = found
        if found != count:
            raise ValueError(f"region {name}: the reference mask has {found} lobes along the {edge} edge (min depth {depth} px), "
                             f"the spec says {count}")
    return image, mask, info


def validate_reference(region):
    """Check the reference art of one region on its own: readable image, mask of the same size, a non-empty mask that the
    crop does not cut off, and a lobe count that matches `lobes`. Returns {mask_px, bbox, lobes?}; ValueError otherwise."""
    return _load_reference(region)[2]


def _contract(spec, detail):
    if not isinstance(spec, dict) or not isinstance(spec.get("detail_review"), dict):
        raise ValueError("spec has no detail_review")
    regions = spec["detail_review"].get("regions")
    if not isinstance(regions, list) or not regions:
        raise ValueError("detail_review.regions must be a non-empty list")
    views = spec.get("views")
    if not isinstance(views, list) or not views:
        raise ValueError("spec.views must be a non-empty list")
    by_view = {}
    for view in views:
        if not (isinstance(view, dict) and isinstance(view.get("name"), str) and _integer(view.get("width")) and _integer(view.get("height"))
                and view["width"] > 0 < view["height"] and _number(view.get("azimuth_deg")) and _number(view.get("elevation_deg", 0))):
            raise ValueError(f"spec view needs name, positive integer width and height, azimuth_deg: {view!r}")
        by_view[view["name"]] = view
    names = set()
    for region in regions:
        _check_region_shape(region)
        if region["name"] in names:
            raise ValueError(f"duplicate detail_review region {region['name']!r}")
        names.add(region["name"])
        if region.get("view") not in by_view:
            raise ValueError(f"region {region['name']}: view {region.get('view')!r} is not in spec.views")
    if not isinstance(detail, dict):
        raise ValueError("detail must be an object")
    for key in ("views", "regions", "extra"):
        if not isinstance(detail.get(key), dict):
            raise ValueError(f"detail.{key} must be an object")
    return regions, views


# ------------------------------------------------------------------------------------------ measuring

def _contour(ref, mod):
    """Hausdorff and mean distance between the two outlines after aligning the centroids (integer shift).
    Returns (max_px, mean_px, (dx, dy)); both masks must be non-empty and the same shape."""
    ry, rx = np.nonzero(ref)
    my, mx = np.nonzero(mod)
    dx, dy = int(round(rx.mean() - mx.mean())), int(round(ry.mean() - my.mean()))
    x0, x1 = min(rx.min(), mx.min() + dx) - 2, max(rx.max(), mx.max() + dx) + 3
    y0, y1 = min(ry.min(), my.min() + dy) - 2, max(ry.max(), my.max() + dy) + 3
    canvas = (int(y1 - y0), int(x1 - x0))
    a, b = np.zeros(canvas, np.uint8), np.zeros(canvas, np.uint8)
    a[ry - y0, rx - x0] = 1
    b[my + dy - y0, mx + dx - x0] = 1
    edge_a = (a > 0) & (cv2.erode(a, np.ones((3, 3), np.uint8)) == 0)
    edge_b = (b > 0) & (cv2.erode(b, np.ones((3, 3), np.uint8)) == 0)
    to_a = cv2.distanceTransform(np.where(edge_a, 0, 255).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    to_b = cv2.distanceTransform(np.where(edge_b, 0, 255).astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
    from_b, from_a = to_a[edge_b], to_b[edge_a]
    worst = float(max(from_b.max(), from_a.max()))
    mean = float((from_b.sum() + from_a.sum()) / (from_b.size + from_a.size))
    return worst, mean, (dx, dy)


def _angle_gap(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


# ------------------------------------------------------------------------------------------ drawing

def _text(img, text, origin, scale=0.5, color=(255, 255, 255)):
    cv2.putText(img, text, origin, FONT, scale, (0, 0, 0), 3, cv2.LINE_AA)
    cv2.putText(img, text, origin, FONT, scale, color, 1, cv2.LINE_AA)


def _zoom(img, crop, interpolation):
    x, y, w, h = crop
    scale = PANEL / max(w, h)
    size = (max(1, round(w * scale)), max(1, round(h * scale)))
    return cv2.resize(img[y:y + h, x:x + w], size, interpolation=interpolation)


def _placeholder(crop, text):
    w, h = crop[2], crop[3]
    scale = PANEL / max(w, h)
    img = np.full((max(1, round(h * scale)), max(1, round(w * scale)), 3), 96, np.uint8)
    _text(img, text, (8, img.shape[0] // 2))
    return img


def _diff(ref, mod):
    """Mask difference: grey where both agree, red where the reference has the part and the GLB does not, blue where only the GLB does."""
    img = np.full((*ref.shape, 3), 32, np.uint8)
    img[ref & mod] = (200, 200, 200)
    img[ref & ~mod] = (60, 60, 255)   # BGR red: missing in the GLB
    img[~ref & mod] = (255, 140, 40)  # BGR blue: extra in the GLB
    return img


def _board(panels, titles, footer):
    height = max(p.shape[0] for p in panels) + LABEL_HEIGHT
    board = np.full((height + LABEL_HEIGHT, sum(p.shape[1] for p in panels) + 8 * (len(panels) + 1), 3), 48, np.uint8)
    x = 8
    for panel, title in zip(panels, titles):
        board[LABEL_HEIGHT:LABEL_HEIGHT + panel.shape[0], x:x + panel.shape[1]] = panel
        _text(board, title, (x, LABEL_HEIGHT - 7))
        x += panel.shape[1] + 8
    _text(board, footer, (8, board.shape[0] - 7))
    return board


def _write(path, img):
    if not cv2.imwrite(str(path), img):
        raise ValueError(f"cannot write {path}")
    return str(path)


# ------------------------------------------------------------------------------------------ regions

def _check_region(region, detail, out):
    name = region["name"]
    image, ref, info = _load_reference(region)
    errors = []
    crop = region["crop"]
    x, y, w, h = crop
    height, width = ref.shape
    lobes = _check_lobes_spec(region)
    row = {"view": region["view"], "objects": list(region["objects"]), "measured": False, "iou": 0.0,
           "contour_px": float(math.hypot(width, height)), "mask_px_reference": info["mask_px"]}
    if lobes:
        row["lobes_reference"] = info["lobes"]

    clay = None
    entry = detail["views"].get(region["view"])
    path = entry.get("clay") if isinstance(entry, dict) else None
    if not isinstance(path, str) or not Path(path).is_file():
        errors.append(f"no clay render of view {region['view']} was measured")
    else:
        try:
            clay = _read_image(path, f"view {region['view']} clay")
        except ValueError as exc:
            errors.append(str(exc))
        else:
            if clay.shape[:2] != (height, width):
                errors.append(f"clay of view {region['view']} is {clay.shape[1]}x{clay.shape[0]}, the reference is {width}x{height}")
                clay = None
            elif _blank(clay):
                errors.append(f"clay of view {region['view']} is a blank frame")
                clay = None

    mod = None
    entry = detail["regions"].get(name)
    path = entry.get("mask") if isinstance(entry, dict) else None
    if not isinstance(path, str) or not Path(path).is_file():
        errors.append("no measured mask of this region")
    else:
        try:
            mod = _read_mask(path, f"region {name}: measured mask")
        except ValueError as exc:
            errors.append(str(exc))
        else:
            if mod.shape != (height, width):
                errors.append(f"measured mask is {mod.shape[1]}x{mod.shape[0]}, the reference is {width}x{height}")
                mod = None
            elif not mod.any():
                errors.append("measured mask is empty: the part is switched off, hidden or not rendered")
                mod = None
    if mod is not None:
        row["measured"] = True
        row["mask_px_measured"] = int(mod.sum())
        inter, union = int((ref & mod).sum()), int((ref | mod).sum())
        row["iou"] = inter / union
        worst, mean, shift = _contour(ref, mod)
        row.update({"contour_px": round(worst, 3), "contour_mean_px": round(mean, 3), "contour_shift_px": list(shift)})
        if "min_iou" in region and row["iou"] < region["min_iou"]:
            errors.append(f"IoU {row['iou']:.4f} is below min_iou {region['min_iou']}")
        outside = int(mod.sum() - mod[y:y + h, x:x + w].sum())
        if outside:
            errors.append(f"measured mask has {outside} px outside the crop {list(crop)}")
        if lobes:
            edge, count, depth = lobes
            found = count_lobes(mod, edge, depth)
            row["lobes"] = found
            if found != count:
                errors.append(f"measured mask has {found} lobes along the {edge} edge (min depth {depth} px), the spec says {count}")
        elif worst > 0.1 * max(w, h) and row["iou"] >= 0.5:
            row["warnings"] = [f"outline differs locally by up to {worst:.1f} px (10 % of the crop side is {0.1 * max(w, h):.1f}); read the comparison board"]
    elif lobes:
        row["lobes"] = 0

    reference_panel = _zoom(_flat(image), crop, cv2.INTER_LINEAR)
    clay_panel = _zoom(_flat(clay), crop, cv2.INTER_LINEAR) if clay is not None else _placeholder(crop, "no clay")
    diff_panel = _zoom(_diff(ref, mod), crop, cv2.INTER_NEAREST) if mod is not None else _placeholder(crop, "no mask")
    stats = f"{name}  IoU {row['iou']:.3f}  contour {row['contour_px']:.1f}px"
    if "lobes" in row:
        stats += f"  lobes {row['lobes']}/{lobes[1]}"
    row["comparison"] = _write(out / f"{name}_comparison.png", _board(
        [reference_panel, clay_panel, diff_panel], ["reference", "GLB clay", "mask diff: red=missing blue=extra"], stats + ("  FAIL" if errors else "")))
    row["errors"] = errors
    row["pass"] = not errors
    return row


# ---------------------------------------------------------------------------------------- extra views

def _check_extra(spec_views, regions, detail, out):
    """The ten extra viewpoints: validated cameras, clay frames and per-object areas, and one overview sheet."""
    base = spec_views[0]
    size = (base["height"], base["width"])
    errors, warnings, tiles = [], [], []
    extra = detail["extra"]
    objects = sorted({o for region in regions for o in region["objects"]})
    visible = {region["name"]: 0 for region in regions}
    for name in sorted(set(extra) - set(EXTRA_NAMES)):
        warnings.append(f"extra view {name} is not a standard additional view")
    for index, name in enumerate(EXTRA_NAMES):
        entry = extra.get(name)
        problems = []
        image = None
        label = name
        if not isinstance(entry, dict):
            problems.append("was not measured")
        else:
            wanted = ((base["azimuth_deg"] + 22.5 + 45 * index, 0.0) if index < 8
                      else (base["azimuth_deg"], 45.0 if name == "above" else -45.0))
            for key, expected in zip(("azimuth_deg", "elevation_deg"), wanted):
                value = entry.get(key)
                if not _number(value):
                    problems.append(f"{key} is missing or not a number")
                elif (_angle_gap(value, expected) if key == "azimuth_deg" else abs(value - expected)) > ANGLE_TOLERANCE_DEG:
                    problems.append(f"{key} is {value}, the standard camera needs {expected % 360 if key == 'azimuth_deg' else expected}")
            if _number(entry.get("azimuth_deg")) and _number(entry.get("elevation_deg")):
                label = f"{name} az {entry['azimuth_deg']:g} el {entry['elevation_deg']:g}"
            path = entry.get("clay")
            if not isinstance(path, str) or not Path(path).is_file():
                problems.append("has no clay render")
            else:
                try:
                    image = _read_image(path, f"extra view {name} clay")
                except ValueError as exc:
                    problems.append(str(exc))
                else:
                    if image.shape[:2] != size:
                        problems.append(f"clay is {image.shape[1]}x{image.shape[0]}, the cameras use {size[1]}x{size[0]}")
                        image = None
                    elif _blank(image):
                        problems.append("clay is a blank frame")
                        image = None
            areas = entry.get("areas")
            if not isinstance(areas, dict):
                problems.append("areas are missing")
            else:
                bad = [o for o in objects if not _integer(areas.get(o)) or areas[o] < 0]
                if bad:
                    problems.append(f"areas missing or not non-negative integers for {', '.join(bad)}")
                else:
                    for region in regions:  # all zero is legal: a back view may hide every detail object (eyes)
                        visible[region["name"]] += sum(areas[o] for o in region["objects"])
        errors += [f"extra view {name}: {text}" for text in problems]
        tiles.append((label, image, bool(problems)))
    for region in regions:
        if not visible[region["name"]] and not errors:
            warnings.append(f"region {region['name']}: its objects are not visible in any extra view")
    scale = TILE_WIDTH / base["width"]
    tile_size = (TILE_WIDTH, max(1, round(base["height"] * scale)))
    cells = []
    for label, image, failed in tiles:
        cell = np.full((tile_size[1] + LABEL_HEIGHT, tile_size[0], 3), 64, np.uint8)
        if image is not None:
            cell[LABEL_HEIGHT:] = cv2.resize(_flat(image), tile_size, interpolation=cv2.INTER_AREA)
        else:
            _text(cell, "MISSING", (8, LABEL_HEIGHT + tile_size[1] // 2), 0.7, (80, 80, 255))
        _text(cell, label, (4, LABEL_HEIGHT - 7), 0.45, (80, 80, 255) if failed else (255, 255, 255))
        cells.append(cell)
    rows = [np.hstack(cells[i:i + SHEET_COLUMNS]) for i in range(0, len(cells), SHEET_COLUMNS)]
    sheet = _write(out / "extra_views.png", np.vstack(rows))
    return sheet, errors, warnings


# --------------------------------------------------------------------------------------------- public

def check_details(spec, detail, out):
    regions, views = _contract(spec, detail)
    out = Path(out)
    for region in regions:  # the references first: a bad reference stops everything before any output
        _load_reference(region)
    out.mkdir(parents=True, exist_ok=True)
    result = {"regions": {}, "errors": [], "warnings": []}
    for region in regions:
        row = _check_region(region, detail, out)
        result["regions"][region["name"]] = row
        result["errors"] += [f"region {region['name']}: {text}" for text in row["errors"]]
        result["warnings"] += [f"region {region['name']}: {text}" for text in row.get("warnings", [])]
    known = {region["name"] for region in regions}
    result["warnings"] += [f"measured region {name} is not in the spec" for name in detail["regions"] if name not in known]
    sheet, errors, warnings = _check_extra(views, regions, detail, out)
    result["sheet"] = sheet
    result["errors"] += errors
    result["warnings"] += warnings
    result["pass"] = not result["errors"]
    return result
