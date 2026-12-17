"""Input contract of spec.detail_review and the checks on what was measured for it; shared by the lock and the gate run.

    spec.detail_review = {"regions": [{
        "name": "toes",                      # safe file name, unique over all regions (also ignoring case)
        "view": "front",                     # a name from spec.views
        "structure": "three toes joined to the ankle ...",   # the 3D structure / connection plan, non-empty text
        "objects": ["FootMinus"],            # real mesh names, unique in the list, never an outline shell (outline_parts)
        "image": "front-color.png",          # registered coloured reference picture (PNG, the view's full size)
        "mask": "left-foot.png",             # this region's own white-on-black PNG, the same full size as the image
        "crop": [x, y, w, h],                # integer top-left box inside the picture, w and h positive
        "lobes": {"edge": "bottom", "count": 3, "min_depth_px": 2},   # optional: outer-contour protrusions on one side
        "min_iou": 0.8}]}                    # optional, only when the user asked for a floor; never a global default

Nothing is optional except `lobes` and `min_iou`; unknown keys, empty values, booleans and non-finite numbers are errors.
`image` and `mask` are relative to the spec file (or absolute); the lock turns them into absolute paths and records their
SHA-256 in lock["detail_references"] = {region: {"image": {path, sha256}, "mask": {path, sha256}}}.
Standard library only; the contents of the pictures are checked by detail_checks.validate_reference (called by the gate).
"""
import math
import re
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")  # becomes a file name in attempt-NNN/detail/
EXTRA_VIEWS = tuple(f"mid_{i}" for i in range(8)) + ("above", "below")
RESERVED = {"sheet", "report", "extra", "detail", *EXTRA_VIEWS}  # file names the detail output uses itself
KEYS = {"regions"}
REQUIRED = {"name", "view", "structure", "objects", "image", "mask", "crop"}
REGION_KEYS = REQUIRED | {"lobes", "min_iou"}
EDGES = ("top", "bottom", "left", "right")
LOBE_REQUIRED = {"edge", "count"}
LOBE_KEYS = LOBE_REQUIRED | {"min_depth_px"}
MAX_STRUCTURE = 4000


def _number(value, what, positive=False):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or (positive and value <= 0):
        raise ValueError(f"{what} must be a finite {'positive ' if positive else ''}number, not {value!r}")
    return value


def _integer(value, what, minimum):
    if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
        raise ValueError(f"{what} must be an integer >= {minimum}, not {value!r}")
    return value


def _text(value, what):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{what} must be a non-empty string")
    return value


def regions(spec):
    review = spec.get("detail_review")
    return list(review["regions"]) if isinstance(review, dict) and isinstance(review.get("regions"), list) else []


def object_names(spec):
    """Every object of every region, once, in first-seen order."""
    seen = {}
    for region in regions(spec):
        for obj in region["objects"]:
            seen.setdefault(obj, None)
    return list(seen)


def _lobes(lobes, where):
    if not isinstance(lobes, dict):
        raise ValueError(f"{where}: lobes must be an object")
    missing, unknown = sorted(LOBE_REQUIRED - set(lobes)), sorted(set(lobes) - LOBE_KEYS)
    if missing or unknown:
        raise ValueError(f"{where}: lobes missing keys {missing}, unknown keys {unknown}; allowed {sorted(LOBE_KEYS)}")
    if lobes["edge"] not in EDGES:
        raise ValueError(f"{where}: lobes.edge must be one of {list(EDGES)}")
    _integer(lobes["count"], f"{where}: lobes.count", 1)
    if "min_depth_px" in lobes:
        _integer(lobes["min_depth_px"], f"{where}: lobes.min_depth_px", 1)


