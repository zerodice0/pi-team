"""Independent re-measurement of a delivered asset, run inside Blender.

    blender -b scene.blend -t 2 --disable-autoexec --python-exit-code 1 -P inspect_delivery.py -- \
        --spec spec.json --glb asset.glb --out new_dir

Reads the scene and the GLB itself and trusts no image or number from the modeler. Writes
<out>/inspection.json = {errors, warnings, measured, ...details}. The checks:
  * qa_check.py (geometry QA) and audit_asset.py (budget, images, GLB re-import) on the asset collection;
    an unintended open boundary, a non-manifold or degenerate mesh and a skipped check are errors;
    only the objects named in spec["open_parts"] may have open edges;
  * only the closed, wholly inverted shells named in spec["outline_parts"] (game outline shells) turn qa's
    inward-normals error into a warning that gives the reason; every other error of them stays;
  * spec["required_objects"] exist in the collection;
  * the GLB, imported once (audit_asset.reimport_glb) with object names kept, equals the scene objects
    (triangles, bounds, surface area). When the importer rejects it, measured is {} and the error says
    why: nothing is measured from the scene instead;
  * spec["poses"] go through pose_checks.check_poses(poses, objects);
  * for every spec["views"] entry the re-imported meshes are rasterised with a fixed orthographic camera
    (azimuth from -Y towards +X, Z up) into <out>/masks/<view>.png (white silhouette on black) and the
    landmark pixels are measured: measured = {view: {"mask": abs png path, "landmarks": {name: [x, y]}}};
  * for a view with spec visible_parts [{object, area_px, width_px, height_px}] (ranges are for the reference check;
    here only the object counts) the GLB meshes are also rendered with a z-buffer (visibility.py) into a part-id
    image <out>/visible_parts/<view>.png, one colour per object (legend in views[view].visible_parts of the result).
    Only the surface nearest to the camera counts, so an occluded part is measured as what shows. Single-sided
    materials are culled from behind (an inverted outline shell shows its far inside only), double-sided are not.
    measured[view]["visible_parts"][object] = {area_px, width_px, height_px} (integers; width and height are the
    pixel extent of the visible pixels, a hidden part measures 0). An object without a mesh in the GLB is an error
    and has no entry. A material that is not opaque (alphaMode BLEND/MASK, transmission) cannot be measured: when
    such an object is measured or shows in front anywhere, the view gets an error and no visible_parts at all.
  * with spec["detail_review"] (regions [{name, view, objects, ...}], validated elsewhere) detail_render.py renders the
    re-imported meshes WITHOUT spec["outline_parts"] as shape-only clay images (no colour, no texture) into
    <out>/detail/: the default camera of every view a region names, the camera of views[0] turned to eight middle
    azimuths (mid_0..mid_7: azimuth + 22.5 + 45 * i, elevation 0) and above/below (elevation +45/-45), and a
    white/black mask per region of its objects' visible pixels (depth separated, real neighbours kept, before any crop).
    inspection["detail"] = {"views": {view: {"clay"}}, "extra": {key: {"azimuth_deg", "elevation_deg", "clay",
    "areas": {object: visible pixels}}}, "regions": {region: {"mask"}}}, absolute png paths, full resolution. A missing
    region object, a clay render without any pixel, non-finite vertices or a non-opaque material that is measured or in
    front are errors (a hidden object is area 0, only a warning for a whole region); see detail_render.py.
Pixel coordinates have the origin at the top-left corner of the image; ortho_scale spans the longer side.
A broken input or an unexpected failure raises (non-zero exit); findings that make the delivery fail are in "errors".
A collection with geometry no check covers (curves, text, collection instances) is an error.
"""
import argparse
import json
import os
import re
import struct
import sys
import zlib

import bpy
import numpy as np

sys.dont_write_bytecode = True  # leave no __pycache__ in the skill folders
HERE = os.path.dirname(os.path.abspath(__file__))
QA_DIR = os.path.join(HERE, "..", "..", "blender-skills", "skills", "blender-asset-qa", "scripts")
for folder in (HERE, QA_DIR):
    sys.path.insert(0, os.path.normpath(folder))
import audit_asset  # noqa: E402
import detail_render  # noqa: E402
import qa_check  # noqa: E402
import visibility  # noqa: E402
from visible_spec import PART_METRICS, validate_visible_parts  # noqa: E402

