"""Synthetic, on-disk repair tests. Run with python -m unittest tests/test_repair_mesh.py."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "role-skills" / "model-delivery-checks" / "scripts"
SCRIPT = SCRIPTS / "repair_mesh.py"

try:
    import bpy
except ImportError:
    bpy = None


@unittest.skipUnless(shutil.which("blender"), "blender is not installed")
class MeshRepair(unittest.TestCase):
    def blender(self, script, *arguments, source=None, expected=0):
        command = ["blender", "-b", "--factory-startup", "--disable-autoexec", "-t", "2"]
        if source:
            command.append(source)
        result = subprocess.run([*command, "--python-exit-code", "1", "-P", script, "--", *arguments],
                                text=True, capture_output=True, timeout=90)
        log = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, log[-3500:])
        return log

    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="repair-mesh-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.blend = self.root / "source.blend"
        self.glb = self.root / "output.glb"
        self.failure = self.root / "failure.json"
        lock = self.root / "lock.json"
        lock.write_text(json.dumps({"spec": {"collection": "Asset"}}))
        self.failure.write_text(json.dumps({
            "lock": str(lock), "errors": ["reference: eye is hidden"],
            "inspection": {"qa": {"objects": {
                "Outline": {"uv_maps": 0, "loose_verts": 0},
                "Panel": {"uv_maps": 0, "loose_verts": 1},  # UV finding is stale
                "Helper": {"uv_maps": 0, "loose_verts": 1},  # not part of Asset
            }}},
        }))

    def test_repairs_only_current_findings_and_round_trips(self):
        self.blender(__file__, "build", self.root)
        self.blender(SCRIPT, self.failure, self.blend, self.glb, source=self.blend)
        self.blender(__file__, "verify", self.root, source=self.blend)
        before = self.blend.read_bytes(), self.glb.read_bytes()
        self.blender(SCRIPT, self.failure, self.blend, self.glb, source=self.blend)
        self.assertEqual(before, (self.blend.read_bytes(), self.glb.read_bytes()))

    def test_refusal_preserves_both_files_and_exits_one(self):
        self.blender(__file__, "unsafe", self.root)
        before = self.blend.read_bytes(), self.glb.read_bytes()
        log = self.blender(SCRIPT, self.failure, self.blend, self.glb, source=self.blend, expected=1)
        self.assertIn("Outline: refusing automatic repair: shape keys", log)
        self.assertEqual(before, (self.blend.read_bytes(), self.glb.read_bytes()))


if bpy is not None:
    import bmesh
    import numpy as np

    sys.dont_write_bytecode = True
    sys.path.insert(0, str(SCRIPTS))
    import repair_mesh
    import qa_check

    UV = [(0.125, 0.25), (0.875, 0.25), (0.875, 0.75), (0.125, 0.75)]
    POINTS = [(-1, -1, 0), (1, -1, 0), (1, 1, 0), (-1, 1, 0)]

    def build(root, unsafe):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        scene = bpy.context.scene.collection
        asset = bpy.data.collections.new("Asset")
        scene.children.link(asset)
        child = bpy.data.collections.new("Shells")
        asset.children.link(child)
        # An inverted closed shell in a nested collection, at a non-zero location.
        bpy.ops.mesh.primitive_uv_sphere_add(calc_uvs=False, location=(2, 1, 3), radius=0.25)
        shell = bpy.context.object
        shell.name = "Outline"
        scene.objects.unlink(shell)
        child.objects.link(shell)
        shell.data.flip_normals()
        shell.data.materials.append(bpy.data.materials.new("Ink"))
        if unsafe:
            shell.shape_key_add(name="Basis")
        # A one-sided textured face. Vertex 0 is isolated, but the loose edge must survive.
        mesh = bpy.data.meshes.new("Card")
        mesh.from_pydata([(6, 6, 6), *POINTS, (0, 0, 0), (1.5, 0, 0)], [(5, 6)], [(1, 2, 3, 4)])
        panel = bpy.data.objects.new("Panel", mesh)
        asset.objects.link(panel)
        for name, coords in (("Paint", UV), ("Detail", UV[::-1])):
            layer = mesh.uv_layers.new(name=name)
            for item, coord in zip(layer.uv, coords):
                item.vector = coord
        mesh.uv_layers.active_index = 0
        mesh.uv_layers[0].active_render = True
        mat = bpy.data.materials.new("Paper")
        mat.use_backface_culling = True
        mesh.materials.append(mat)
        tree = mat.node_tree
        node = tree.nodes.new("ShaderNodeTexImage")
        node.image = bpy.data.images.new("Print", 4, 4)
        node.image.generated_color = (1, 0, 0, 1)
        node.image.pack()
        shader = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
        tree.links.new(node.outputs["Color"], shader.inputs["Base Color"])
        for name, owner in (("Helper", scene), ("NotReported", asset)):
            data = bpy.data.meshes.new(name)
            data.from_pydata(POINTS, [], [(0, 1, 2, 3)])
            obj = bpy.data.objects.new(name, data)
            obj.location.z = -1
            owner.objects.link(obj)
        bpy.ops.wm.save_as_mainfile(filepath=str(root / "source.blend"))
        bpy.ops.export_scene.gltf(filepath=str(root / "output.glb"), export_format="GLB")

    def verify(root):
        objects = bpy.data.objects
        mesh = objects["Panel"].data
        assert mesh.name == "Card" and len(mesh.vertices) == 6 and len(mesh.edges) == 5
        assert [tuple(mesh.vertices[i].co) for i in mesh.polygons[0].vertices] == POINTS
        assert [layer.name for layer in mesh.uv_layers] == ["Paint", "Detail"]
        assert mesh.uv_layers.active.name == "Paint" and mesh.uv_layers[0].active_render
        for layer, expected in zip(mesh.uv_layers, (UV, UV[::-1])):
            assert [tuple(item.vector) for item in layer.uv] == expected
        assert mesh.materials[0].name == "Paper" and mesh.materials[0].use_backface_culling
        assert not objects["Helper"].data.uv_layers and not objects["NotReported"].data.uv_layers
        metrics = qa_check.run(objects=["Panel", "Outline"], profile="game")["objects"]
        assert metrics["Panel"]["wire_edges"] == 1 and not metrics["Panel"]["loose_verts"]
        shell = metrics["Outline"]
        assert shell["inside_out_islands"] == 1 and shell["uv_maps"] == 1
        assert not shell["uv_zero_area_faces"] and not shell["uv_overlap_pct"] and not shell["uv_oob_pct"]
        # Check that the planner also rejects a skin, a UV-dependent material and library data.
        obj = objects["NotReported"]
        collection = bpy.data.collections["Asset"]
        findings = {obj.name: {"uv_maps": 0}}
        armature = obj.modifiers.new("Skin", "ARMATURE")
        obj.vertex_groups.new(name="Weights")
        with unittest.TestCase().assertRaisesRegex(ValueError, "skin"):
            repair_mesh._plan(collection, findings)
        obj.modifiers.remove(armature)
        obj.vertex_groups.clear()
        obj.data.materials.append(mesh.materials[0])
        with unittest.TestCase().assertRaisesRegex(ValueError, "texture"):
            repair_mesh._plan(collection, findings)
        path = str(root / "library.blend")
        bpy.data.libraries.write(path, {obj.data})
        with bpy.data.libraries.load(path, link=True) as (source, linked):
            linked.meshes = source.meshes
        obj.data = linked.meshes[0]
        with unittest.TestCase().assertRaisesRegex(ValueError, "linked data"):
            repair_mesh._plan(collection, findings)
        bpy.ops.wm.read_factory_settings(use_empty=True)
        assert bpy.ops.import_scene.gltf(filepath=str(root / "output.glb")) == {"FINISHED"}
        assert {o.name for o in bpy.data.objects if o.type == "MESH"} == {"Outline", "Panel", "NotReported"}
        obj = bpy.data.objects["Outline"]
        assert np.allclose(obj.location, (2, 1, 3)) and np.allclose(obj.dimensions, (0.5, 0.5, 0.5))
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        assert bm.calc_volume(signed=True) < 0
        bm.free()
        assert obj.data.uv_layers and max(item.vector.x for item in obj.data.uv_layers[0].uv) > 0.5
        panel = bpy.data.objects["Panel"].data
        assert any(edge.is_loose for edge in panel.edges)
        assert len(panel.uv_layers) == 2
        assert set(tuple(item.vector) for item in panel.uv_layers[0].uv) == set(UV)
        material = panel.materials[0]
        assert material.name == "Paper" and material.use_backface_culling
        assert any(n.type == "TEX_IMAGE" and n.image for n in material.node_tree.nodes)
        # Force the second rename to fail on a directory, after the BLEND rename succeeded.
        folder = root / "stage"
        folder.mkdir()
        original = root / "old.blend"
        original.write_bytes(b"original")
        staged = folder / "new.blend"
        staged.write_bytes(b"repaired")
        export = folder / "new.glb"
        export.write_bytes(b"export")
        with unittest.TestCase().assertRaises(OSError):
            repair_mesh._publish(original, folder, staged, export)
        assert original.read_bytes() == b"original"

    action, directory = sys.argv[sys.argv.index("--") + 1:]
    if action == "verify":
        verify(Path(directory))
    else:
        build(Path(directory), action == "unsafe")