def normalize(spec, spec_dir, png_size, sha256_file):
    """Validate spec["detail_review"] against the already normalized views, make image and mask absolute (in place) and
    return {region: {"image": {path, sha256}, "mask": {path, sha256}}}. Raises ValueError for anything unusable."""
    review = spec["detail_review"]
    if not isinstance(review, dict):
        raise ValueError("spec.detail_review must be an object")
    unknown = sorted(set(review) - KEYS)
    if unknown or "regions" not in review:
        raise ValueError(f"spec.detail_review: unknown keys {unknown}, required key regions; allowed {sorted(KEYS)}")
    items = review["regions"]
    if not isinstance(items, list) or not items:
        raise ValueError("spec.detail_review.regions must be a non-empty list")
    views = {v["name"]: v for v in spec.get("views") or []}
    if not views:
        raise ValueError("spec.detail_review needs spec.views: a region is checked in one of the views")
    outline = set(spec.get("outline_parts", []))
    refs, names, masks = {}, set(), set()
    for i, region in enumerate(items):
        where = f"spec.detail_review.regions[{i}]"
        if not isinstance(region, dict):
            raise ValueError(f"{where} must be an object")
        missing, extra = sorted(REQUIRED - set(region)), sorted(set(region) - REGION_KEYS)
        if missing or extra:
            raise ValueError(f"{where}: missing keys {missing}, unknown keys {extra}; allowed {sorted(REGION_KEYS)}")
        name = region["name"]
        if not isinstance(name, str) or not NAME.fullmatch(name):
            raise ValueError(f"{where}: name must match {NAME.pattern} (it becomes a file name): {name!r}")
        if name.lower() in RESERVED:
            raise ValueError(f"{where}: name {name} is used by the detail output itself; reserved {sorted(RESERVED)}")
        if name.lower() in names:
            raise ValueError(f"spec.detail_review: duplicate region name {name}, also ignoring case")
        names.add(name.lower())
        where = f"region {name}"
        view = views.get(region["view"]) if isinstance(region["view"], str) else None
        if view is None:
            raise ValueError(f"{where}: view {region['view']!r} is not one of the spec views {sorted(views)}")
        text = _text(region["structure"], f"{where}: structure")
        if len(text) > MAX_STRUCTURE:
            raise ValueError(f"{where}: structure is longer than {MAX_STRUCTURE} characters")
        objects = region["objects"]
        if not isinstance(objects, list) or not objects or not all(isinstance(o, str) and o for o in objects):
            raise ValueError(f"{where}: objects must be a non-empty list of mesh names")
        if len(set(objects)) != len(objects):
            raise ValueError(f"{where}: objects lists a mesh twice")
        shells = sorted(set(objects) & outline)
        if shells:
            raise ValueError(f"{where}: {shells} are outline shells (outline_parts); a region measures the real meshes, not the outline")
        if "lobes" in region:
            _lobes(region["lobes"], where)
        if "min_iou" in region and not 0 < _number(region["min_iou"], f"{where}: min_iou") <= 1:
            raise ValueError(f"{where}: min_iou must be in (0, 1]")
        found = {}
        for key in ("image", "mask"):
            path = (spec_dir / region[key]).resolve() if isinstance(region[key], str) and region[key] else None
            if not path or not path.is_file():
                raise ValueError(f"{where}: {key} missing: {path or region[key]!r}")
            width, height = png_size(path)
            if (width, height) != (view["width"], view["height"]):
                raise ValueError(f"{where}: {key} is {width}x{height}, view {region['view']} is {view['width']}x{view['height']}; "
                                 f"image and mask must have the view's full size")
            region[key] = str(path)
            found[key] = {"path": str(path), "sha256": sha256_file(path)}
        if found["image"]["path"] == found["mask"]["path"]:
            raise ValueError(f"{where}: image and mask must be different files")
        if found["mask"]["path"] in masks:
            raise ValueError(f"{where}: mask {found['mask']['path']} is already another region's mask; each region needs its own")
        masks.add(found["mask"]["path"])
        crop = region["crop"]
        if not isinstance(crop, list) or len(crop) != 4:
            raise ValueError(f"{where}: crop must be [x, y, w, h]")
        x, y, w, h = (_integer(v, f"{where}: crop", 0) for v in crop)
        if w < 1 or h < 1 or x + w > view["width"] or y + h > view["height"]:
            raise ValueError(f"{where}: crop {crop} is empty or lies outside the {view['width']}x{view['height']} picture")
        refs[name] = found
    return refs


def verify_locked(spec, recorded, png_size, sha256_file):
    """The locked pictures against disk; return the list of problems (empty when nothing moved)."""
    problems = []
    review = spec.get("detail_review")
    if review is None:
        return [f"lock has detail references {sorted(recorded)} but the spec has no detail_review"] if recorded else []
    recorded = recorded if isinstance(recorded, dict) else {}
    views = {v["name"]: v for v in spec.get("views") or []}
    items = regions(spec)
    names = [r.get("name") for r in items]
    if set(names) != set(recorded):
        problems.append(f"lock detail references {sorted(recorded)} differ from the regions {sorted(map(str, names))}")
    for region in items:
        name, view = region.get("name"), views.get(region.get("view"))
        for key in ("image", "mask"):
            ref = (recorded.get(name) or {}).get(key)
            if not isinstance(ref, dict) or not isinstance(ref.get("path"), str) or not isinstance(ref.get("sha256"), str):
                problems.append(f"detail {name} {key} is not recorded in the lock")
                continue
            file = Path(ref["path"])
            if not file.is_file():
                problems.append(f"detail {name} {key} missing: {file}")
            elif sha256_file(file) != ref.get("sha256"):
                problems.append(f"detail {name} {key} changed: {file}")
            else:
                try:
                    size = list(png_size(file))
                except Exception as err:  # a changed file that is no PNG any more
                    problems.append(f"detail {name} {key} unreadable: {err}")
                    continue
                if region.get(key) != ref["path"] or view is None or size != [view.get("width"), view.get("height")]:
                    problems.append(f"detail {name} {key} size or path no longer matches the locked region")
    return problems


