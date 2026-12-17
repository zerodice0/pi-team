"""Pose checks for a moving 3D asset, measured on the evaluated scene in Blender.

    from pose_checks import check_poses
    report = check_poses(config, objects)   # objects: every bpy.types.Object of the asset collection

The checker steps the scene to a reference frame and to each required extreme pose, reads the
evaluated meshes in world space (modifiers, shape keys and armature deformation included) and
compares every pose with the reference. The scene frame and animated transforms are restored.
Returns a JSON-serialisable dict with `errors`, `warnings` and the measurements behind them
(`reference`, `frames[<frame>]`, `rig`). Invalid input or a run that cannot finish raises.

Config (`poses` of the delivery spec). Only `extremes` is required; an explicit empty value is invalid.
    reference              frame of the rest shape (default: scene start frame)
    extremes               required poses: [{"name", "frame", "must_move": [part, ...]}, ...],
                           {"name": frame, ...} or [frame, ...]. A part is an object name, or
                           "<armature>/<bone>" for one pose bone.
    frames, sample_step    extra frames to check (list; every nth frame between the outermost
                           reference/extreme frames). Same checks, no must_move.
    min_motion             metres every extreme must move at least (default 1% of reference diagonal)
    stretch                local deformation limits against the reference, in world space:
                           {"max": 2.0, "min": 0.3, "min_area": 0.1}: edge length ratio above max or
                           below min, polygon area ratio below min_area. Per object: "limits": {name: {...}}
                           (squash and stretch an object on purpose by widening its own limits).
    allow_topology_change  object names whose vertex/face structure or visibility may change over time
    no_penetration         surface pairs that must not cross or hide inside one another:
                           [["Head", "Hand"], {"a": "Hand", "b": ["Torso", "Head"], "tolerance": 0.002,
                           "allow_containment": false, "frames": [10]}, ...]. `tolerance` (metres,
                           default 1e-4) is the penetration depth allowed in addition to what the
                           reference frame already has: an intended overlap or contact in the
                           reference is kept, only a deeper one or a new containment fails.
                           Containment requires closed meshes. Depth is estimated from samples on
                           intersecting edges, not the minimum translation needed for separation.
    joints                 parts that must stay attached: [["UpperArm", "LowerArm"], {"a", "b",
                           "max_gap": 0.01}]. The surface gap may grow `max_gap` (default 1% of the
                           diagonal) beyond the reference gap.
    rig                    {"armature": name, "required": true, "meshes": [...], "profile": "game",
                           "limit": 4}: runs blender-character-rigging rig_check on the armature.
                           Required: a missing armature or skinned mesh is an error and rig_check
                           errors fail; otherwise they only warn.
    max_frames             refuse to evaluate more frames than this (default 400)

Example:
    check_poses({
        "reference": 1,
        "extremes": [{"name": "arms_up", "frame": 10, "must_move": ["UpperArm.L"]}, {"name": "crouch", "frame": 40}],
        "no_penetration": [["Hand.L", "Head"]],
        "joints": [["UpperArm.L", "LowerArm.L"]],
        "rig": {"armature": "Rig"},
    }, list(bpy.data.collections["Asset"].all_objects))
"""
import hashlib
import importlib.util
from pathlib import Path

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

GEOMETRY = {"MESH", "CURVE", "SURFACE", "FONT", "META"}
KEYS = {"reference", "extremes", "frames", "sample_step", "min_motion", "stretch", "limits",
        "allow_topology_change", "no_penetration", "joints", "rig", "max_frames"}
STRETCH = {"max": 2.0, "min": 0.3, "min_area": 0.1}
RAY_DIRECTIONS = np.array([(0.577, 0.331, 0.746), (-0.41, 0.83, 0.37), (0.2, -0.5, 0.84)])
RAY_DIRECTIONS /= np.linalg.norm(RAY_DIRECTIONS, axis=1)[:, None]
EMPTY_PROBES = np.array([(0, 0, 0), (0.5, 0, 0), (0, 0.5, 0), (0, 0, 0.5)], float)
RIG_CHECK = Path(__file__).resolve().parents[2] / "blender-skills/skills/blender-character-rigging/scripts/rig_check.py"
ANIMATED = ("location", "rotation_euler", "rotation_quaternion", "rotation_axis_angle", "scale")


