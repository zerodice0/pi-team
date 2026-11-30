"""Delivery checks for a 3D game asset, run inside Blender.

Command line:
    blender -b scene.blend --python audit_asset.py -- [--glb out.glb] [--budget 20000]
                                                      [--collection Name] [--json report.json]
From a running Blender (for example through MCP):
    import runpy
    report = runpy.run_path("<this file>")["audit"](glb="out.glb", budget=20000)

It checks the triangle budget, missing images, and whether the exported GLB matches the asset.
Pass the exported collection when the scene also holds render helpers or unrelated meshes.
FAIL lines must be fixed before delivery; WARN lines must be explained in the report.
The command line exits with 1 when anything failed.
"""
import json
import os
import struct
import sys

import bpy
from mathutils import Vector

SIZE_TOLERANCE = 0.001  # metres between the scene and the re-imported file


def _targets(collection=None):
    if collection:
        found = bpy.data.collections.get(collection)
        if not found:
            raise ValueError(f"no collection named {collection}")
        return [o for o in found.all_objects if o.type == "MESH"]
    return [o for o in bpy.context.view_layer.objects if o.type == "MESH" and not o.hide_render]


def _bounds(objects, depsgraph):
    low, high = Vector((1e18,) * 3), Vector((-1e18,) * 3)
    for obj in objects:
        shown = obj.evaluated_get(depsgraph)
        for corner in shown.bound_box:
            world = shown.matrix_world @ Vector(corner)
            low = Vector(map(min, low, world))
            high = Vector(map(max, high, world))
    return (high - low) if objects else Vector((0, 0, 0))


def _triangles(obj, depsgraph):
    shown = obj.evaluated_get(depsgraph)
    mesh = shown.to_mesh()
    try:
        mesh.calc_loop_triangles()
        return len(mesh.loop_triangles)
    finally:
        shown.to_mesh_clear()


def _check_images(obj, issues):
    for slot in obj.material_slots:
        material = slot.material
        if not material or not material.node_tree:
            continue
        for node in material.node_tree.nodes:
            if node.type != "TEX_IMAGE":
                continue
            image = node.image
            if not image:
                issues.append(("FAIL", obj.name, f"material {material.name}: image node without an image"))
            elif image.source in {"FILE", "SEQUENCE", "MOVIE"} and not image.packed_file:
                path = bpy.path.abspath(image.filepath, library=image.library)
                if not os.path.isfile(path):
                    issues.append(("FAIL", obj.name, f"material {material.name}: image {image.name} is missing"))


def glb_summary(path):
    """Counts and extensions of a .glb, read from its JSON chunk without Blender's importer."""
    with open(path, "rb") as file:
        magic, _version, _length = struct.unpack("<4sII", file.read(12))
        if magic != b"glTF":
            raise ValueError(f"{path} is not a binary glTF file")
        size, kind = struct.unpack("<I4s", file.read(8))
        if kind != b"JSON":
            raise ValueError("first chunk is not JSON")
        data = json.loads(file.read(size))
    return {
        "bytes": os.path.getsize(path),
        "meshes": len(data.get("meshes", [])),
        "materials": len(data.get("materials", [])),
        "images": len(data.get("images", [])),
        "animations": len(data.get("animations", [])),
        "skins": len(data.get("skins", [])),
        "extensionsRequired": data.get("extensionsRequired", []),
        "extensionsUsed": data.get("extensionsUsed", []),
    }


def _reimport(path, size, triangles, issues):
    before = set(bpy.data.objects)
    try:
        bpy.ops.import_scene.gltf(filepath=path)
    except Exception as error:  # a compressed file Blender cannot read still has to be reported
        issues.append(("WARN", os.path.basename(path), f"could not re-import ({error}); check it in the runtime instead"))
        return None
    added = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in added if o.type == "MESH"]
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    got = _bounds(meshes, depsgraph)
    count = sum(_triangles(obj, depsgraph) for obj in meshes)
    for obj in added:
        bpy.data.objects.remove(obj, do_unlink=True)
    off = max(abs(a - b) for a, b in zip(got, size))
    if not meshes:
        issues.append(("FAIL", os.path.basename(path), "the file holds no mesh"))
    elif off > SIZE_TOLERANCE:
        issues.append(("FAIL", os.path.basename(path), f"size differs from the asset by {off:.4f} m (file {got.x:.3f} x {got.y:.3f} x {got.z:.3f})"))
    if meshes and count != triangles:
        issues.append(("WARN", os.path.basename(path), f"{count} triangles in the file, {triangles} in the asset"))
    return {"size": [round(v, 4) for v in got], "triangles": count}


def audit(glb=None, budget=None, collection=None):
    """Run the checks and return a report dict; prints one line per finding."""
    issues = []
    objects = _targets(collection)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    if not objects:
        issues.append(("FAIL", "scene", "no mesh objects to deliver"))
    if collection:
        leftover = sorted(o.name for o in set(bpy.context.scene.objects) - set(objects) if o.type == "MESH")
        if leftover:
            issues.append(("WARN", "scene", f"mesh objects outside the asset collection {collection}: {', '.join(leftover)}"))
    per_object = {obj.name: _triangles(obj, depsgraph) for obj in objects}
    for obj in objects:
        _check_images(obj.evaluated_get(depsgraph), issues)
    triangles = sum(per_object.values())
    size = _bounds(objects, depsgraph)
    if budget is not None and triangles > budget:
        issues.append(("FAIL", "scene", f"{triangles} triangles, budget {budget}"))
    report = {"objects": per_object, "triangles": triangles, "size": [round(v, 4) for v in size], "budget": budget}
    if glb:
        if not os.path.exists(glb):
            issues.append(("FAIL", os.path.basename(glb), "file not found"))
        else:
            report["glb"] = glb_summary(glb)
            needs = report["glb"]["extensionsRequired"]
            if needs:
                issues.append(("WARN", os.path.basename(glb), f"requires {', '.join(needs)}: the runtime loader must support each"))
            report["reimport"] = _reimport(glb, size, triangles, issues)
    order = {"FAIL": 0, "WARN": 1, "INFO": 2}
    issues.sort(key=lambda item: order[item[0]])
    for level, where, text in issues:
        print(f"{level} {where}: {text}")
    report["issues"] = [{"level": level, "where": where, "text": text} for level, where, text in issues]
    report["failed"] = sum(1 for item in issues if item[0] == "FAIL")
    report["warned"] = sum(1 for item in issues if item[0] == "WARN")
    print(f"AUDIT {'FAILED' if report['failed'] else 'PASSED'}: {len(objects)} objects, {triangles} triangles"
          f"{f' (budget {budget})' if budget is not None else ''}, size {size.x:.3f} x {size.y:.3f} x {size.z:.3f} m, "
          f"{report['failed']} fail, {report['warned']} warn")
    return report


def _main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--glb")
    parser.add_argument("--budget", type=int)
    parser.add_argument("--collection")
    parser.add_argument("--json")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    report = audit(glb=args.glb, budget=args.budget, collection=args.collection)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as file:
            json.dump(report, file, indent=2)
    sys.exit(1 if report["failed"] else 0)


if __name__ == "__main__":
    _main()
