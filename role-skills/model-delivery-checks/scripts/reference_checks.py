"""2D reference checks for a source-locked model: silhouette and landmark fit per view.

    from reference_checks import check_views
    result = check_views(views, measured, out_dir)

`views` is the spec's view list after the lock step: name, width and height (ints), reference (absolute path,
white silhouette on black) and landmarks [{name, xy, tolerance_px, ...}]. `measured` holds what Blender produced:
{view name: {'mask': absolute PNG path, 'landmarks': {landmark name: [x, y]}}}.
Deltas are always measured minus reference.

Bad input (an empty view list, a duplicate or malformed spec entry, a reference that cannot be read or is
empty) raises. A wrong or missing measurement never raises: it is an error on that view, and everything
else that can still be computed is kept. Every view and every landmark of the spec is required. A view whose
spec lists no landmarks may measure none; a spec without any landmark in any view is rejected.
Each view's `pass` is its own diagnosis; `summary['all_pass']` is the verdict over the whole required set.
The silhouette tolerances (centre 1.5 %, size 3 % for `front` and 5 % otherwise) and the mask comparison come from
multiview_fit_report.py, the landmark comparison from landmark_fit_report.py. IoU and pixel deltas are diagnostics unless
the view sets `min_iou` (0 < min_iou <= 1): then an IoU below it fails, exactly equal passes.

A view may list `visible_parts`: a non-empty list of {object, area_px, width_px, height_px}; each of the three is an
inclusive [min, max] range of non-negative integers and at least one is required (no other keys). The measurement
carries `visible_parts: {object: {area_px, width_px, height_px}}` (integers, rendered with depth and occlusion).
A fully occluded part measures 0 in all three and is checked like any value, so only ranges with a positive minimum
fail it. A part, key or value that is absent or not a non-negative integer is a measurement error, never a 0.
The view report gets `visible_parts[object] = {area_px, width_px, height_px, expected, pass, errors}`; a failing
part names the object, the metric and the distance to the nearest bound, in the view's and the top-level `errors`.
Landmarks are independent of visible parts.
"""
import importlib.util
import math
import sys
from pathlib import Path

import cv2
import numpy as np

_SKILLS = Path(__file__).resolve().parents[2] / "cc-blender" / "skills"
sys.path.insert(0, str(Path(__file__).resolve().parent))
from visible_spec import PART_METRICS, validate_visible_parts  # noqa: E402


def _load(module, relative):
    spec = importlib.util.spec_from_file_location(module, _SKILLS / relative)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


_fit = _load("multiview_fit_report", "multiview-fit-loop/scripts/multiview_fit_report.py")
_landmarks = _load("landmark_fit_report", "landmark-fit-repair/scripts/landmark_fit_report.py")