def _r(value):
    return round(float(value), 6)


# --- config -------------------------------------------------------------------------------------

def _number(value, name, strict=True):
    """A finite number; > 0 when strict, otherwise >= 0."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not np.isfinite(value) or value < 0 or (strict and value == 0):
        raise ValueError(f"poses.{name} must be a {'positive' if strict else 'non-negative'} number, got {value!r}")
    return float(value)


def _frame(value, name):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"poses.{name} must be an integer frame, got {value!r}")
    return value


def _entries(value, name):
    if not isinstance(value, (list, tuple)) or not value:
        raise ValueError(f"poses.{name} must be a non-empty list, got {value!r}")
    return value


def _names(value, name):
    names = [value] if isinstance(value, str) else value
    if not isinstance(names, (list, tuple)) or not names or not all(isinstance(n, str) and n for n in names):
        raise ValueError(f"poses.{name} must be a name or a non-empty list of names, got {value!r}")
    return list(names)


def _pairs(value, name, options):
    """Expand ["A", "B"] / {"a": [...], "b": [...], <options>} entries into unordered part pairs."""
    check = {"tolerance": lambda v: _number(v, f"{name}.tolerance", False), "max_gap": lambda v: _number(v, f"{name}.max_gap", False),
             "frames": lambda v: [_frame(f, f"{name}.frames") for f in _entries(v, f"{name}.frames")],
             "allow_containment": lambda v: v if isinstance(v, bool) else _bad(f"{name}.allow_containment must be true or false")}
    out = []
    for item in _entries(value, name):
        spec = {"a": item[0], "b": item[1]} if isinstance(item, (list, tuple)) and len(item) == 2 else item
        if not isinstance(spec, dict) or not {"a", "b"} <= set(spec) or set(spec) - {"a", "b", *options}:
            raise ValueError(f"poses.{name} entries are [a, b] or an object with a, b and {sorted(options)}, got {item!r}")
        rest = {k: check[k](spec[k]) for k in options if k in spec}
        out += [{"a": a, "b": b, **rest} for a in _names(spec["a"], f"{name}.a") for b in _names(spec["b"], f"{name}.b") if a != b]
    if not out:
        raise ValueError(f"poses.{name} lists no pair of different parts")
    return out


def _bad(message):
    raise ValueError(f"poses.{message}")


def _limits(value, name):
    if not isinstance(value, dict) or not value or set(value) - set(STRETCH):
        raise ValueError(f"poses.{name} must be an object with some of {sorted(STRETCH)}, got {value!r}")
    out = {key: _number(v, f"{name}.{key}", key != "min_area") for key, v in value.items()}
    if out.get("max", 2) <= 1 or not 0 < out.get("min", .5) < 1 or not 0 <= out.get("min_area", 0) < 1:
        raise ValueError(f"poses.{name}: need max > 1, 0 < min < 1, 0 <= min_area < 1, got {value!r}")
    return out


def _extremes(value):
    if isinstance(value, dict):
        value = [{"name": k, "frame": v} for k, v in value.items()]
    out, seen = [], set()
    for item in _entries(value, "extremes"):
        spec = {"frame": item} if isinstance(item, int) and not isinstance(item, bool) else item
        if not isinstance(spec, dict) or set(spec) - {"name", "frame", "must_move"} or "frame" not in spec:
            raise ValueError(f"poses.extremes entries need frame (and optional name, must_move), got {item!r}")
        frame = _frame(spec["frame"], "extremes.frame")
        name = spec.get("name", f"frame{frame}")
        if not isinstance(name, str) or not name or name in seen:
            raise ValueError(f"poses.extremes names must be unique non-empty strings, got {name!r}")
        seen.add(name)
        out.append({"name": name, "frame": frame, "must_move": _names(spec["must_move"], "extremes.must_move") if "must_move" in spec else []})
    return out


def _parse(config, objects, scene):
    if not isinstance(config, dict) or "extremes" not in config or set(config) - KEYS:
        raise ValueError(f"poses config must be an object with extremes and only {sorted(KEYS)}, got {config!r}")
    if not objects or not all(isinstance(o, bpy.types.Object) for o in objects):
        raise ValueError("objects must be a non-empty list of bpy.types.Object")
    cfg = {"reference": _frame(config.get("reference", scene.frame_start), "reference"), "extremes": _extremes(config["extremes"]),
           "allow": set(_names(config["allow_topology_change"], "allow_topology_change")) if "allow_topology_change" in config else set(),
           "stretch": {**STRETCH, **(_limits(config["stretch"], "stretch") if "stretch" in config else {})},
           "limits": {}, "pairs": [], "joints": [], "rig": None}
    if "limits" in config:
        if not isinstance(config["limits"], dict) or not config["limits"]:
            raise ValueError("poses.limits must be a non-empty object of name: limits")
        cfg["limits"] = {name: _limits(spec, f"limits.{name}") for name, spec in config["limits"].items()}
    if "no_penetration" in config:
        cfg["pairs"] = _pairs(config["no_penetration"], "no_penetration", {"tolerance", "allow_containment", "frames"})
    if "joints" in config:
        cfg["joints"] = _pairs(config["joints"], "joints", {"max_gap"})
    if "min_motion" in config:
        cfg["min_motion"] = _number(config["min_motion"], "min_motion")
    if "rig" in config:
        rig = config["rig"]
        if not isinstance(rig, dict) or not isinstance(rig.get("armature"), str) or set(rig) - {"armature", "required", "meshes", "profile", "limit"}:
            raise ValueError(f"poses.rig needs armature (and optional required, meshes, profile, limit), got {rig!r}")
        cfg["rig"] = {"required": True, "profile": "game", "limit": 4, **rig}
        if "meshes" in rig:
            cfg["rig"]["meshes"] = _names(rig["meshes"], "rig.meshes")
    frames = {cfg["reference"], *(e["frame"] for e in cfg["extremes"])}
    if "frames" in config:
        frames |= {_frame(f, "frames") for f in _entries(config["frames"], "frames")}
    if "sample_step" in config:
        step = _frame(config["sample_step"], "sample_step")
        if step < 1:
            raise ValueError("poses.sample_step must be at least 1")
        frames |= set(range(min(frames), max(frames) + 1, step))
    if len(frames) > _frame(config.get("max_frames", 400), "max_frames"):
        raise ValueError(f"{len(frames)} frames to evaluate exceed poses.max_frames; lower sample_step or raise max_frames")
    cfg["frames"] = [cfg["reference"]] + sorted(frames - {cfg["reference"]})  # the reference is measured first
    return cfg


# --- evaluated geometry -------------------------------------------------------------------------

def _read(items, attr, dtype, shape=()):
    out = np.empty(len(items) * int(np.prod(shape)), dtype)
    items.foreach_get(attr, out)
    return out.reshape((-1, *shape))


def _mesh(ev):
    """World-space arrays of the evaluated object `ev`, read the same way at every frame."""
    mesh = ev.to_mesh()
    try:
        matrix = np.array(ev.matrix_world)
        co = _read(mesh.vertices, "co", np.float64, (3,)) @ matrix[:3, :3].T + matrix[:3, 3]
        edges = _read(mesh.edges, "vertices", np.int32, (2,))
        mesh.calc_loop_triangles()
        tris = _read(mesh.loop_triangles, "vertices", np.int32, (3,))
        owner = _read(mesh.loop_triangles, "polygon_index", np.int32)
        sizes = _read(mesh.polygons, "loop_total", np.int32)
        corners = _read(mesh.loops, "vertex_index", np.int32)
        used = np.bincount(_read(mesh.loops, "edge_index", np.int32), minlength=len(edges))
    finally:
        ev.to_mesh_clear()
    normal = np.cross(co[tris[:, 1]] - co[tris[:, 0]], co[tris[:, 2]] - co[tris[:, 0]]) if len(tris) else np.zeros((0, 3))
    digest = hashlib.blake2b(digest_size=8)
    for part in (np.array([len(co), len(edges)]), edges, sizes, corners):
        digest.update(part.tobytes())
    return {"co": co, "edges": edges, "tris": tris, "closed": bool(len(edges) and (used == 2).all()),
            "sign": -1.0 if np.linalg.det(matrix[:3, :3]) < 0 else 1.0,  # a mirrored object turns the winding inside out
            "area": np.bincount(owner, np.linalg.norm(normal, axis=1) / 2, minlength=len(sizes)), "signature": digest.hexdigest()}


def _snapshot(objects, layer):
    """Evaluated state of every object at the current frame: {part: {hidden, pts, mesh}}; bones are parts "<armature>/<bone>"."""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    parts = {}
    for obj in objects:
        hidden = obj.hide_viewport or obj.hide_render or (obj.name in layer.objects and obj.hide_get(view_layer=layer))
        parts[obj.name] = part = {"hidden": hidden, "pts": None, "mesh": None}
        if hidden:
            continue
        ev = obj.evaluated_get(depsgraph)
        matrix = np.array(ev.matrix_world)
        if obj.type in GEOMETRY:
            part["mesh"] = _mesh(ev)
            part["pts"] = part["mesh"]["co"]
        elif obj.type == "EMPTY":
            part["pts"] = EMPTY_PROBES @ matrix[:3, :3].T + matrix[:3, 3]
        elif obj.type == "ARMATURE":
            for pb in ev.pose.bones:
                ends = np.array([pb.head, pb.tail]) @ matrix[:3, :3].T + matrix[:3, 3]
                parts[f"{obj.name}/{pb.name}"] = {"hidden": False, "pts": ends, "mesh": None}
            bones = [p["pts"] for n, p in parts.items() if n.startswith(f"{obj.name}/")]
            part["pts"] = np.concatenate(bones) if bones else None
    return parts


def _state(objects):
    """Values a frame change may overwrite: object and pose-bone transforms, shape key values, visibility."""
    saved = []
    for obj in objects:
        keys = obj.data.shape_keys if obj.type in GEOMETRY and obj.type != "META" else None
        targets = [(obj, (*ANIMATED, "hide_viewport", "hide_render"))]
        targets += [(pb, ANIMATED) for pb in obj.pose.bones] if obj.pose else []
        targets += [(key, ("value",)) for key in keys.key_blocks] if keys else []
        for target, attrs in targets:
            for attr in attrs:
                value = getattr(target, attr)
                saved.append((target, attr, tuple(value) if hasattr(value, "__len__") else value))
    return saved


# --- per-frame measurements ---------------------------------------------------------------------

def _displacement(a, b):
    return float(np.linalg.norm(a - b, axis=1).max())


def _ratios(ref, cur, diag):
    """Edge length and polygon area ratios of `cur` against `ref` (same topology); degenerate reference parts skipped."""
    eps = 1e-5 * diag
    e = ref["edges"]
    before = np.linalg.norm(ref["co"][e[:, 0]] - ref["co"][e[:, 1]], axis=1)
    after = np.linalg.norm(cur["co"][e[:, 0]] - cur["co"][e[:, 1]], axis=1)
    keep, solid = before > eps, ref["area"] > eps * eps
    return after[keep] / before[keep], cur["area"][solid] / ref["area"][solid]


def _tree(mesh):
    return BVHTree.FromPolygons(mesh["co"].tolist(), mesh["tris"].tolist(), all_triangles=True)


def _pierce(p, q, pairs, tree_q, chunk=50000):
    """Edges of mesh p crossing triangles of mesh q; `pairs` holds candidate (p, q) triangle indices.
    Returns the crossing count and the depth reached by the portions of those edges inside q, taken as
    the distance to q's surface of each portion's ends and middle (longest 64 portions)."""
    count, events = 0, []
    for start in range(0, len(pairs), chunk):
        ip, iq = pairs[start:start + chunk].T
        tp, tq = p["co"][p["tris"][ip]], q["co"][q["tris"][iq]]
        n = np.cross(tq[:, 1] - tq[:, 0], tq[:, 2] - tq[:, 0])
        unit = np.maximum(np.linalg.norm(n, axis=1), 1e-300)
        for k in range(3):
            a, b = tp[:, k], tp[:, (k + 1) % 3]
            da, db = (((x - tq[:, 0]) * n).sum(1) / unit * q["sign"] for x in (a, b))  # signed distance, outside positive
            hit = (da * db < 0) & (np.minimum(abs(da), abs(db)) > 1e-12)
            t = np.where(hit, da / np.where(hit, da - db, 1), 0)
            x = a + t[:, None] * (b - a)
            for i in range(3):
                hit &= (np.cross(tq[:, (i + 1) % 3] - tq[:, i], x - tq[:, i]) * n).sum(1) > 1e-7 * unit ** 2  # strictly inside: touching edges do not count
            count += int(hit.sum())
            events.append((ip[hit] * 3 + k, t[hit], da[hit] > 0, a[hit], b[hit], x[hit]))
    if not count:
        return 0, 0.0
    edge, t, enter, a, b, x = (np.concatenate(column) for column in zip(*events))
    chords, open_at, last = [], None, None
    for i in np.lexsort((t, edge)):  # along each edge the crossings alternate between entering and leaving q
        if last is None or edge[i] != edge[last]:
            if open_at is not None:
                chords.append((open_at, b[last]))
            open_at = None if enter[i] else a[i]
        if enter[i]:
            open_at = x[i]
        elif open_at is not None:
            chords.append((open_at, x[i]))
            open_at = None
        last = i
    if open_at is not None:
        chords.append((open_at, b[last]))
    chords.sort(key=lambda c: -np.linalg.norm(c[1] - c[0]))
    return count, max((tree_q.find_nearest(pt.tolist())[3] for s, e in chords[:64] for pt in (s, (s + e) / 2, e)), default=0.0)


def _inside(tree, probe, diag):
    """Share of up to 32 evenly spread vertices of `probe` inside the closed mesh behind `tree` (ray parity, 3-ray vote).
    Vertices on the surface (flush contact) are skipped."""
    votes = total = 0
    for point in probe["co"][np.linspace(0, len(probe["co"]) - 1, min(32, len(probe["co"]))).astype(int)]:
        if tree.find_nearest(point.tolist())[3] < 1e-5 * diag:
            continue
        total += 1
        odd = 0
        for direction in RAY_DIRECTIONS:
            origin, hits = point.tolist(), 0
            while hits < 256 and (hit := tree.ray_cast(origin, direction.tolist())[0]) is not None:
                hits += 1
                origin = (np.array(hit) + direction * 1e-6 * diag).tolist()
            odd += hits % 2
        votes += odd >= 2
    return votes / total if total else 0.0


def _penetration(a, b, diag):
    ta, tb = _tree(a), _tree(b)
    overlap = np.array(ta.overlap(tb), dtype=np.int64).reshape(-1, 2)
    (n1, d1), (n2, d2) = _pierce(a, b, overlap, tb), _pierce(b, a, overlap[:, ::-1], ta)
    out = {"crossings": n1 + n2, "depth": max(d1, d2), "contained": None}
    if not out["crossings"]:  # no crossing: a part is either wholly outside or wholly inside the other
        for inner, outer, tree, label in ((a, b, tb, "a in b"), (b, a, ta, "b in a")):
            if outer["closed"] and _inside(tree, inner, diag) > 0:
                out["contained"] = label
    return out


def _gap(a, b):
    """Smallest surface distance between two meshes, from up to 2000 evenly spread vertices of each."""
    best = np.inf
    for src, dst in ((a, b), (b, a)):
        tree = _tree(dst)
        for point in src["co"][np.linspace(0, len(src["co"]) - 1, min(2000, len(src["co"]))).astype(int)]:
            best = min(best, tree.find_nearest(point.tolist())[3])
    return float(best)


# --- reporting ----------------------------------------------------------------------------------

class _Issues:
    """One message per (level, key): the frames it occurred at, described by its worst occurrence."""

    def __init__(self):
        self.items = {}

    def add(self, level, key, frame, severity, text):
        slot = self.items.setdefault((level, key), {"frames": [], "worst": -np.inf, "text": text})
        slot["frames"].append(frame)
        if severity > slot["worst"]:
            slot["worst"], slot["text"] = severity, text

    def lines(self, level):
        out = []
        for (lv, _), slot in self.items.items():
            if lv == level:
                frames = [f for f in slot["frames"] if f is not None]
                shown = ", ".join(map(str, frames[:8])) + (f" +{len(frames) - 8}" if len(frames) > 8 else "")
                out.append(f"{slot['text']} (frames {shown})" if frames else slot["text"])
        return out


def _rig(cfg, objects, issues):
    """Runs the vendored rig_check on the armature; its errors fail only when the rig is required."""
    rig = cfg["rig"]
    armature = next((o for o in objects if o.name == rig["armature"] and o.type == "ARMATURE"), None)
    level = "error" if rig["required"] else "warning"
    if armature is None:
        if rig["required"]:
            issues.add("error", ("rig", "missing"), None, 0, f"rig required but armature {rig['armature']!r} is not in the asset")
        return {"checked": False}
    skinned = rig.get("meshes") or [o.name for o in objects if o.type == "MESH" and any(m.type == "ARMATURE" and m.object == armature for m in o.modifiers)]
    if not skinned:
        issues.add(level, ("rig", "skin"), None, 0, f"no mesh of the asset is skinned to armature {armature.name!r}")
        return {"checked": False}
    if not RIG_CHECK.is_file():
        raise FileNotFoundError(f"rig_check.py not found at {RIG_CHECK}")
    spec = importlib.util.spec_from_file_location("rig_check", RIG_CHECK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    result = module.run(armature=armature.name, meshes=skinned, profile=rig["profile"], limit=rig["limit"], fix=False)
    for text in result["errors"]:
        issues.add(level, ("rig", text), None, 0, f"rig_check: {text}")
    for text in result["warnings"]:
        issues.add("warning", ("rig", text), None, 0, f"rig_check: {text}")
    return {"checked": True, "pass": result["pass"], "bones": result["bones"], "deform_bones": result["deform_bones"], "skin": result["skin"]}


def _reference(reference, cfg, issues):
    """Diagonal of the reference geometry; reports parts the config names but the asset lacks."""
    pts = [p["pts"] for p in reference.values() if p["mesh"] is not None]
    pts = np.concatenate(pts) if pts else np.zeros((0, 3))
    diag = float(np.linalg.norm(pts.max(0) - pts.min(0))) if len(pts) else 0.0
    if not diag > 0:
        raise ValueError("the reference frame has no evaluated geometry with an extent to compare against")
    named = {n for e in cfg["extremes"] for n in e["must_move"]} | {n for p in cfg["pairs"] + cfg["joints"] for n in (p["a"], p["b"])} | cfg["allow"] | set(cfg["limits"])
    for name in sorted(named - set(reference)):
        issues.add("error", ("missing", name), None, 0, f"part {name!r} named in the pose config is missing from the asset")
    for name, part in reference.items():
        if part["hidden"]:
            issues.add("warning", ("hidden", name), None, 0, f"{name} is hidden at the reference frame and is not measured")
    return diag


def check_poses(config, objects):
    """Check the poses of the asset `objects`; see the module docstring for the config."""
    scene, layer = bpy.context.scene, bpy.context.view_layer
    cfg = _parse(config, objects, scene)
    issues, report, extremes, base = _Issues(), {"frames": {}}, {e["frame"]: e for e in cfg["extremes"]}, {}
    still, reference = {}, None
    frame, subframe, saved = scene.frame_current, scene.frame_subframe, _state(objects)
    try:
        for f in cfg["frames"]:
            scene.frame_set(f)
            current = _snapshot(objects, layer)
            if reference is None:
                reference = current
                diag = _reference(reference, cfg, issues)
                min_motion = cfg.get("min_motion", 0.01 * diag)
                report.update(reference={"frame": f, "diagonal": _r(diag), "parts": len(reference)}, min_motion=_r(min_motion))
            entry = report["frames"][str(f)] = {"kind": "reference" if reference is current else "extreme" if f in extremes else "sample"}
            if f in extremes:
                entry["name"] = extremes[f]["name"]
            _compare(f, entry, reference, current, diag, min_motion, cfg, issues, extremes.get(f), still)
            _contacts(f, entry, current, diag, cfg, issues, base, reference is current)
        _distinct(still, min_motion, issues)
    finally:
        scene.frame_set(frame, subframe=subframe)
        for target, attr, value in saved:
            setattr(target, attr, value)
    if cfg["rig"]:
        report["rig"] = _rig(cfg, objects, issues)
    return {"errors": issues.lines("error"), "warnings": issues.lines("warning"), **report}


def _compare(f, entry, reference, current, diag, min_motion, cfg, issues, extreme, still):
    """Motion, visibility, topology and local deformation of every part against the reference frame."""
    motion, deform, is_reference = {}, {}, reference is current
    for name, part in current.items():
        ref = reference[name]
        if part["hidden"] != ref["hidden"] and name not in cfg["allow"]:
            issues.add("error", ("visible", name), f, 1, f"{name} {'disappears' if part['hidden'] else 'appears'}: its visibility differs from the reference")
        if part["hidden"] or ref["hidden"]:
            continue
        mesh, rmesh = part["mesh"], ref["mesh"]
        if mesh is not None and (not len(mesh["co"]) or not np.isfinite(mesh["co"]).all()):
            issues.add("error", ("geometry", name), f, 1, f"{name} has no finite evaluated geometry")
            continue
        if mesh is not None and mesh["signature"] != rmesh["signature"]:
            if name not in cfg["allow"]:
                issues.add("error", ("topology", name), f, 1, f"{name} changes topology ({len(rmesh['co'])} -> {len(mesh['co'])} vertices, or different faces)")
            continue
        if part["pts"] is None or part["pts"].shape != ref["pts"].shape:
            continue
        motion[name] = _displacement(part["pts"], ref["pts"])
        if mesh is None or is_reference:
            continue
        limit = {**cfg["stretch"], **cfg["limits"].get(name, {})}
        edges, areas = _ratios(rmesh, mesh, diag)
        hi, lo = (edges.max(), edges.min()) if len(edges) else (1.0, 1.0)
        flat = areas.min() if len(areas) else 1.0
        deform[name] = {"max_edge_ratio": _r(hi), "min_edge_ratio": _r(lo), "min_area_ratio": _r(flat),
                        "edges_over": int((edges > limit["max"]).sum()), "edges_under": int((edges < limit["min"]).sum()),
                        "faces_under": int((areas < limit["min_area"]).sum())}
        if hi > limit["max"]:
            issues.add("error", ("stretch", name), f, hi, f"{name} over-stretches: edges grow to x{hi:.2f} (limit x{limit['max']:g}, {deform[name]['edges_over']} edges)")
        if lo < limit["min"]:
            issues.add("error", ("squash", name), f, -lo, f"{name} collapses: edges shrink to x{lo:.2f} (limit x{limit['min']:g}, {deform[name]['edges_under']} edges)")
        if flat < limit["min_area"]:
            issues.add("error", ("flat", name), f, -flat, f"{name} flattens: faces shrink to x{flat:.2f} of their area (limit x{limit['min_area']:g}, {deform[name]['faces_under']} faces)")
    entry["motion"] = {k: _r(v) for k, v in motion.items()}
    entry["max_motion"] = _r(max(motion.values(), default=0.0))
    if deform:
        entry["deformation"] = deform
    if extreme:
        still[extreme["name"]] = (f, {k: current[k]["pts"] for k in motion})
        if entry["max_motion"] < min_motion:
            issues.add("error", ("still", extreme["name"]), f, 0, f"extreme pose {extreme['name']!r} does not move: largest displacement {entry['max_motion']:.4f} m, needs {min_motion:.4f} m")
        for name in extreme["must_move"]:
            if name in reference and motion.get(name, 0.0) < min_motion:
                issues.add("error", ("still", extreme["name"], name), f, 0, f"{name} does not move in extreme pose {extreme['name']!r} ({motion.get(name, 0.0):.4f} m, needs {min_motion:.4f} m)")


def _usable(current, spec):
    a, b = current.get(spec["a"]), current.get(spec["b"])
    ok = all(p is not None and p["mesh"] is not None and not p["hidden"] and len(p["mesh"]["co"]) for p in (a, b))
    return (a["mesh"], b["mesh"]) if ok else None


def _contacts(f, entry, current, diag, cfg, issues, base, first):
    """Penetration and joint measurements. The reference frame (`first`) defines the intended contact."""
    for spec in cfg["pairs"]:
        label, pair = f"{spec['a']} | {spec['b']}", _usable(current, spec)
        if pair is None or (not first and spec.get("frames") and f not in spec["frames"]):
            continue
        result, tolerance = _penetration(*pair, diag), spec.get("tolerance", 1e-4)
        entry.setdefault("penetration", {})[label] = {"crossings": result["crossings"], "depth": _r(result["depth"]), "contained": result["contained"]}
        if first:
            base[("pair", label)] = result
            if result["depth"] > tolerance:
                issues.add("warning", ("pen-ref", label), None, 0, f"{label} already penetrate at the reference (depth {result['depth']:.4f} m); only a deeper overlap fails")
            continue
        ref = base.get(("pair", label), {"depth": 0.0, "contained": None})
        if result["crossings"] and result["depth"] > ref["depth"] + tolerance:
            issues.add("error", ("pen", label), f, result["depth"], f"{label} penetrate: surfaces cross {result['depth']:.4f} m deep (allowed {ref['depth'] + tolerance:.4f} m, {result['crossings']} crossings)")
        if result["contained"] and not spec.get("allow_containment") and result["contained"] != ref["contained"]:
            issues.add("error", ("inside", label), f, 1, f"{label}: one part is hidden completely inside the other ({result['contained']})")
    for spec in cfg["joints"]:
        label, pair = f"{spec['a']} | {spec['b']}", _usable(current, spec)
        if pair is None:
            continue
        gap = _gap(*pair)
        entry.setdefault("joints", {})[label] = _r(gap)
        if first:
            base[("joint", label)] = gap
            continue
        allowed = base.get(("joint", label), gap) + spec.get("max_gap", 0.01 * diag)
        if gap > allowed:
            issues.add("error", ("joint", label), f, gap, f"joint {label} comes apart: gap {gap:.4f} m, allowed {allowed:.4f} m")


def _distinct(extremes, min_motion, issues):
    """Two extreme poses that look the same mean one of them was never posed."""
    names = list(extremes)
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            (fa, pa), (fb, pb) = extremes[a], extremes[b]
            if max((_displacement(pa[k], pb[k]) for k in pa.keys() & pb.keys()), default=0.0) < min_motion:
                issues.add("error", ("same", a, b), None, 0, f"extreme poses {a!r} (frame {fa}) and {b!r} (frame {fb}) are the same pose")
