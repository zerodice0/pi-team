"""Decide whether a repaired BLEND/GLB pair may replace the pair it was repaired from.

    checks = extract(spec, inspection, reference, errors)   # once per measured attempt, stored in attempt.json
    verdict = decide(checks_before, checks_after, checks_of_the_original=None)

The pure comparison behind delivery_gate.py --repair / --repair-mesh; it reads measurements only and never a file.
A repaired candidate is adopted only when nothing got worse and something got clearly better:

* Nothing got worse: no measured item that passed before fails now, no failure kind that was absent before
  appears (a kind is the error text with its numbers masked; how many messages there are never counts), no
  measured value moved the wrong way by more than the measurement noise, and nothing that was measured before
  has vanished. A candidate that passes overall but made another item worse is rejected as well.
* Something got clearly better: a failing item passes now, a whole failure kind is gone, or a failing value
  improved by more than the noise. Otherwise the candidate is `stalled`, never adopted.

Measurement noise is one rendered pixel, written in the unit of each value, and nothing else is weighted.
The silhouette and landmark tolerances of the lock decide pass or fail; this module adds only the pixel
grid, because a mask edge moves by whole pixels and a smaller change is rounding, not a change of the model:
  * landmark distance, bbox centre drift, bbox size error: 1 px.
  * IoU: the outline of the reference silhouette in pixels (2 * (bbox width + height)) divided by its area,
    the IoU that one pixel along the whole outline is worth.
  * visible part width and height: 1 px; area: the part's bbox outline 2 * (width + height), one pixel along it.
  * counts (QA defects): exact, no noise.
A value that crosses its locked limit is a regression whatever its size. The smallest deterioration that is
rejected is therefore a pass that fails, any increase of a QA defect count, or a measured value that is worse
by more than the noise above (for a landmark: more than 1 px).
"""
import math
import re

PIXEL = 1.0
VISIBLE_KEYS = ("area_px", "width_px", "height_px")
# QA metrics whose increase is a defect; each is a count from qa_check, compared exactly.
DEFECTS = ("nonmanifold_edges", "wire_edges", "boundary_edges", "loose_verts", "degenerate_faces", "zero_length_edges",
           "inconsistent_normals_edges", "duplicate_verts", "inside_out_islands", "uv_zero_area_faces",
           "unweighted_verts", "verts_over_4_influences")
POLICY = {
    "noise": "one rendered pixel, in the unit of each value; counts are exact",
    "pixel_noise_px": PIXEL,
    "rejected": ["a check that passed before fails now",
                 "a failure kind that was absent before (numbers in a message do not make a new kind; message counts are not compared)",
                 "a measured value worse by more than the noise, also while it stays inside its limit "
                 "(landmark distance, bbox centre drift, bbox size error, IoU, failing visible part ranges)",
                 "any increase of a QA defect count, a missing UV map, a measured item that vanished"],
    "adopted_when": "nothing is rejected and a failing item passes, a whole failure kind is gone, or a failing value improves by more than the noise",
    "compared_with": "the candidate the repair started from, and the first measured candidate of the run",
}
NUMBER = re.compile(r"(?<![\w.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?")


def normalize(message):
    """A failure kind: the message with its numbers masked, so a value that moved is not a new failure."""
    return NUMBER.sub("#", message)


def _count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _item(label, value, noise, passed, unit="px"):
    return {"label": label, "value": round(float(value), 6), "noise": round(float(noise), 6), "pass": bool(passed), "unit": unit}


def _qa_items(inspection, items):
    qa = inspection.get("qa") if isinstance(inspection, dict) else None
    objects = qa.get("objects") if isinstance(qa, dict) else None
    for name, metrics in (objects or {}).items():
        if not isinstance(metrics, dict):
            continue
        for key in DEFECTS:
            if _count(metrics.get(key)):
                items[f"qa:{name}:{key}"] = _item(f"mesh {name} {key}", metrics[key], 0, metrics[key] == 0, "count")
        if _count(metrics.get("uv_maps")):
            missing = 1 if metrics["uv_maps"] == 0 else 0
            items[f"qa:{name}:uv_maps"] = _item(f"mesh {name} missing UV map", missing, 0, not missing, "count")


def _silhouette_items(name, view_spec, found, items):
    center, size, iou = found.get("bbox_center_drift_px"), found.get("bbox_size_error_ratio"), found.get("iou")
    box = found.get("reference_bbox")
    if isinstance(center, list) and len(center) == 2 and all(_number(v) for v in center):
        items[f"silhouette:{name}:center"] = _item(f"view {name} bbox centre drift", max(abs(v) for v in center), PIXEL,
                                                   found.get("pass_bbox_center", True) is not False)
    have_box = isinstance(box, list) and len(box) == 4 and all(_number(v) for v in box)
    if have_box and isinstance(size, list) and len(size) == 2 and all(_number(v) for v in size):
        items[f"silhouette:{name}:size"] = _item(f"view {name} bbox size error", max(abs(size[0]) * box[2], abs(size[1]) * box[3]), PIXEL,
                                                 found.get("pass_bbox_size", True) is not False)
    area = None
    if have_box and _number(found.get("reference_foreground_ratio")) and isinstance(found.get("image_size"), list) and len(found["image_size"]) == 2:
        area = found["reference_foreground_ratio"] * found["image_size"][0] * found["image_size"][1]
    if _number(iou) and area and area > 0 and have_box:
        floor = view_spec.get("min_iou")
        items[f"silhouette:{name}:iou"] = _item(f"view {name} IoU shortfall", 1 - iou, 2 * (box[2] + box[3]) / area,
                                                floor is None or iou >= floor, "fraction")