SIZE_TOLERANCE = audit_asset.SIZE_TOLERANCE  # metres between the scene and the re-imported file
AREA_TOLERANCE = 1e-3  # relative surface area difference
EDGE_PX = 0.5  # vertices this close to an extreme count as its end
CHUNK = 2_000_000  # pixel tests per rasteriser batch
MAX_TRIS = 300000  # qa_check's default; above it qa skips its z-fighting and floating checks
NON_MESH_GEOMETRY = {"CURVE", "SURFACE", "META", "FONT", "CURVES", "POINTCLOUD", "VOLUME", "GREASEPENCIL", "GPENCIL"}
VIEW_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}")  # becomes the mask file name as it is


def _read_spec(path):
    with open(path, encoding="utf-8") as file:
        spec = json.load(file)
    if not isinstance(spec, dict) or not isinstance(spec.get("collection"), str) or not spec["collection"]:
        raise ValueError("spec needs a collection name")
    for key in ("views", "poses", "open_parts", "outline_parts", "required_objects"):
        if key in spec and not spec[key]:
            raise ValueError(f"spec.{key} is empty; leave it out instead")
    if set(spec.get("open_parts", [])) & set(spec.get("outline_parts", [])):
        raise ValueError("open_parts and outline_parts must not share an object: an outline shell has to be closed")
    names = [view.get("name") for view in spec.get("views", [])]
    if not all(isinstance(name, str) and VIEW_NAME.fullmatch(name) for name in names):
        raise ValueError(f"view names must match {VIEW_NAME.pattern} (they are the mask file names): {names}")
    if len({name.lower() for name in names}) != len(names):
        raise ValueError("view names must be unique, also ignoring case")
    for view in spec.get("views", []):
        for key in ("name", "azimuth_deg", "elevation_deg", "center", "ortho_scale", "width", "height"):
            if key not in view:
                raise ValueError(f"view {view.get('name')}: missing {key}")
        if not (isinstance(view["width"], int) and isinstance(view["height"], int) and view["width"] > 0 < view["height"]):
            raise ValueError(f"view {view['name']}: width and height must be positive integers")
        if not view["ortho_scale"] > 0 or len(view["center"]) != 3:
            raise ValueError(f"view {view['name']}: bad ortho_scale or center")
        if "visible_parts" in view:
            validate_visible_parts(view)
    return spec


def _stats(verts, tris):
    if not len(verts):
        return {"vertices": 0, "triangles": 0, "min": None, "max": None, "area": 0.0}
    corner = verts[tris]
    area = 0.5 * np.linalg.norm(np.cross(corner[:, 1] - corner[:, 0], corner[:, 2] - corner[:, 0]), axis=1).sum() if len(tris) else 0.0
    return {"vertices": len(verts), "triangles": len(tris), "min": verts.min(0).round(5).tolist(),
            "max": verts.max(0).round(5).tolist(), "area": round(float(area), 6)}


def _scene_geometry(objects):
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    return {obj.name: audit_asset.evaluated_geometry(obj, depsgraph) for obj in objects}


def _compare(scene, glb, errors):
    """Per-object comparison of the scene meshes with the re-imported GLB meshes."""
    report = {}
    for name in sorted(set(scene) | set(glb)):
        if name not in glb:
            errors.append(f"glb: object {name} is not in the GLB")
            continue
        if name not in scene:
            errors.append(f"glb: object {name} is in the GLB but not in the asset collection")
            continue
        want, got = _stats(*scene[name]), _stats(*glb[name])
        report[name] = {"scene": want, "glb": got}
        if want["triangles"] != got["triangles"]:
            errors.append(f"glb: {name} has {got['triangles']} triangles, the scene {want['triangles']}")
        if want["vertices"] and got["vertices"]:
            off = max(abs(a - b) for a, b in zip(want["min"] + want["max"], got["min"] + got["max"]))
            if off > SIZE_TOLERANCE:
                errors.append(f"glb: {name} bounds differ from the scene by {off:.4f} m")
            if abs(want["area"] - got["area"]) > AREA_TOLERANCE * max(want["area"], 1e-9):
                errors.append(f"glb: {name} surface area {got['area']} differs from the scene {want['area']}")
    return report