def _resolve(exists, path, base):
    if not isinstance(path, str) or not path:
        return False
    return any(exists(p) for p in ((Path(path),) if Path(path).is_absolute() else (base / path, base / "detail" / path)))


def verify_extra(spec, detail, base, exists):
    """inspection.detail.extra: the eight in-between views, above and below, each with its angles, clay render and the
    visible pixel count of every object of every region. A missing view or object is not measured (ValueError)."""
    extra = detail.get("extra") if isinstance(detail, dict) else None
    if not isinstance(extra, dict):
        raise ValueError("inspection.detail.extra was not measured")
    missing = [k for k in EXTRA_VIEWS if k not in extra]
    if missing:
        raise ValueError(f"inspection.detail.extra has no {missing}")
    objects = object_names(spec)
    for key in EXTRA_VIEWS:
        row = extra[key]
        where = f"inspection.detail.extra.{key}"
        if not isinstance(row, dict):
            raise ValueError(f"{where} was not measured")
        for angle in ("azimuth_deg", "elevation_deg"):
            _number(row.get(angle), f"{where}.{angle}")
        if key == "above" and not row["elevation_deg"] > 0 or key == "below" and not row["elevation_deg"] < 0:
            raise ValueError(f"{where}: elevation_deg {row['elevation_deg']} is not {'above' if key == 'above' else 'below'} the model")
        if not _resolve(exists, row.get("clay"), base):
            raise ValueError(f"{where}: clay render missing: {row.get('clay')!r}")
        areas = row.get("areas")
        if not isinstance(areas, dict):
            raise ValueError(f"{where}.areas was not measured")
        absent = [o for o in objects if o not in areas]
        if absent:
            raise ValueError(f"{where}.areas has no measurement for {absent}; an object that is absent is an error, not zeros")
        for obj, area in areas.items():
            _integer(area, f"{where}.areas[{obj}]", 0)


def verify_report(spec, report, base, exists):
    """What detail_checks.check_details returned, against the locked regions. Anything missing or inconsistent raises
    ValueError (the run is then not trusted); a region that fails its checks is a failure in report["errors"]."""
    if not isinstance(report, dict):
        raise ValueError("detail_checks.check_details did not return a dict")
    rows = report.get("regions")
    wanted = {r["name"]: r for r in regions(spec)}
    if not isinstance(rows, dict) or set(rows) != set(wanted):
        raise ValueError(f"detail report regions {sorted(rows) if isinstance(rows, dict) else rows!r} are not the locked regions {sorted(wanted)}")
    errors, warnings = report.get("errors"), report.get("warnings")
    for label, value in (("errors", errors), ("warnings", warnings)):
        if not isinstance(value, list) or not all(isinstance(e, str) for e in value):
            raise ValueError(f"detail report {label} must be a list of strings")
    failed = False
    for name, region in wanted.items():
        row, where = rows[name], f"detail region {name}"
        if not isinstance(row, dict):
            raise ValueError(f"{where} was not measured")
        iou = _number(row.get("iou"), f"{where}: iou")
        if not 0 <= iou <= 1:
            raise ValueError(f"{where}: iou {iou} is not in 0..1")
        if _number(row.get("contour_px"), f"{where}: contour_px") < 0:
            raise ValueError(f"{where}: contour_px must not be negative")
        if not isinstance(row.get("pass"), bool):
            raise ValueError(f"{where}: no pass flag")
        measured = row.get("measured", True)  # a region whose mask is empty is reported measured=False, pass=False: a failure, not a tool error
        if not isinstance(measured, bool) or (not measured and row["pass"]):
            raise ValueError(f"{where}: measured={measured!r} with pass={row['pass']}; an unmeasured region cannot pass")
        if "lobes" in region and (measured or "lobes" in row):
            _integer(row.get("lobes"), f"{where}: lobes", 0)
        elif row.get("lobes") is not None:
            _integer(row["lobes"], f"{where}: lobes", 0)
        if not _resolve(exists, row.get("comparison"), base):
            raise ValueError(f"{where}: comparison picture missing: {row.get('comparison')!r}")
        if row["pass"] and (("min_iou" in region and iou < region["min_iou"])
                            or ("lobes" in region and row.get("lobes") != region["lobes"]["count"])):
            raise ValueError(f"{where}: reports pass although its iou {iou} / lobes {row.get('lobes')} miss the locked "
                             f"min_iou {region.get('min_iou')} / count {(region.get('lobes') or {}).get('count')}")
        failed = failed or not row["pass"]
    if failed and not errors:
        raise ValueError("detail report has a failed region but no error message")
    if not _resolve(exists, report.get("sheet"), base):
        raise ValueError(f"detail report sheet missing: {report.get('sheet')!r}")