MASK_MODE = "bright"  # reference and Blender masks are both white on black
EXPECTED, MEASURED = (255, 0, 255), (255, 255, 255)  # overlay marks (RGB): tolerance circle, measured point


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _validate(views):
    if not isinstance(views, list) or not views:
        raise ValueError("views must be a non-empty list")
    names, total = set(), 0
    for view in views:
        name = view.get("name") if isinstance(view, dict) else None
        if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", ".."):
            raise ValueError(f"view needs a plain name: {view!r}")
        if name in names:
            raise ValueError(f"duplicate view {name!r}")
        names.add(name)
        for key in ("width", "height"):
            if not isinstance(view.get(key), int) or isinstance(view[key], bool) or view[key] <= 0:
                raise ValueError(f"view {name!r}: {key} must be a positive integer")
        if not isinstance(view.get("reference"), str) or not view["reference"]:
            raise ValueError(f"view {name!r}: reference path is required")
        if "min_iou" in view and not (_number(view["min_iou"]) and 0 < view["min_iou"] <= 1):
            raise ValueError(f"view {name!r}: min_iou must be a number above 0 and at most 1")
        seen = set()
        for mark in view.get("landmarks", []):
            label = mark.get("name") if isinstance(mark, dict) else None
            if not isinstance(label, str) or not label or label in seen:
                raise ValueError(f"view {name!r}: landmark needs a unique name: {mark!r}")
            seen.add(label)
            xy = mark.get("xy")
            if not isinstance(xy, (list, tuple)) or len(xy) != 2 or not all(_number(v) for v in xy):
                raise ValueError(f"view {name!r}: landmark {label!r} needs numeric xy")
            if not (0 <= xy[0] <= view["width"] and 0 <= xy[1] <= view["height"]):
                raise ValueError(f"view {name!r}: landmark {label!r} lies outside the image")
            if not _number(mark.get("tolerance_px")) or mark["tolerance_px"] <= 0:
                raise ValueError(f"view {name!r}: landmark {label!r} needs a positive tolerance_px")
        validate_visible_parts(view)
        total += len(seen)
    if total == 0:
        raise ValueError("no view lists a landmark")


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _part_row(part, got):
    """Compare one spec part with its measurement; returns the report row (errors always carry the object and metric)."""
    label = part["object"]
    row = {key: None for key in PART_METRICS}
    row["expected"] = {key: list(part[key]) for key in PART_METRICS if key in part}
    errors = []
    if not isinstance(got, dict):
        errors.append(f"visible part {label} is missing from the measurement" if got is None else f"visible part {label} measured as {got!r}, not an object")
    else:
        for key in PART_METRICS:
            value = got.get(key)
            if key not in got:
                errors.append(f"visible part {label} {key} missing from the measurement")
            elif not _integer(value) or value < 0:
                errors.append(f"visible part {label} {key} measured as {value!r}, not a non-negative integer")
            else:
                row[key] = value
        values = [row[key] for key in PART_METRICS]
        if None not in values:
            area, width, height = values
            if values.count(0) not in (0, 3) or area > width * height:
                errors.append(f"visible part {label} measured inconsistently: area_px {area}, width_px {width}, height_px {height}")
    if not errors:
        occluded = all(row[key] == 0 for key in PART_METRICS)
        row["occluded"] = occluded
        for key, (low, high) in row["expected"].items():
            value = row[key]
            if value < low or value > high:
                side = f"{low - value} below min {low}" if value < low else f"{value - high} above max {high}"
                state = "is fully occluded: " if occluded else ""
                errors.append(f"visible part {label} {state}{key} {value} is {side}")
    row["errors"] = errors
    row["pass"] = not errors
    return row


def _check_parts(view, found):
    """Visible-part rows, errors and warnings of one view; None when the spec has no visible_parts."""
    spec = view.get("visible_parts")
    got = found.get("visible_parts") if isinstance(found, dict) else None
    if spec is None:
        return None, [], ([f"{view['name']}: visible_parts measured but not in the spec"] if got else [])
    errors, warnings = [], []
    if got is not None and not isinstance(got, dict):
        errors.append("visible_parts must be {object: {area_px, width_px, height_px}}")
        got = None
    got = got or {}
    rows = {}
    for part in spec:
        rows[part["object"]] = _part_row(part, got.get(part["object"]))
        errors += rows[part["object"]]["errors"]
    names = {part["object"] for part in spec}
    warnings += [f"visible part {k} is not in the spec" for k in got if k not in names]
    return rows, errors, warnings


def _mask_errors(rep):
    """Tolerance failures of one silhouette report, as messages."""
    out = []
    if not rep.get("pass_bbox_center", True):
        out.append(f"bbox centre drift {rep['bbox_center_drift_px']} px exceeds {rep['center_tolerance']:.1%} of the image")
    if not rep.get("pass_bbox_size", True):
        out.append(f"bbox size error {rep['bbox_size_error_ratio']} exceeds {rep['size_tolerance']:.0%}")
    return out


def _landmark_rows(view, found):
    """Compare spec landmarks with measured ones; returns ({name: row} of those compared, error messages, warnings)."""
    name = view["name"]
    source = {(name, m["name"]): {"xy": m["xy"], "tolerance_px": m["tolerance_px"]} for m in view.get("landmarks", [])}
    product = {(name, k): {"xy": v} for k, v in found.items()}
    rows, errors, warnings = {}, [], []
    for row in _landmarks.compare(source, product):
        label, status = row["name"], row["status"]
        if status == "extra_product":
            warnings.append(f"landmark {label} is not in the spec")
        elif status == "missing_product":
            errors.append(f"landmark {label} missing from the measurement")
        elif status == "invalid_product":
            errors.append(f"landmark {label} measured as {found[label]!r}, not a finite [x, y]")
        else:
            rows[label] = row
            if not row["pass"]:
                errors.append(f"landmark {label} is {row['distance_px']:.2f} px off, tolerance {row['tolerance_px']}")
    return rows, errors, warnings


