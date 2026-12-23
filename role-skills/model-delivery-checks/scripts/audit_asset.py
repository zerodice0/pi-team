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
import numpy as np
from mathutils import Vector

SIZE_TOLERANCE = 0.001  # metres between the scene and the re-imported file


class ReimportError(Exception):
    """The importer could not read the GLB."""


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


def glb_json(path):
    """The JSON chunk of a .glb, read without Blender's importer."""
    with open(path, "rb") as file:
        magic, _version, _length = struct.unpack("<4sII", file.read(12))
        if magic != b"glTF":
            raise ValueError(f"{path} is not a binary glTF file")
        size, kind = struct.unpack("<I4s", file.read(8))
        if kind != b"JSON":
            raise ValueError("first chunk is not JSON")
        return json.loads(file.read(size))


def glb_summary(path):
    """Counts and extensions of a .glb, read from its JSON chunk without Blender's importer."""
    data = glb_json(path)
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


# material extensions that make a surface see-through; a depth render that treats it as opaque lies
NON_OPAQUE_EXTENSIONS = ("KHR_materials_transmission", "KHR_materials_volume", "KHR_materials_diffuse_transmission")


def non_opaque_nodes(path):
    """{node name: [reason, ...]} for the nodes of a .glb that use a material an opaque depth render cannot stand for:
    alphaMode BLEND or MASK, or a transmission/volume extension. Read from the JSON chunk, not from Blender."""
    data = glb_json(path)
    bad = {}
    for index, material in enumerate(data.get("materials", [])):
        reasons = []
        if material.get("alphaMode", "OPAQUE") != "OPAQUE":
            reasons.append(f"alphaMode {material['alphaMode']}")
        reasons += [f"extension {name}" for name in NON_OPAQUE_EXTENSIONS if name in material.get("extensions", {})]
        if reasons:
            bad[index] = f"material {material.get('name', index)!r} ({', '.join(reasons)})"
    meshes = data.get("meshes", [])
    found = {}
    for number, node in enumerate(data.get("nodes", [])):
        if "mesh" not in node:
            continue
        used = {bad[p["material"]] for p in meshes[node["mesh"]].get("primitives", []) if p.get("material") in bad}
        if used:
            found.setdefault(node.get("name", f"node {number}"), []).extend(sorted(used))
    return found


class Geometry(tuple):
    """(vertices, triangles) that unpacks like a pair and also tells which triangles are single-sided.

    `single_sided[i]` is True when triangle i is culled from behind: its material is not double-sided
    (glTF's default material is single-sided too). The triangle winding is the front face in world space
    (counter-clockwise seen from the front), reversed for a negative-determinant transform as glTF requires."""

    def __new__(cls, verts, tris, single_sided):
        self = super().__new__(cls, (verts, tris))
        self.single_sided = single_sided
        return self


def evaluated_geometry(obj, depsgraph):
    """World-space vertices (N, 3) and triangles (M, 3) of the evaluated mesh of `obj`, as a Geometry."""
    shown = obj.evaluated_get(depsgraph)
    mesh = shown.to_mesh()
    try:
        mesh.calc_loop_triangles()
        co = np.empty(len(mesh.vertices) * 3, np.float32)
        mesh.vertices.foreach_get("co", co)
        tri = np.empty(len(mesh.loop_triangles) * 3, np.int32)
        mesh.loop_triangles.foreach_get("vertices", tri)
        slot = np.empty(len(mesh.loop_triangles), np.int32)
        mesh.loop_triangles.foreach_get("material_index", slot)
        culled = np.array([bool(s.material is None or s.material.use_backface_culling) for s in shown.material_slots]
                          + [True], bool)  # the last entry stands for a triangle without a material slot
        slot[(slot < 0) | (slot >= len(shown.material_slots))] = len(shown.material_slots)
    finally:
        shown.to_mesh_clear()
    matrix = np.array(shown.matrix_world, np.float64)
    tris = tri.reshape(-1, 3)
    if np.linalg.det(matrix[:3, :3]) < 0:
        tris = tris[:, ::-1]
    return Geometry(co.reshape(-1, 3).astype(np.float64) @ matrix[:3, :3].T + matrix[:3, 3], tris, culled[slot])


