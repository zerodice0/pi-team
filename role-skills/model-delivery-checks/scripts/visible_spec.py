"""Input contract of spec.views[i].visible_parts, shared by the lock, the inspection, the reference check and the selector.

    from visible_spec import PART_METRICS, validate_visible_parts
    validate_visible_parts(view)

`view` is the whole view dict (name, width, height, ...). Without `visible_parts` nothing happens. Otherwise it must be a
non-empty list of {object, area_px?, width_px?, height_px?}: `object` a unique non-empty string per view, at least one of the
three ranges, no other key. A range is [min, max], two integers (no bool, no float) with 0 <= min <= max, inclusive, and max
at most the view's width (width_px), height (height_px) or width * height (area_px). Anything else raises ValueError.
Standard library only.
"""
PART_METRICS = ("area_px", "width_px", "height_px")


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def validate_visible_parts(view):
    if not isinstance(view, dict):
        raise ValueError("view must be an object")
    if "visible_parts" not in view:
        return
    name, parts = view.get("name"), view["visible_parts"]
    width, height = view.get("width"), view.get("height")
    if not (_integer(width) and _integer(height) and width > 0 < height):
        raise ValueError(f"view {name}: visible_parts needs the view's positive integer width and height")
    if not isinstance(parts, list) or not parts:
        raise ValueError(f"view {name}: visible_parts must be a non-empty list; leave it out instead")
    limits = {"area_px": width * height, "width_px": width, "height_px": height}
    seen = set()
    for part in parts:
        if not isinstance(part, dict) or set(part) - {"object", *PART_METRICS} or not any(key in part for key in PART_METRICS):
            raise ValueError(f"view {name}: visible_parts entry needs object and at least one of {PART_METRICS}, nothing else: {part!r}")
        label = part.get("object")
        if not isinstance(label, str) or not label or label in seen:
            raise ValueError(f"view {name}: visible_parts needs a unique object name: {label!r}")
        seen.add(label)
        for key in PART_METRICS:
            if key not in part:
                continue
            bounds = part[key]
            if not (isinstance(bounds, (list, tuple)) and len(bounds) == 2 and all(_integer(v) and v >= 0 for v in bounds) and bounds[0] <= bounds[1]):
                raise ValueError(f"view {name}: visible_parts {label} {key} must be [min, max], integers from 0, min <= max")
            if bounds[1] > limits[key]:
                raise ValueError(f"view {name}: visible_parts {label} {key} {list(bounds)} lies outside the {width}x{height} view (at most {limits[key]})")
