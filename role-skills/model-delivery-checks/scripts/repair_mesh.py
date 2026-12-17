"""Repair only reported, still-present UV omissions and isolated vertices on static meshes.

    blender -b --disable-autoexec model.blend --python-exit-code 1 -P repair_mesh.py -- failure.json model.blend model.glb

Run in a dedicated background process: validation opens the staged files. A refusal raises
before publication; a report with nothing actionable leaves both files byte-for-byte intact.
"""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

import bmesh
import bpy
import numpy as np

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "blender-skills" / "skills" / "blender-retopology-uv" / "scripts"))
import audit_asset  # noqa: E402
import inspect_delivery  # noqa: E402
import uv_pack  # noqa: E402


def _isolated(mesh):
    # An edge without faces is NOT an isolated vertex. Never dissolve wire geometry.
    used = np.zeros(len(mesh.vertices), dtype=bool)
    ends = np.empty(2 * len(mesh.edges), dtype=np.int32)
    mesh.edges.foreach_get("vertices", ends)
    used[ends] = True
    return np.flatnonzero(~used)


def _uses_uv(tree):
    if not tree:
        return False
    for node in tree.nodes:
        if node.type in {"TEX_IMAGE", "UVMAP", "NORMAL_MAP", "TANGENT"}:
            return True
        if node.type == "TEX_COORD" and node.outputs["UV"].is_linked:
            return True
        if node.type == "GROUP" and _uses_uv(node.node_tree):
            return True
    return False


def _check_safe(obj, unwrap, remove):
    mesh = obj.data
    if any(block.library or block.override_library for block in (obj, mesh, *obj.users_collection)):
        reason = "linked data or library override"
    elif mesh.users != 1 or len(obj.users_collection) != 1 or len(obj.users_scene) != 1:
        reason = "shared mesh, collection membership or scene"
    elif mesh.shape_keys:
        reason = "shape keys"
    elif obj.vertex_groups or obj.find_armature() or mesh.skin_vertices:
        reason = "skin or vertex groups"
    elif obj.modifiers or mesh.animation_data:
        reason = "modifiers or animated mesh data"
    elif remove and any(child.parent_type in {"VERTEX", "VERTEX_3"} for child in obj.children):
        reason = "vertex parenting depends on vertex indices"
    elif remove and mesh.has_custom_normals:
        reason = "custom split normals"
    elif not mesh.polygons:
        reason = "no surface faces"
    elif unwrap and any(slot.material and _uses_uv(slot.material.node_tree) for slot in obj.material_slots):
        reason = "cannot infer the intended texture coordinates"
    else:
        return
    raise ValueError(f"{obj.name}: refusing automatic repair: {reason}")


def _plan(collection, reports):
    changes = {}
    for obj in collection.all_objects:
        if obj.type != "MESH" or obj.name not in reports:
            continue
        metrics = reports[obj.name]
        uv, loose = metrics.get("uv_maps"), metrics.get("loose_verts")
        unwrap = type(uv) is int and uv == 0 and not obj.data.uv_layers
        isolated = _isolated(obj.data) if type(loose) is int and loose > 0 else ()
        if unwrap or len(isolated):
            _check_safe(obj, unwrap, len(isolated))
            changes[obj.name] = (unwrap, isolated)
    return changes


def _unwrap(obj):
    # Edit-mode projection on a disposable mesh keeps the source's winding, normals,
    # hidden faces and selection attributes out of the UV operator's edit session.
    mesh = obj.data
    scratch = mesh.copy()
    temp = bpy.data.objects.new("__unwrap", scratch)
    bpy.context.scene.collection.objects.link(temp)
    try:
        for name in (".hide_vert", ".hide_edge", ".hide_poly"):
            if name in scratch.attributes:
                scratch.attributes.remove(scratch.attributes[name])
        result = uv_pack.run(objects=[temp.name], method="smart", angle=55, margin_px=16, res=2048)
        if not result["ok"] or not scratch.uv_layers.active:
            raise ValueError(f"{obj.name}: UV unwrap failed: {result}")
        uv = np.empty(2 * len(mesh.loops), dtype=np.float32)
        scratch.uv_layers.active.uv.foreach_get("vector", uv)
        mesh.uv_layers.new(do_init=False).uv.foreach_set("vector", uv)
        mesh.update()
    finally:
        bpy.data.objects.remove(temp, do_unlink=True)
        bpy.data.meshes.remove(scratch)


def _apply(collection, changes):
    active = bpy.context.view_layer.objects.active
    selection = bpy.context.selected_objects
    for name, (unwrap, isolated) in changes.items():
        obj = collection.all_objects[name]
        if len(isolated):
            bm = bmesh.new()
            try:
                bm.from_mesh(obj.data)
                bm.verts.ensure_lookup_table()
                bmesh.ops.delete(bm, geom=[bm.verts[int(i)] for i in isolated], context="VERTS")
                bm.to_mesh(obj.data)
            finally:
                bm.free()
        if unwrap:
            _unwrap(obj)
        print(f"REPAIR {name}: unwrapped={unwrap}, isolated vertices removed={len(isolated)}")
    for obj in selection:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = active
    bpy.context.view_layer.update()