def _rejoin_split_skins(imported):
    """Give a skinned mesh its node name back.

    When a skinned node also has animated shape key weights, Blender's importer leaves an empty with the
    node's name and puts the mesh on a new child of the armature, named after the glTF mesh."""
    empties = {obj.name: obj for obj in imported if obj.type == "EMPTY" and not obj.children}
    for mesh in imported:
        if mesh.type != "MESH" or not mesh.parent or mesh.parent.type != "ARMATURE":
            continue
        stem, dot, number = mesh.name.rpartition(".")
        if dot and number.isdigit() and stem in empties:
            bpy.data.objects.remove(empties.pop(stem), do_unlink=True)
            mesh.name = stem


def reimport_glb(path):
    """Import the GLB once and return {object name: evaluated_geometry} of its meshes; the import is removed again.

    The scene objects are renamed while importing, so the importer keeps the node names instead of
    adding .001 suffixes. Raises ReimportError when the importer rejects the file."""
    originals = [(obj, obj.name) for obj in bpy.data.objects]
    for index, (obj, _name) in enumerate(originals):
        obj.name = f"__reimport_scene_{index}"
    before = set(bpy.data.objects)
    try:
        try:
            # Blender's generated bone display mesh is not part of the delivered geometry.
            bpy.ops.import_scene.gltf(filepath=path, disable_bone_shape=True)
        except RuntimeError as error:
            raise ReimportError(str(error).strip()) from error
        _rejoin_split_skins([obj for obj in bpy.data.objects if obj not in before])
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
        return {obj.name: evaluated_geometry(obj, depsgraph) for obj in bpy.data.objects
                if obj not in before and obj.type == "MESH"}
    finally:
        for obj in [o for o in bpy.data.objects if o not in before]:
            data = obj.data
            bpy.data.objects.remove(obj, do_unlink=True)
            if isinstance(data, bpy.types.Mesh) and not data.users:
                bpy.data.meshes.remove(data)
        for obj, name in originals:
            obj.name = name


def _check_reimport(path, size, triangles, issues, imported):
    name = os.path.basename(path)
    if isinstance(imported, ReimportError):
        issues.append(("WARN", name, f"could not re-import ({imported}); check it in the runtime instead"))
        return None
    verts = [verts for verts, _tris in imported.values() if len(verts)]
    got = Vector(np.ptp(np.concatenate(verts), axis=0).tolist()) if verts else Vector((0, 0, 0))
    count = sum(len(tris) for _verts, tris in imported.values())
    off = max(abs(a - b) for a, b in zip(got, size))
    if not imported:
        issues.append(("FAIL", name, "the file holds no mesh"))
    elif off > SIZE_TOLERANCE:
        issues.append(("FAIL", name, f"size differs from the asset by {off:.4f} m (file {got.x:.3f} x {got.y:.3f} x {got.z:.3f})"))
    if imported and count != triangles:
        issues.append(("WARN", name, f"{count} triangles in the file, {triangles} in the asset"))
    return {"size": [round(v, 4) for v in got], "triangles": count}


def audit(glb=None, budget=None, collection=None, reimported=None):
    """Run the checks and return a report dict; prints one line per finding.

    `reimported` is what reimport_glb returned (or the ReimportError it raised) for the same file,
    so a caller that measures the re-imported GLB itself imports it only once."""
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
            if reimported is None:
                try:
                    reimported = reimport_glb(glb)
                except ReimportError as error:
                    reimported = error
            report["reimport"] = _check_reimport(glb, size, triangles, issues, reimported)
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