def _png(path, mask):
    """8-bit grayscale PNG, white where mask is true."""
    rows = np.where(mask, 255, 0).astype(np.uint8)
    raw = b"".join(b"\0" + row.tobytes() for row in rows)

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", rows.shape[1], rows.shape[0], 8, 0, 0, 0, 0)
    with open(path, "wb") as file:
        file.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def _fill(mask, px, py, tris):
    """Rasterise triangles (pixel centres at +0.5) into the boolean mask; sub-pixel triangles keep their vertex pixels."""
    height, width = mask.shape
    ix, iy = np.floor(px).astype(np.int64), np.floor(py).astype(np.int64)
    inside = (ix >= 0) & (ix < width) & (iy >= 0) & (iy < height)
    mask[iy[inside], ix[inside]] = True
    x, y = px[tris], py[tris]
    area = (x[:, 1] - x[:, 0]) * (y[:, 2] - y[:, 0]) - (x[:, 2] - x[:, 0]) * (y[:, 1] - y[:, 0])
    x0, x1 = np.maximum(np.floor(x.min(1)), 0).astype(np.int64), np.minimum(np.floor(x.max(1)), width - 1).astype(np.int64)
    y0, y1 = np.maximum(np.floor(y.min(1)), 0).astype(np.int64), np.minimum(np.floor(y.max(1)), height - 1).astype(np.int64)
    keep = (np.abs(area) > 1e-12) & (x1 >= x0) & (y1 >= y0)
    x, y, x0, y0, x1, y1 = x[keep], y[keep], x0[keep], y0[keep], x1[keep], y1[keep]
    cost = (x1 - x0 + 1) * (y1 - y0 + 1)
    order = np.argsort(cost)
    x, y, x0, y0, x1, y1, cost = x[order], y[order], x0[order], y0[order], x1[order], y1[order], cost[order]
    start = 0
    while start < len(cost):
        end = min(len(cost), start + max(1, CHUNK // int(cost[start])))
        while True:  # the padded batch box must stay small, also for one wide and one tall triangle
            side_w = int((x1[start:end] - x0[start:end]).max()) + 1
            side_h = int((y1[start:end] - y0[start:end]).max()) + 1
            if end - start == 1 or (end - start) * side_w * side_h <= CHUNK:
                break
            end = start + (end - start) // 2
        bx, by = x[start:end, :, None, None], y[start:end, :, None, None]
        cx = x0[start:end, None, None] + np.arange(side_w)[None, None, :] + 0.5
        cy = y0[start:end, None, None] + np.arange(side_h)[None, :, None] + 0.5
        edges = [(bx[:, (k + 1) % 3] - bx[:, k]) * (cy - by[:, k]) - (by[:, (k + 1) % 3] - by[:, k]) * (cx - bx[:, k])
                 for k in range(3)]
        hit = ((edges[0] >= 0) & (edges[1] >= 0) & (edges[2] >= 0)) | ((edges[0] <= 0) & (edges[1] <= 0) & (edges[2] <= 0))
        k, r, c = np.nonzero(hit)
        gx, gy = x0[start:end][k] + c, y0[start:end][k] + r
        ok = (gx < width) & (gy < height)
        mask[gy[ok], gx[ok]] = True
        start = end


def _measure_visible(view, geometry, unsupported, out, errors):
    """Part-id render of one view and the visible_parts measurements. Returns ({object: numbers}, evidence)."""
    label = f"view {view['name']}: visible_parts"
    names = sorted(geometry)
    colors = visibility.palette(len(names))
    parts = [(geometry[name][0], geometry[name][1], getattr(geometry[name], "single_sided", None)) for name in names]
    if not all(np.isfinite(verts).all() for verts, _t, _s in parts):
        errors.append(f"{label}: a mesh has non-finite vertex coordinates, nothing is measured")
        return {}, None
    ids = visibility.render_ids(parts, view)
    rows = dict(zip(names, visibility.measure(ids, len(names))))
    path = os.path.join(out, "visible_parts", view["name"] + ".png")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    visibility.write_png(path, visibility.colorize(ids, colors))
    evidence = {"image": path, "parts": {name: {"color": colors[i].tolist(), **rows[name]} for i, name in enumerate(names)}}
    wanted = [part["object"] for part in view["visible_parts"]]
    blocked = []
    for node, reasons in sorted(unsupported.items()):
        text = "; ".join(reasons)
        if node not in geometry:
            blocked.append(f"{label}: {node} uses {text} and matches no mesh of the GLB; the depth render cannot be trusted")
        elif node in wanted:
            blocked.append(f"{label}: {node} uses {text}; its visible area cannot be measured as an opaque surface")
        elif rows[node]["area_px"]:
            blocked.append(f"{label}: {node} uses {text} and shows in front; what it covers cannot be measured as opaque")
    if blocked:
        errors.extend(blocked)
        return {}, evidence
    found = {}
    for name in wanted:
        if name not in geometry or not len(geometry[name][1]):
            errors.append(f"{label}: object {name} has no measured mesh in the GLB")
        else:
            found[name] = {key: rows[name][key] for key in PART_METRICS}
    return found, evidence


def _measure_view(view, geometry, unsupported, out, errors):
    width, height = view["width"], view["height"]
    mask = np.zeros((height, width), bool)
    projected = {}
    for name, (verts, tris) in geometry.items():
        if not len(verts):
            continue
        px, py, _depth = visibility.project(verts, view)
        projected[name] = (px, py)
        if len(tris):
            _fill(mask, px, py, tris)
    path = os.path.join(out, "masks", view["name"] + ".png")
    _png(path, mask)
    if not mask.any():
        errors.append(f"view {view['name']}: the asset does not appear in the frame")
    landmarks = {}
    for mark in view.get("landmarks", []):
        found = projected.get(mark["object"])
        if found is None:
            errors.append(f"view {view['name']}: landmark {mark['name']}: object {mark['object']} has no measured mesh")
            continue
        px, py = found
        anchor = mark.get("anchor", "center")
        if anchor == "center":
            point = [(px.min() + px.max()) / 2, (py.min() + py.max()) / 2]
        elif anchor in ("left", "right"):
            edge = px.min() if anchor == "left" else px.max()
            near = np.abs(px - edge) <= EDGE_PX
            point = [edge, py[near].mean()]
        else:
            raise ValueError(f"landmark {mark['name']}: unknown anchor {anchor}")
        landmarks[mark["name"]] = [round(float(point[0]), 3), round(float(point[1]), 3)]
    border = bool(mask[0].any() or mask[-1].any() or mask[:, 0].any() or mask[:, -1].any())
    measured = {"mask": path, "landmarks": landmarks}
    info = {"pixels": int(mask.sum()), "touches_border": border}
    if "visible_parts" in view:
        measured["visible_parts"], evidence = _measure_visible(view, geometry, unsupported, out, errors)
        if evidence:
            info["visible_parts"] = evidence
    return measured, info


def _qa(spec, meshes, errors, warnings, details):
    """qa_check on the asset meshes. Findings the game profile only warns about (or never reports) that fail
    a delivery are errors, measured with qa's own per-object metrics; the warnings they replace are dropped."""
    open_parts, outline_parts = spec.get("open_parts", []), spec.get("outline_parts", [])
    qa = qa_check.run(objects=[obj.name for obj in meshes], profile="game", max_tris=MAX_TRIS)
    details["qa"] = qa
    qa_errors, qa_warnings = list(qa["errors"]), list(qa["warnings"])
    total = sum(metrics["tris"] for metrics in qa["objects"].values())
    if total > MAX_TRIS:
        errors.append(f"qa: {total} triangles exceed max_tris {MAX_TRIS}; the z-fighting and floating checks were skipped")
        qa_warnings = [t for t in qa_warnings if t != f"{total} tris > max_tris {MAX_TRIS}: z-fighting/floating checks skipped"]
    for name, metrics in qa["objects"].items():
        if metrics["nonmanifold_edges"] or metrics["wire_edges"]:
            errors.append(f"mesh {name}: non-manifold edges={metrics['nonmanifold_edges']} wire edges={metrics['wire_edges']}")
            qa_warnings = [t for t in qa_warnings if t != f"{name}: non-manifold edges={metrics['nonmanifold_edges']} wire={metrics['wire_edges']}"]
        if metrics["boundary_edges"]:
            qa_warnings = [t for t in qa_warnings if t != f"{name}: {metrics['boundary_edges']} open boundary edges (not watertight)"]
            if name not in open_parts:
                errors.append(f"mesh {name}: {metrics['boundary_edges']} open boundary edges that are not declared in open_parts")
        elif name in open_parts:
            warnings.append(f"open_parts names {name}, but the mesh has no open edges")
    # a closed outline shell that is inverted on purpose: only qa's inward-normals error, with the reason
    for name in outline_parts:
        metrics = qa["objects"].get(name)
        if metrics is None:
            continue
        inverted = metrics["inside_out_islands"]
        text = f"{name}: {inverted} closed parts with normals pointing inward"  # qa_check's wording
        if not inverted:
            warnings.append(f"outline_parts names {name}, but its normals do not point inward")
        elif (inverted == metrics["islands"] and not metrics["boundary_edges"]
              and not metrics["nonmanifold_edges"] and not metrics["wire_edges"] and text in qa_errors):
            qa_errors.remove(text)
            warnings.append(f"qa: {text} (outline_parts: closed outline shell with intended inverted normals, "
                            f"{inverted} of {metrics['islands']} islands)")
    errors += [f"qa: {text}" for text in qa_errors]
    warnings += [f"qa: {text}" for text in qa_warnings]


def inspect(spec, glb, out):
    errors, warnings, details = [], [], {}
    collection = bpy.data.collections.get(spec["collection"])
    if collection is None:
        errors.append(f"collection {spec['collection']} does not exist in the scene")
        return {"errors": errors, "warnings": warnings, "measured": {}}
    objects = list(collection.all_objects)
    meshes = [obj for obj in objects if obj.type == "MESH"]
    mesh_names = {obj.name for obj in meshes}
    details["objects"] = sorted(obj.name for obj in objects)
    if not meshes:
        errors.append(f"collection {spec['collection']} holds no mesh object")
    uncovered = sorted(obj.name for obj in objects
                       if obj.type in NON_MESH_GEOMETRY or (obj.type == "EMPTY" and obj.instance_collection))
    if uncovered:
        errors.append(f"geometry that no check covers (not a mesh): {', '.join(uncovered)}")
    for name in spec.get("required_objects", []):
        if name not in details["objects"]:
            errors.append(f"required object {name} is not in the collection")
    for key in ("open_parts", "outline_parts"):
        for name in spec.get(key, []):
            if name not in mesh_names:
                errors.append(f"{key} names {name}, which is not a mesh of the collection")

    imported = None  # the GLB geometry, or the ReimportError
    if meshes:
        _qa(spec, meshes, errors, warnings, details)
        scene = _scene_geometry(meshes)
        for name, (verts, _tris) in scene.items():
            if not np.isfinite(verts).all():
                errors.append(f"mesh {name}: has non-finite vertex coordinates")
        try:  # the one import of the GLB: the audit and the measurements share it
            imported = audit_asset.reimport_glb(glb)
        except audit_asset.ReimportError as error:
            imported = error
            errors.append(f"glb: cannot be re-imported ({error})")
        else:
            details["glb"] = _compare(scene, imported, errors)
        try:
            audit = audit_asset.audit(glb=glb, budget=spec.get("budget"), collection=spec["collection"], reimported=imported)
        except (OSError, ValueError, struct.error) as error:  # the header or JSON chunk cannot be read
            audit = {"issues": [{"level": "FAIL", "where": os.path.basename(glb), "text": f"cannot be read ({error})"}]}
        details["audit"] = audit
        for item in audit["issues"]:
            if item["text"].startswith("could not re-import"):
                continue  # already an error above
            (errors if item["level"] == "FAIL" else warnings).append(f"audit: {item['where']}: {item['text']}")
    if spec.get("poses"):
        import pose_checks

        poses = pose_checks.check_poses(spec["poses"], objects)
        details["poses"] = poses
        errors += [f"pose: {text}" for text in poses["errors"]]
        warnings += [f"pose: {text}" for text in poses["warnings"]]

    measured = {}
    if (spec.get("views") or spec.get("detail_review")) and isinstance(imported, dict):  # nothing is measured from the scene instead of the GLB
        if not imported:
            errors.append("views cannot be measured: the GLB holds no mesh")
        else:
            unsupported = {}
            if spec.get("detail_review") or any("visible_parts" in view for view in spec.get("views", [])):
                try:
                    unsupported = audit_asset.non_opaque_nodes(glb)
                except (OSError, ValueError, KeyError, IndexError, TypeError, struct.error) as error:
                    unsupported = {"(the GLB materials)": [f"cannot be read ({error})"]}
            if spec.get("views"):
                views = {}
                os.makedirs(os.path.join(out, "masks"), exist_ok=True)
                for view in spec["views"]:
                    measured[view["name"]], views[view["name"]] = _measure_view(view, imported, unsupported, out, errors)
                    if views[view["name"]]["touches_border"]:
                        warnings.append(f"view {view['name']}: the silhouette touches the image border")
                details["views"] = views
            if spec.get("detail_review"):
                detail = detail_render.render_detail(imported, unsupported, spec, out, errors, warnings)
                if detail is not None:
                    details["detail"] = detail
    return {"errors": errors, "warnings": warnings, "measured": measured, **details}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--spec", required=True)
    parser.add_argument("--glb", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    spec = _read_spec(args.spec)
    if not os.path.isfile(args.glb):
        raise FileNotFoundError(args.glb)
    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)
    if os.path.exists(os.path.join(out, "inspection.json")):
        raise FileExistsError(f"{out} already holds an inspection")
    result = inspect(spec, os.path.abspath(args.glb), out)
    with open(os.path.join(out, "inspection.json"), "w", encoding="utf-8") as file:
        json.dump(result, file, indent=2, default=str)
    print(f"INSPECTION: {len(result['errors'])} errors, {len(result['warnings'])} warnings")


if __name__ == "__main__":
    main()