def _check_uv(obj):
    mesh = obj.data
    if not mesh.uv_layers.active:
        raise ValueError(f"{obj.name}: no UV map after repair")
    uv = np.empty(2 * len(mesh.loops), dtype=np.float32)
    mesh.uv_layers.active.uv.foreach_get("vector", uv)
    if not np.isfinite(uv).all() or uv.min() < -1e-6 or uv.max() > 1 + 1e-6:
        raise ValueError(f"{obj.name}: invalid UV coordinates")
    indices = np.empty(3 * len(mesh.loop_triangles), dtype=np.int32)
    mesh.loop_triangles.foreach_get("loops", indices)
    a, b, c = uv.reshape(-1, 2)[indices].reshape(-1, 3, 2).transpose(1, 0, 2)
    u, v = b - a, c - a
    if not len(a) or np.any(u[:, 0] * v[:, 1] == u[:, 1] * v[:, 0]):
        raise ValueError(f"{obj.name}: collapsed UV triangle")


def _stage(collection, changes, blend, glb):
    collection_name = collection.name
    if bpy.ops.wm.save_as_mainfile(filepath=str(blend), copy=True, relative_remap=False) != {"FINISHED"}:
        raise RuntimeError("could not save the repaired BLEND")
    # Export while relative texture paths still resolve against the original directory.
    if bpy.ops.export_scene.gltf(filepath=str(glb), export_format="GLB", collection=collection_name,
                                 use_mesh_edges=True, use_mesh_vertices=True) != {"FINISHED"}:
        raise RuntimeError("could not export the repaired GLB")
    if bpy.ops.wm.open_mainfile(filepath=str(blend), use_scripts=False) != {"FINISHED"}:
        raise RuntimeError("could not reopen the repaired BLEND")
    objects = bpy.data.collections[collection_name].all_objects
    for name, (unwrap, isolated) in changes.items():
        if unwrap:
            _check_uv(objects[name])
        if len(isolated) and len(_isolated(objects[name].data)):
            raise ValueError(f"{name}: isolated vertices remain in the staged BLEND")
    meshes = [o for o in objects if o.type == "MESH"]
    scene = inspect_delivery._scene_geometry(meshes)
    uv_counts = {o.name: len(o.data.uv_layers) for o in meshes if o.data.uv_layers}
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if bpy.ops.import_scene.gltf(filepath=str(glb), disable_bone_shape=True) != {"FINISHED"}:
        raise RuntimeError("could not re-import the repaired GLB")
    imported = inspect_delivery._scene_geometry([o for o in bpy.data.objects if o.type == "MESH"])
    errors = []
    inspect_delivery._compare(scene, imported, errors)
    if errors:
        raise ValueError("; ".join(errors))
    for name, count in uv_counts.items():
        if len(bpy.data.objects[name].data.uv_layers) < count:
            raise ValueError(f"{name}: UV maps lost on GLB export")
        if name in changes and changes[name][0]:
            _check_uv(bpy.data.objects[name])


def _publish(blend, glb, new_blend, new_glb):
    # Each rename stays on its own filesystem. Keep the original inode until both succeed.
    shutil.copymode(blend, new_blend)
    shutil.copymode(glb, new_glb)
    backup = new_blend.parent / "original.blend"
    os.link(blend, backup)
    os.replace(new_blend, blend)
    try:
        os.replace(new_glb, glb)
    except OSError:
        os.replace(backup, blend)
        raise


def repair(failure, blend, glb):
    if not bpy.app.background or not bpy.data.filepath or Path(bpy.data.filepath).resolve() != blend.resolve():
        raise ValueError("open the specified BLEND in background mode before repair")
    if bpy.context.mode != "OBJECT":
        raise ValueError("refusing automatic repair outside Object Mode")
    if any(path.is_symlink() or not path.is_file() for path in (blend, glb)) or blend.samefile(glb):
        raise ValueError("BLEND and GLB must be distinct regular files, not symlinks")
    report = json.loads(failure.read_text(encoding="utf-8"))
    lock = Path(report["lock"])
    if not lock.is_absolute():
        raise ValueError("failure.lock must be an absolute path")
    spec = json.loads(lock.read_text(encoding="utf-8"))["spec"]
    collection = bpy.data.collections[spec["collection"]]
    changes = _plan(collection, report["inspection"].get("qa", {}).get("objects", {}))
    if not changes:
        print("REPAIR: no reported UV omissions or isolated vertices remain in the collection")
        return
    # A missing source texture can otherwise silently turn into a blank GLB material.
    issues = []
    for obj in collection.all_objects:
        if obj.type == "MESH":
            audit_asset._check_images(obj, issues)
    if issues:
        raise ValueError("; ".join(f"{name}: {text}" for _, name, text in issues))
    _apply(collection, changes)
    with tempfile.TemporaryDirectory(dir=blend.parent) as src, tempfile.TemporaryDirectory(dir=glb.parent) as dst:
        new_blend, new_glb = Path(src) / "asset.blend", Path(dst) / "asset.glb"
        _stage(collection, changes, new_blend, new_glb)
        _publish(blend, glb, new_blend, new_glb)
    print(f"REPAIR: published BLEND and GLB ({len(changes)} meshes)")


if __name__ == "__main__":
    repair(*map(Path, sys.argv[sys.argv.index("--") + 1:]))
