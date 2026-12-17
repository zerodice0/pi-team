"""Boundary tests for inspect_delivery.py, run inside Blender (~10 s).

    python -m unittest tests/test_inspect_delivery.py                       # starts `blender -b` itself; skipped without it
    blender -b -t 2 --python-exit-code 1 -P tests/test_inspect_delivery.py  # the same cases directly
"""
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "role-skills" / "model-delivery-checks" / "scripts"

try:
    import bpy
except ImportError:
    bpy = None

if bpy is None:

    @unittest.skipUnless(shutil.which("blender"), "blender is not installed")
    class InspectDeliveryInBlender(unittest.TestCase):
        def test_cases(self):
            done = subprocess.run(["blender", "-b", "-t", "2", "--disable-autoexec", "--python-exit-code", "1",
                                   "-P", __file__], capture_output=True, text=True, timeout=300)
            self.assertEqual(done.returncode, 0, done.stdout[-3000:] + done.stderr[-3000:])
            self.assertIn("INSPECT CASES PASSED", done.stdout)

else:
    import bmesh
    import numpy as np

    sys.path.insert(0, str(SCRIPTS))
    import audit_asset
    import detail_render
    import inspect_delivery as inspect_delivery_module
    import visibility

    inspect = inspect_delivery_module.inspect
    WORK = tempfile.mkdtemp(prefix="inspect-delivery-")

    def build(open_cape=False, flip=(), outline=False, curve=False, animate=False):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        col = bpy.data.collections.new("Asset")
        bpy.context.scene.collection.children.link(col)
        mat = bpy.data.materials.new("M")

        def add(name, op, loc, **kw):
            op(location=loc, **kw)
            obj = bpy.context.active_object
            obj.name = name
            if obj.type == "MESH":
                obj.data.materials.append(mat)
            for owner in obj.users_collection:
                owner.objects.unlink(obj)
            col.objects.link(obj)
            return obj

        sphere = bpy.ops.mesh.primitive_uv_sphere_add
        add("Body", sphere, (0, 0, 0.5), radius=0.3)
        add("EyeMinus", sphere, (-0.1, -0.27, 0.6), radius=0.04)
        add("EyePlus", sphere, (0.1, -0.27, 0.6), radius=0.04)
        if open_cape:
            add("Cape", bpy.ops.mesh.primitive_plane_add, (0, 0.3, 0.5), size=0.3)
        if outline:
            add("Outline", sphere, (0, 0, 0.5), radius=0.31)
            flip = (*flip, "Outline")
        if curve:
            add("Rope", bpy.ops.curve.primitive_bezier_curve_add, (0.5, 0, 0))
        for name in flip:
            mesh = bpy.data.objects[name].data
            bm = bmesh.new()
            bm.from_mesh(mesh)
            bmesh.ops.reverse_faces(bm, faces=bm.faces[:])
            bm.to_mesh(mesh)
            bm.free()
        if animate:
            eye = bpy.data.objects["EyeMinus"]
            eye.keyframe_insert("location", frame=1)
            eye.location.x -= 0.1
            eye.keyframe_insert("location", frame=10)
            eye.location.x += 0.1
        return col

    def export(name="asset"):
        path = os.path.join(WORK, f"{name}.glb")
        bpy.ops.object.select_all(action="DESELECT")
        for obj in bpy.data.collections["Asset"].all_objects:
            obj.select_set(True)
        bpy.ops.export_scene.gltf(filepath=path, use_selection=True)
        return path

    def run(spec, glb, name):
        spec = {"collection": "Asset", **spec}
        return inspect(spec, glb, os.path.join(WORK, name))

    def has(items, text):
        return any(text in item for item in items)

    VIEW = {"name": "front", "azimuth_deg": 0, "elevation_deg": 0, "center": [0, 0, 0.5], "ortho_scale": 1.2,
            "width": 440, "height": 480,
            "landmarks": [{"name": "Eye", "object": "EyeMinus", "anchor": "center"},
                          {"name": "BodyLeft", "object": "Body", "anchor": "left"}]}

    def case_clean_and_measured():
        build()
        calls = []
        real = audit_asset.reimport_glb
        audit_asset.reimport_glb = lambda path: calls.append(path) or real(path)
        try:
            result = run({"views": [VIEW], "required_objects": ["Body", "EyeMinus"]}, export(), "clean")
        finally:
            audit_asset.reimport_glb = real
        assert result["errors"] == [], result["errors"]
        assert len(calls) == 1, f"the GLB was imported {len(calls)} times"
        front = result["measured"]["front"]
        # 1.2 m over 480 px: x = 220 + -0.1 / 0.0025, y = 240 - 0.1 / 0.0025
        assert np.allclose(front["landmarks"]["Eye"], [180, 200], atol=1.0), front
        assert abs(front["landmarks"]["BodyLeft"][0] - 100) < 1.5, front
        assert os.path.isabs(front["mask"]) and os.path.getsize(front["mask"]) > 0
        assert result["views"]["front"]["pixels"] > 20000
        assert "visible_parts" not in front and not os.path.exists(os.path.join(WORK, "clean", "visible_parts"))

    def case_open_boundary():
        build(open_cape=True)
        glb = export()
        assert has(run({}, glb, "open0")["errors"], "Cape: 4 open boundary edges"), "undeclared open edges passed"
        assert run({"open_parts": ["Cape"]}, glb, "open1")["errors"] == []
        declared = run({"open_parts": ["Body", "Cape"]}, glb, "open2")
        assert has(declared["warnings"], "open_parts names Body"), declared["warnings"]
        assert has(run({"open_parts": ["Nope"]}, glb, "open3")["errors"], "open_parts names Nope")

    def case_glb_must_match_scene():
        build()
        glb = export()
        build(open_cape=True)
        errors = run({"open_parts": ["Cape"]}, glb, "mismatch")["errors"]
        assert has(errors, "object Cape is not in the GLB"), errors

    def case_unreadable_glb_measures_nothing():
        build()
        good = export()
        with open(good, "rb") as file:
            bad = os.path.join(WORK, "bad.glb")
            with open(bad, "wb") as out:
                out.write(file.read(300))
        result = run({"views": [VIEW]}, bad, "bad")
        assert has(result["errors"], "glb: cannot be re-imported"), result["errors"]
        assert result["measured"] == {} and "views" not in result
        assert not os.path.exists(os.path.join(WORK, "bad", "masks"))
        assert "Body" in bpy.data.objects and "EyeMinus" in bpy.data.objects  # names restored, import removed

    def case_empty_and_missing():
        build()
        glb = export()
        assert has(run({"required_objects": ["Nope"]}, glb, "req")["errors"], "required object Nope")
        assert has(inspect({"collection": "Nope"}, glb, os.path.join(WORK, "nocol"))["errors"], "does not exist")
        for obj in list(bpy.data.collections["Asset"].objects):
            bpy.data.objects.remove(obj)
        assert has(run({}, glb, "empty")["errors"], "holds no mesh object")

    def case_non_mesh_geometry_is_an_error():
        build(curve=True)
        errors = run({}, export(), "curve")["errors"]
        assert has(errors, "geometry that no check covers (not a mesh): Rope"), errors

    def case_outline_shell():
        build(outline=True)
        glb = export()
        named = run({"outline_parts": ["Outline"]}, glb, "outline0")
        assert named["errors"] == [], named["errors"]
        assert has(named["warnings"], "Outline: 1 closed parts with normals pointing inward (outline_parts:")
        assert has(run({}, glb, "outline1")["errors"], "Outline: 1 closed parts with normals pointing inward")
        build(flip=("Body",))  # an inverted body is not an outline
        assert has(run({"outline_parts": ["EyePlus"]}, export(), "outline2")["errors"], "Body: 1 closed parts")
        build(open_cape=True)
        errors = run({"outline_parts": ["Cape"]}, export(), "outline3")["errors"]
        assert has(errors, "Cape: 4 open boundary edges"), errors  # an open shell is no outline shell

    def case_skinned_glb_has_only_exported_geometry():
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from test_pose_checks import build_rig, fresh

        fresh()
        build_rig()
        path = os.path.join(WORK, "skin.glb")
        bpy.ops.export_scene.gltf(filepath=path, export_format="GLB")
        assert audit_asset.glb_summary(path)["skins"] == 1
        imported = audit_asset.reimport_glb(path)
        assert set(imported) == {"Body"}, list(imported)

    def case_skipped_geometry_checks_fail():
        build()
        glb = export()
        limit = inspect_delivery_module.MAX_TRIS
        try:
            inspect_delivery_module.MAX_TRIS = 100
            report = run({}, glb, "skipped")
        finally:
            inspect_delivery_module.MAX_TRIS = limit
        assert has(report["errors"], "checks were skipped"), report["errors"]

    def case_poses():
        build(animate=True)
        glb = export()
        good = {"extremes": [{"name": "eye", "frame": 10, "must_move": ["EyeMinus"]}]}
        assert run({"poses": good}, glb, "pose0")["errors"] == []
        bad = {"extremes": [{"name": "eye", "frame": 10, "must_move": ["Body"]}]}
        assert has(run({"poses": bad}, glb, "pose1")["errors"], "pose: "), "a part that never moves passed"

    def build_vis(shell=None, alpha=(), cull=("Body", "Eye", "Tail", "Peek")):
        """Body with an eye on its front, a Tail behind it and a Peek that sticks out half behind its right side.
        shell: None, 'culled' (inverted outline shell, single-sided) or 'double' (the same, double-sided)."""
        bpy.ops.wm.read_factory_settings(use_empty=True)
        col = bpy.data.collections.new("Asset")
        bpy.context.scene.collection.children.link(col)

        def add(name, loc, radius, culled, blend=False):
            bpy.ops.mesh.primitive_uv_sphere_add(location=loc, radius=radius, segments=48, ring_count=24)
            obj = bpy.context.active_object
            obj.name = name
            mat = bpy.data.materials.new(name + "Mat")
            mat.use_backface_culling = culled
            if blend:
                mat.use_nodes = True
                mat.surface_render_method = "BLENDED"
                mat.node_tree.nodes["Principled BSDF"].inputs["Alpha"].default_value = 0.5
            obj.data.materials.append(mat)
            for owner in obj.users_collection:
                owner.objects.unlink(obj)
            col.objects.link(obj)
            return obj

        add("Body", (0, 0, 0.5), 0.3, "Body" in cull, "Body" in alpha)
        add("Eye", (-0.1, -0.27, 0.6), 0.04, "Eye" in cull, "Eye" in alpha)
        add("Tail", (0, 0.28, 0.5), 0.05, "Tail" in cull, "Tail" in alpha)
        add("Peek", (0.3, 0.1, 0.5), 0.1, "Peek" in cull, "Peek" in alpha)
        if shell:
            outline = add("Outline", (0, 0, 0.5), 0.31, shell == "culled")
            bm = bmesh.new()
            bm.from_mesh(outline.data)
            bmesh.ops.reverse_faces(bm, faces=bm.faces[:])
            bm.to_mesh(outline.data)
            bm.free()
        return col

    def read_png_rgb(path):
        with open(path, "rb") as file:
            data = file.read()
        assert data[:8] == b"\x89PNG\r\n\x1a\n"
        width, height = struct.unpack(">II", data[16:24])
        pos, idat = 8, b""
        while pos < len(data):
            size, kind = struct.unpack(">I4s", data[pos:pos + 8])
            if kind == b"IDAT":
                idat += data[pos + 8:pos + 8 + size]
            pos += 12 + size
        raw = np.frombuffer(zlib.decompress(idat), np.uint8).reshape(height, 1 + width * 3)
        assert not raw[:, 0].any()  # filter 0 on every row
        return raw[:, 1:].reshape(height, width, 3)

    def parts_spec(*names):
        return [{"object": name, "area_px": [0, 440 * 480]} for name in names]

    FRONT = {k: v for k, v in VIEW.items() if k != "landmarks"}
    BACK = {**FRONT, "name": "back", "azimuth_deg": 180}

    def case_visible_parts_are_depth_correct():
        build_vis()
        calls = []
        real = audit_asset.reimport_glb
        audit_asset.reimport_glb = lambda path: calls.append(path) or real(path)
        try:
            names = ("Body", "Eye", "Tail", "Peek")
            result = run({"views": [{**FRONT, "visible_parts": parts_spec(*names)},
                                    {**BACK, "visible_parts": parts_spec(*names)}]}, export("vis"), "vis")
        finally:
            audit_asset.reimport_glb = real
        assert result["errors"] == [], result["errors"]
        assert len(calls) == 1, f"the GLB was imported {len(calls)} times"
        front = result["measured"]["front"]["visible_parts"]
        back = result["measured"]["back"]["visible_parts"]
        assert set(front) == set(back) == {"Body", "Eye", "Tail", "Peek"}
        assert all(type(v) is int for numbers in front.values() for v in numbers.values()), front
        # 0.0025 m per pixel: the body disc has a radius of 120 px; the eye cap in front of it is about 32 px wide
        assert 40000 < front["Body"]["area_px"] < 45300 and abs(front["Body"]["width_px"] - 240) <= 2, front["Body"]
        assert 24 <= front["Eye"]["width_px"] <= 34 and 24 <= front["Eye"]["height_px"] <= 34 and front["Eye"]["area_px"] > 400, front["Eye"]
        # the tail lies wholly behind the body: its projection is inside the body disc, but nothing of it shows
        assert front["Tail"] == {"area_px": 0, "width_px": 0, "height_px": 0}, front["Tail"]
        # the peek (radius 40 px) shows only where it leaves the body disc
        assert 0.3 * 5027 < front["Peek"]["area_px"] < 0.75 * 5027, front["Peek"]
        assert front["Peek"]["width_px"] < 60 and 78 <= front["Peek"]["height_px"] <= 82, front["Peek"]
        # from behind the roles swap: the body hides the eye, the tail is in front and shows whole
        assert back["Eye"] == {"area_px": 0, "width_px": 0, "height_px": 0}, back["Eye"]
        assert 1100 < back["Tail"]["area_px"] < 1300 and abs(back["Tail"]["width_px"] - 40) <= 2, back["Tail"]
        assert back["Peek"]["area_px"] > front["Peek"]["area_px"] + 1000, back["Peek"]  # the body covers less of it from behind
        evidence = result["views"]["front"]["visible_parts"]
        image = read_png_rgb(evidence["image"])
        assert image.shape == (480, 440, 3)
        for name in ("Body", "Eye", "Peek"):
            color = np.array(evidence["parts"][name]["color"], np.uint8)
            assert (image == color).all(axis=2).sum() == evidence["parts"][name]["area_px"] == front[name]["area_px"], name
        assert evidence["parts"]["Tail"]["area_px"] == 0 and not image[0, 0].any()

    def case_visible_parts_missing_object_is_not_zero():
        build_vis()
        view = {**FRONT, "visible_parts": parts_spec("Body", "Ghost")}
        result = run({"views": [view]}, export("ghost"), "ghost")
        assert has(result["errors"], "visible_parts: object Ghost has no measured mesh"), result["errors"]
        assert list(result["measured"]["front"]["visible_parts"]) == ["Body"]
        plain = run({"views": [FRONT]}, export("ghost"), "plain")
        assert plain["errors"] == [] and "visible_parts" not in plain["measured"]["front"], plain
        assert not os.path.exists(os.path.join(WORK, "plain", "visible_parts"))

    def case_visible_parts_single_and_double_sided_shells():
        view = {**FRONT, "visible_parts": parts_spec("Body", "Outline")}
        build_vis(shell="culled")  # a game outline shell: its near side is culled, the far inside shows as a rim
        culled = run({"views": [view], "outline_parts": ["Outline"]}, export("shell1"), "shell1")
        assert culled["errors"] == [], culled["errors"]
        rim = culled["measured"]["front"]["visible_parts"]
        assert rim["Body"]["area_px"] > 40000, rim
        assert 0 < rim["Outline"]["area_px"] < 0.2 * rim["Body"]["area_px"] and abs(rim["Outline"]["width_px"] - 248) <= 2, rim
        build_vis(shell="double")  # the same shell, drawn from both sides, hides the body behind its near side
        solid = run({"views": [view], "outline_parts": ["Outline"]}, export("shell2"), "shell2")
        both = solid["measured"]["front"]["visible_parts"]
        assert both["Body"]["area_px"] == 0 and both["Outline"]["area_px"] > 40000, both

    def case_visible_parts_refuse_non_opaque_materials():
        build_vis(alpha=("Peek",))
        glb = export("alpha")
        assert has(audit_asset.non_opaque_nodes(glb)["Peek"], "alphaMode BLEND"), audit_asset.non_opaque_nodes(glb)
        names = ("Body", "Peek")
        measured_one = run({"views": [{**FRONT, "visible_parts": parts_spec(*names)}]}, glb, "alpha1")
        assert has(measured_one["errors"], "Peek uses material 'PeekMat' (alphaMode BLEND); its visible area cannot be measured"), measured_one["errors"]
        assert measured_one["measured"]["front"]["visible_parts"] == {}
        # a transparent part that does not show in front of anything does not matter, one that shows does
        build_vis(alpha=("Tail",))
        glb = export("alpha2")
        hidden = run({"views": [{**FRONT, "visible_parts": parts_spec("Body")}]}, glb, "alpha2")
        assert hidden["errors"] == [], hidden["errors"]
        shown = run({"views": [{**BACK, "visible_parts": parts_spec("Body")}]}, glb, "alpha3")
        assert has(shown["errors"], "Tail uses material 'TailMat' (alphaMode BLEND) and shows in front"), shown["errors"]
        assert shown["measured"]["back"]["visible_parts"] == {}

    def case_visible_parts_negative_scale_keeps_front_faces():
        # a mirrored single-sided eye in front of the body keeps its front side (glTF reverses the winding of a
        # negative-determinant transform); with the wrong side it would be culled and its far inside hidden by the body
        build_vis()
        bpy.data.objects["Eye"].scale.x = -1
        result = run({"views": [{**FRONT, "visible_parts": parts_spec("Eye")}]}, export("mirror"), "mirror")
        assert all(text.startswith("qa: Eye:") and "scale" in text for text in result["errors"]), result["errors"]  # qa objects to it, not the render
        eye = result["measured"]["front"]["visible_parts"]["Eye"]
        assert 24 <= eye["width_px"] <= 34 and eye["area_px"] > 400, eye

    def read_png(path):
        """(height, width, 3) for an RGB png, (height, width) for a grayscale one; filter 0 rows only."""
        with open(path, "rb") as file:
            data = file.read()
        assert data[:8] == b"\x89PNG\r\n\x1a\n"
        width, height = struct.unpack(">II", data[16:24])
        kind = data[25]
        assert kind in (0, 2) and data[24] == 8, (kind, data[24])
        pos, idat = 8, b""
        while pos < len(data):
            size, tag = struct.unpack(">I4s", data[pos:pos + 8])
            if tag == b"IDAT":
                idat += data[pos + 8:pos + 8 + size]
            pos += 12 + size
        step = 3 if kind == 2 else 1
        raw = np.frombuffer(zlib.decompress(idat), np.uint8).reshape(height, 1 + width * step)
        assert not raw[:, 0].any()
        body = raw[:, 1:]
        return body.reshape(height, width, 3) if kind == 2 else body

    def region(name, objects, view="front"):
        return {"name": name, "view": view, "structure": "s", "objects": objects, "image": "i.png",
                "mask": "m.png", "crop": [0, 0, 10, 10]}

    def detail_spec(regions, **more):
        return {"views": [FRONT], "detail_review": {"regions": regions}, **more}

    def only_detail(items):
        return [item for item in items if item.startswith("detail_review")]

    def case_detail_clay_masks_and_extra_views():
        build_vis()
        names = ("Body", "Eye", "Tail")
        spec = detail_spec([region("body", ["Body"]), region("eye", ["Eye"]), region("tail", ["Tail"])])
        spec["views"] = [{**FRONT, "visible_parts": parts_spec(*names)}]
        result = run(spec, export("det"), "det")
        assert result["errors"] == [], result["errors"]
        detail = result["detail"]
        assert set(detail) == {"views", "extra", "regions"} and set(detail["views"]) == {"front"}, detail
        assert set(detail["extra"]) == {*(f"mid_{i}" for i in range(8)), "above", "below"}
        assert set(detail["regions"]) == {"body", "eye", "tail"}
        root = os.path.join(WORK, "det", "detail")
        paths = [detail["views"]["front"]["clay"], *(v["clay"] for v in detail["extra"].values()),
                 *(v["mask"] for v in detail["regions"].values())]
        assert all(os.path.isabs(p) and p.startswith(root + os.sep) for p in paths), paths
        for path in paths[:-3]:
            assert read_png(path).shape == (480, 440), path
        for path in paths[-3:]:
            assert read_png(path).shape == (480, 440), path
        # the camera of views[0] turned around: eight middle azimuths at elevation 0, then above and below
        for i in range(8):
            extra = detail["extra"][f"mid_{i}"]
            assert extra["azimuth_deg"] == 22.5 + 45 * i and extra["elevation_deg"] == 0, extra
        assert detail["extra"]["above"]["azimuth_deg"] == detail["extra"]["below"]["azimuth_deg"] == 0
        assert (detail["extra"]["above"]["elevation_deg"], detail["extra"]["below"]["elevation_deg"]) == (45, -45)
        for extra in detail["extra"].values():
            assert set(extra["areas"]) == set(names) and all(type(v) is int for v in extra["areas"].values()), extra
        assert detail["extra"]["mid_3"]["areas"]["Tail"] > 300 and detail["extra"]["mid_3"]["areas"]["Eye"] == 0
        assert detail["extra"]["mid_0"]["areas"]["Eye"] > 300
        # clay: grey, no colour, a background apart from the surface, and a shaded sphere instead of a flat silhouette
        grey = read_png(detail["views"]["front"]["clay"])
        body = read_png(detail["regions"]["body"]["mask"]) == 255
        assert not grey[0, 0] and grey[body].min() >= detail_render.SURFACE_MIN, (grey[0, 0], grey[body].min())
        assert len(np.unique(grey[body])) > 40, len(np.unique(grey[body]))
        eye = read_png(detail["regions"]["eye"]["mask"]) == 255
        rows, cols = np.mgrid[0:480, 0:440]
        upper_left = body & ~eye & (rows < 200) & (cols < 180)  # the key light comes from the upper left
        lower_right = body & ~eye & (rows > 280) & (cols > 260)
        assert upper_left.sum() > 2000 and lower_right.sum() > 2000
        assert grey[upper_left].mean() > grey[lower_right].mean() + 20, (grey[upper_left].mean(), grey[lower_right].mean())
        # masks are the visible pixels of visible_parts; a part wholly behind the body has an empty mask and only a warning
        front = result["measured"]["front"]["visible_parts"]
        for key, name in (("body", "Body"), ("eye", "Eye")):
            assert int((read_png(detail["regions"][key]["mask"]) == 255).sum()) == front[name]["area_px"], key
        assert not (read_png(detail["regions"]["tail"]["mask"]) == 255).any()
        assert has(result["warnings"], "detail_review region tail: no object of it is visible in view front"), result["warnings"]
        assert not has(result["warnings"], "region body") and not has(result["warnings"], "region eye")
        assert set(read_png(detail["regions"]["eye"]["mask"]).ravel().tolist()) == {0, 255}

    def case_detail_leaves_outline_parts_out():
        build_vis(shell="double")  # a double-sided inverted shell would hide the body behind its near side
        spec = detail_spec([region("body", ["Body"])], outline_parts=["Outline"])
        result = run(spec, export("dol"), "dol")
        assert only_detail(result["errors"]) == [], result["errors"]
        body = read_png(result["detail"]["regions"]["body"]["mask"]) == 255
        assert body.sum() > 40000, body.sum()
        shaded = read_png(result["detail"]["views"]["front"]["clay"])
        extra = read_png(result["detail"]["extra"]["mid_2"]["clay"])
        assert "Outline" not in result["detail"]["extra"]["mid_2"]["areas"]
        build_vis()  # the same asset without any shell renders the same pixels
        plain = run(detail_spec([region("body", ["Body"])]), export("dnoshell"), "dnoshell")
        assert (read_png(plain["detail"]["views"]["front"]["clay"]) == shaded).all()
        assert (read_png(plain["detail"]["extra"]["mid_2"]["clay"]) == extra).all()
        build_vis(shell="double")  # without outline_parts the shell is a real mesh that covers the body
        hidden = run(detail_spec([region("body", ["Body"])]), export("dol2"), "dol2")
        assert not (read_png(hidden["detail"]["regions"]["body"]["mask"]) == 255).any()
        assert has(hidden["warnings"], "detail_review region body: no object of it is visible"), hidden["warnings"]

    def case_detail_missing_region_objects_are_errors():
        build_vis(shell="double")
        spec = detail_spec([region("body", ["Body"]), region("ghost", ["Body", "Ghost"]), region("rim", ["Outline"]),
                            region("side", ["Body"], view="side")], outline_parts=["Outline"])
        result = run(spec, export("dghost"), "dghost")
        assert has(result["errors"], "detail_review region ghost: object Ghost has no measured mesh in the GLB"), result["errors"]
        assert has(result["errors"], "detail_review region rim: object Outline is an outline part, not a real mesh"), result["errors"]
        assert has(result["errors"], "detail_review region side: view side is not in spec.views"), result["errors"]
        assert list(result["detail"]["regions"]) == ["body"], result["detail"]
        assert all("Ghost" not in e["areas"] for e in result["detail"]["extra"].values())
        assert not has(only_detail(result["errors"]), "region body")

    def case_detail_refuses_non_opaque_and_empty_renders():
        build_vis(alpha=("Peek",))
        glb = export("dalpha")
        named = run(detail_spec([region("peek", ["Peek"])]), glb, "dalpha1")
        assert has(named["errors"], "detail_review: Peek uses material 'PeekMat' (alphaMode BLEND); its visible area cannot be measured"), named["errors"]
        assert "detail" not in named and not os.path.exists(os.path.join(WORK, "dalpha1", "detail"))
        front = run(detail_spec([region("body", ["Body"])]), glb, "dalpha2")  # the peek shows beside the body
        assert has(front["errors"], "Peek uses material 'PeekMat' (alphaMode BLEND) and shows in front"), front["errors"]
        assert "detail" not in front and not os.path.exists(os.path.join(WORK, "dalpha2", "detail"))  # nothing staged is left
        build_vis(alpha=("Tail",))  # hidden in the front view, but it shows in the middle views from behind
        behind = run(detail_spec([region("body", ["Body"])]), export("dalpha3"), "dalpha3")
        assert has(behind["errors"], "Tail uses material 'TailMat' (alphaMode BLEND) and shows in front"), behind["errors"]
        assert "detail" not in behind and not os.path.exists(os.path.join(WORK, "dalpha3", "detail"))  # nothing staged is left
        build_vis()
        off = {**FRONT, "center": [10, 0, 0.5]}  # nothing of the asset is inside the frame
        empty = run({"views": [off], "detail_review": {"regions": [region("body", ["Body"])]}}, export("dempty"), "dempty")
        assert has(empty["errors"], "detail_review: the clay render of view front is empty"), empty["errors"]
        assert "detail" not in empty and not os.path.exists(os.path.join(WORK, "dempty", "detail"))
        nothing = run({"detail_review": {"regions": [region("body", ["Body"])]}}, export("dempty"), "dnoview")
        assert has(nothing["errors"], "detail_review: needs spec.views"), nothing["errors"]

    def case_detail_nonfinite_vertices_measure_nothing():
        view = {**FRONT, "center": [0, 0, 0.5]}
        verts = np.array([[0, 0, 0], [1, 0, 0], [np.nan, 0, 1]], float)
        geometry = {"Body": (verts, np.array([[0, 1, 2]]))}
        errors, warnings = [], []
        found = detail_render.render_detail(geometry, {}, {"views": [view], "detail_review": {"regions": [region("a", ["Body"])]}},
                                            os.path.join(WORK, "nan"), errors, warnings)
        assert found is None and has(errors, "non-finite"), errors
        assert not os.path.exists(os.path.join(WORK, "nan"))

    def case_render_buffers_match_render_ids_and_give_normals():
        view = {"azimuth_deg": 0, "elevation_deg": 0, "center": [0.5, 0, 0.5], "ortho_scale": 2.0, "width": 100, "height": 100}
        flat = (np.array([[0, 0, 0], [1, 0, 0], [0, 0, 1]], float), np.array([[0, 1, 2]]), None)  # counter-clockwise from -Y
        tilt = (np.array([[0, 0, 0], [1, 0, 0], [0, -1, 1]], float), np.array([[0, 1, 2]]), None)  # its top leans to the camera
        for parts, expected in (([flat], (0, 0, 1)), ([tilt], (0, -2 ** -0.5, 2 ** -0.5))):
            ids, depth, normal = visibility.render_buffers(parts, view)
            assert (ids == visibility.render_ids(parts, view)).all() and ids.any()
            shown = ids > 0
            assert np.allclose(normal[shown], expected, atol=1e-6) and not normal[~shown].any()
            assert np.isfinite(depth[shown]).all() and np.isneginf(depth[~shown]).all()
        # winding: culled when single-sided and seen from behind, otherwise drawn and turned towards the camera
        reverse = (flat[0], flat[1][:, ::-1], np.array([True]))
        assert not visibility.render_buffers([reverse], view)[0].any()
        ids, _depth, normal = visibility.render_buffers([(flat[0], flat[1][:, ::-1], np.array([False]))], view)
        assert ids.any() and np.allclose(normal[ids > 0], (0, 0, 1), atol=1e-6)
        # the nearer of two overlapping triangles owns the pixel and its normal
        far = (np.array([[-1, 1, -1], [3, 1, -1], [-1, 1, 3]], float), np.array([[0, 1, 2]]), None)
        ids, _depth, normal = visibility.render_buffers([far, tilt], view)
        assert (ids == 2).any() and np.allclose(normal[ids == 2], (0, -2 ** -0.5, 2 ** -0.5), atol=1e-6)
        assert np.allclose(normal[ids == 1], (0, 0, 1), atol=1e-6)
        # a mesh that misses the frame, and no triangle at all
        ids, depth, normal = visibility.render_buffers([(flat[0] + [50, 0, 0], flat[1], None)], view)
        assert not ids.any() and not normal.any() and np.isneginf(depth).all()
        assert not visibility.render_buffers([(flat[0], np.zeros((0, 3), int), None)], view)[0].any()

    def case_clay_shading_edge_cases():
        view = {"azimuth_deg": 0, "elevation_deg": 0, "center": [0.5, 0, 0.5], "ortho_scale": 2.0, "width": 100, "height": 100}
        # an empty frame is all background
        ids, depth, normal = visibility.render_buffers([], view)
        assert not detail_render.shade(ids, depth, normal, view).any()
        # a wall of a nearer plate next to a farther one: the far surface next to the step is darker than away from it
        far = (np.array([[-1, 1, -1], [3, 1, -1], [3, 1, 3], [-1, 1, 3]], float), np.array([[0, 1, 2], [0, 2, 3]]), None)
        near = (np.array([[0, -1, 0], [1, -1, 0], [1, -1, 1], [0, -1, 1]], float), np.array([[0, 1, 2], [0, 2, 3]]), None)
        ids, depth, normal = visibility.render_buffers([far, near], view)
        image = detail_render.shade(ids, depth, normal, view)
        assert image.shape == (100, 100) and image.dtype == np.uint8
        assert (image[ids > 0] >= detail_render.SURFACE_MIN).all() and not image[ids == 0].any()
        plate_row = ids[50] == 2  # the near plate, 50 px wide, in the middle of the row
        assert plate_row.sum() == 50, plate_row.sum()
        beside, away = image[50, 24], image[50, 5]  # far pixels one px outside the plate, and in the open
        assert ids[50, 24] == 1 and ids[50, 5] == 1 and beside < away, (beside, away)
        # one pixel wide image and tiny frames do not break the box filter
        tiny = {**view, "width": 1, "height": 1, "ortho_scale": 4.0}
        ids, depth, normal = visibility.render_buffers([far], tiny)
        assert detail_render.shade(ids, depth, normal, tiny).shape == (1, 1)

    def case_extra_views_follow_the_first_camera():
        base = {"name": "v", "azimuth_deg": 350, "elevation_deg": 20, "center": [1, 2, 3], "ortho_scale": 4.5, "width": 64, "height": 32}
        views = dict(detail_render.extra_views(base))
        assert list(views) == [*(f"mid_{i}" for i in range(8)), "above", "below"]
        assert views["mid_0"]["azimuth_deg"] == 372.5 and views["mid_7"]["azimuth_deg"] == 350 + 22.5 + 315
        assert all(views[f"mid_{i}"]["elevation_deg"] == 0 for i in range(8))
        assert (views["above"]["azimuth_deg"], views["above"]["elevation_deg"]) == (350, 45)
        assert (views["below"]["azimuth_deg"], views["below"]["elevation_deg"]) == (350, -45)
        assert all(v[k] == base[k] for v in views.values() for k in ("center", "ortho_scale", "width", "height"))

    def case_bad_specs_raise():
        for index, change in enumerate(({"views": [{**VIEW, "name": "a b"}]}, {"views": [VIEW, {**VIEW, "name": "FRONT"}]},
                                        {"views": []}, {"open_parts": ["A"], "outline_parts": ["A"]},
                                        {"views": [{k: v for k, v in VIEW.items() if k != "width"}]},
                                        *({"views": [{**VIEW, "visible_parts": bad}]} for bad in (
                                            [], {}, [{"object": "Body"}], [{"object": "Body", "area_px": [5, 1]}],
                                            [{"object": "Body", "area_px": [-1, 1]}], [{"object": "Body", "area_px": [0.5, 1]}],
                                            [{"object": "Body", "area_px": [0, 1, 2]}], [{"object": "Body", "area_px": [True, 1]}],
                                            [{"object": "Body", "area_px": [0, 1], "pixels": 3}], [{"area_px": [0, 1]}],
                                            [{"object": "Body", "area_px": [0, 1]}, {"object": "Body", "width_px": [0, 1]}],
                                            [{"object": "Body", "area_px": [0, 440 * 480 + 1]}], [{"object": "Body", "width_px": [0, 441]}],
                                            [{"object": "Body", "height_px": [0, 481]}])))):
            path = os.path.join(WORK, f"spec{index}.json")
            with open(path, "w") as file:
                json.dump({"collection": "Asset", **change}, file)
            try:
                inspect_delivery_module._read_spec(path)
            except ValueError:
                continue
            raise AssertionError(f"spec {change} was accepted")

    for case in [v for k, v in sorted(globals().items()) if k.startswith("case_")]:
        case()
        print("ok", case.__name__)
    shutil.rmtree(WORK, ignore_errors=True)
    print("INSPECT CASES PASSED")