def _draw(overlay, view, rows):
    for mark in view.get("landmarks", []):
        center = tuple(int(round(v)) for v in mark["xy"])
        cv2.circle(overlay, center, max(1, int(round(mark["tolerance_px"]))), EXPECTED, 1)
        row = rows.get(mark["name"])
        if row:
            cv2.line(overlay, center, tuple(int(round(v)) for v in row["product"]), MEASURED, 1)
            cv2.circle(overlay, tuple(int(round(v)) for v in row["product"]), 3, MEASURED, -1)


def _check_view(view, found, out_dir):
    name = view["name"]
    result = {"errors": [], "warnings": [], "landmarks": {}, "pass": False}
    _, ref = _fit.load_mask(Path(view["reference"]), MASK_MODE)
    if ref.shape != (view["height"], view["width"]):
        raise ValueError(f"view {name!r}: reference is {ref.shape[1]}x{ref.shape[0]}, the lock says {view['width']}x{view['height']}")
    if not ref.any():
        raise ValueError(f"view {name!r}: reference mask is empty")

    mask = found.get("mask") if isinstance(found, dict) else None
    ren = None
    if found is None:
        result["errors"].append("no measurement for this view")
    elif not isinstance(mask, str) or not Path(mask).is_file():
        result["errors"].append(f"mask file missing: {mask!r}")
    else:
        try:
            _, ren = _fit.load_mask(Path(mask), MASK_MODE)
        except RuntimeError as exc:
            result["errors"].append(str(exc))
    overlay = None
    if ren is not None:
        rep, overlay = _fit.measure(ref, ren, name)
        result.update({k: v for k, v in rep.items() if k not in ("errors", "pass")})
        result["errors"] += rep["errors"] + _mask_errors(rep)
        if "min_iou" in view and "iou" in rep and rep["iou"] < view["min_iou"]:
            result["errors"].append(f"IoU {rep['iou']:.4f} is below min_iou {view['min_iou']}")
        result["mask"] = mask

    marks = found.get("landmarks") if isinstance(found, dict) else None
    if marks is not None and not isinstance(marks, dict):
        result["errors"].append("landmarks must be {name: [x, y]}")
    if not isinstance(marks, dict):
        marks = {}
    rows, errors, warnings = _landmark_rows(view, marks)
    result["landmarks"] = rows
    result["errors"] += errors
    result["warnings"] += warnings
    parts, errors, warnings = _check_parts(view, found)
    if parts is not None:
        result["visible_parts"] = parts
    result["errors"] += errors
    result["warnings"] += warnings
    if overlay is not None:
        _draw(overlay, view, rows)
        path = out_dir / f"{name}_fit_overlay.png"
        _fit.write_overlay(overlay, path)
        result["overlay"] = str(path)
    result["pass"] = not result["errors"]
    return result


def check_views(views, measured, out_dir):
    _validate(views)
    if not isinstance(measured, dict):
        raise ValueError("measured must be a dict keyed by view name")
    out_dir = Path(out_dir)
    result = {"schema": "reference_checks.v1", "errors": [], "warnings": [], "views": {}}
    for view in views:
        name = view["name"]
        report = _check_view(view, measured.get(name), out_dir)
        result["views"][name] = report
        result["errors"] += [f"{name}: {m}" for m in report["errors"]]
        result["warnings"] += [f"{name}: {m}" for m in report["warnings"]]
    result["warnings"] += [f"{name}: measured but not in the spec" for name in measured if name not in result["views"]]
    required = [v["name"] for v in views]
    result["summary"] = {
        "required_views": required,
        "failed_views": [n for n in required if not result["views"][n]["pass"]],
        "landmarks": sum(len(v.get("landmarks", [])) for v in views),
        "visible_parts": sum(len(v.get("visible_parts", [])) for v in views),
    }
    result["summary"]["all_pass"] = not result["summary"]["failed_views"] and not result["errors"]
    return result