def _visible_items(name, view_spec, found, items):
    parts = found.get("visible_parts") if isinstance(found, dict) else None
    for wanted in view_spec.get("visible_parts") or []:
        got = (parts or {}).get(wanted["object"])
        if not isinstance(got, dict):
            continue
        outline = 2 * (got["width_px"] + got["height_px"]) if _count(got.get("width_px")) and _count(got.get("height_px")) else 0
        for key in VISIBLE_KEYS:
            if key in wanted and _count(got.get(key)):
                low, high = wanted[key]
                outside = low - got[key] if got[key] < low else got[key] - high if got[key] > high else 0
                items[f"visible:{name}:{wanted['object']}:{key}"] = _item(
                    f"view {name} visible {wanted['object']} {key} (allowed {low}..{high})", outside, outline if key == "area_px" else PIXEL, outside == 0)


def extract(spec, inspection, reference, errors):
    """The comparable form of one measured attempt: {"kinds": [failure kinds], "items": {key: {...}}}.
    An item is one measured quantity with a pass flag and a value that is smaller when it is better."""
    items = {}
    _qa_items(inspection, items)
    views = reference.get("views") if isinstance(reference, dict) else None
    specs = {v["name"]: v for v in spec.get("views") or []}
    for name, found in (views or {}).items():
        if not isinstance(found, dict) or name not in specs:
            continue
        items[f"view:{name}"] = _item(f"view {name}", 0 if found.get("pass") else 1, 0, found.get("pass") is True, "count")
        for mark, row in (found.get("landmarks") or {}).items():
            if isinstance(row, dict) and _number(row.get("distance_px")):
                items[f"landmark:{name}:{mark}"] = _item(f"landmark {name}/{mark}", row["distance_px"], PIXEL, row.get("pass") is True)
        _silhouette_items(name, specs[name], found, items)
        _visible_items(name, specs[name], found, items)
    return {"kinds": sorted({normalize(e) for e in errors}), "items": items}


def _entry(key, label, before, after, reason):
    return {"item": key, "label": label, "before": before, "after": after, "reason": reason}


def compare(old, new):
    """(regressions, improvements) of `new` against `old`, both as returned by extract()."""
    regressions, improvements = [], []
    for key, before in old["items"].items():
        after = new["items"].get(key)
        label = before["label"]
        if after is None:
            regressions.append(_entry(key, label, before["value"], None, "was measured before and is not measured now"))
            continue
        delta = after["value"] - before["value"]
        noise = max(before["noise"], after["noise"])
        unit = before["unit"]
        if before["pass"] and not after["pass"]:
            regressions.append(_entry(key, label, before["value"], after["value"], f"passed before, fails now ({before['value']} -> {after['value']} {unit})"))
        elif not before["pass"] and after["pass"]:
            improvements.append(_entry(key, label, before["value"], after["value"], "failed before, passes now"))
        elif delta > noise:
            where = "while it still passes" if after["pass"] else "while it still fails"
            regressions.append(_entry(key, label, before["value"], after["value"],
                                      f"worse by {delta:.4g} {unit} ({before['value']} -> {after['value']}), more than the {noise:.4g} {unit} of measurement noise, {where}"))
        elif delta < -noise and not after["pass"]:
            improvements.append(_entry(key, label, before["value"], after["value"], f"closer by {-delta:.4g} {unit}"))
    for kind in new["kinds"]:
        if kind not in old["kinds"]:
            regressions.append(_entry("error", kind, None, kind, "a failure that did not exist before"))
    for kind in old["kinds"]:
        if kind not in new["kinds"]:
            improvements.append(_entry("error", kind, kind, None, "this failure is gone"))
    return regressions, improvements


def decide(base, new, origin=None):
    """Judge `new` (the repaired candidate) against `base` (what the repair started from) and, when given, `origin`
    (the first measured candidate of the run, so many small steps cannot add up to a regression).
    Returns {"decision": "adopt" | "regressed" | "stalled", "regressions": [...], "improvements": [...]}."""
    regressions, improvements = compare(base, new)
    for entry in regressions:
        entry["against"] = "base"
    if origin is not None:
        seen = {(e["item"], e["label"]) for e in regressions}
        regressions += [{**e, "against": "origin"} for e in compare(origin, new)[0] if (e["item"], e["label"]) not in seen]
    decision = "regressed" if regressions else "adopt" if improvements else "stalled"
    return {"decision": decision, "regressions": regressions, "improvements": improvements}
