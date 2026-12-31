"""The drawing fitter recovers a known deformation and leaves the rest of the GLB alone.

Run: uv run --no-project --with numpy --with scipy --with pillow --with numba python -m unittest tests/test_fit_views.py
(the apply_field.js check also needs node).
"""

import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

SCRIPTS = Path(__file__).resolve().parents[1] / "role-skills/model-visual-review/scripts"
sys.path.insert(0, str(SCRIPTS))
import fit_views as fv

SIZE = 384
ROUNDS = "16,16,9,9"
RED, BLUE = (0.6, 0.08, 0.05, 1), (0.04, 0.08, 0.5, 1)


def ball(centre, radius, n=40):
    u, v = np.meshgrid(np.linspace(0, 2 * np.pi, n, endpoint=False), np.linspace(0, np.pi, n // 2), indexing="ij")
    normal = np.stack([np.sin(v) * np.cos(u), np.cos(v), np.sin(v) * np.sin(u)], -1).reshape(-1, 3)
    i, j = (q.ravel() for q in np.meshgrid(np.arange(n), np.arange(n // 2 - 1), indexing="ij"))
    a, b, c, d = i * (n // 2) + j, (i + 1) % n * (n // 2) + j, (i + 1) % n * (n // 2) + j + 1, i * (n // 2) + j + 1
    normals = normal / radius
    return normal * radius + centre, normals / np.linalg.norm(normals, axis=1, keepdims=True), np.vstack([np.c_[a, b, c], np.c_[a, c, d]])


def write_glb(path, objects, **extra):
    """objects: name -> list of (points, normals, faces, base colour), one primitive each; the node turns and moves them."""
    doc = dict(asset=dict(version="2.0"), scene=0, scenes=[dict(nodes=[])], nodes=[], meshes=[], materials=[], accessors=[], bufferViews=[], **extra)
    blob = b""

    def add(array, kind, component):
        nonlocal blob
        doc["bufferViews"].append(dict(buffer=0, byteOffset=len(blob), byteLength=array.nbytes))
        doc["accessors"].append(dict(bufferView=len(doc["bufferViews"]) - 1, componentType=component, count=len(array), type=kind))
        blob += array.tobytes()
        return len(doc["accessors"]) - 1

    turn, move = fv.Glb.matrix(dict(rotation=[0, 0.6, 0, 0.8])), np.array([0.1, 0.2, -0.3])
    for name, prims in objects.items():
        out = []
        for points, normals, faces, colour in prims:
            doc["materials"].append(dict(pbrMetallicRoughness=dict(baseColorFactor=colour)))
            attributes = dict(
                POSITION=add(((points - move) @ turn[:3, :3]).astype("<f4"), "VEC3", 5126), NORMAL=add((normals @ turn[:3, :3]).astype("<f4"), "VEC3", 5126)
            )
            out.append(dict(attributes=attributes, indices=add(faces.astype("<u4").ravel(), "SCALAR", 5125), material=len(doc["materials"]) - 1))
        doc["meshes"].append(dict(primitives=out))
        doc["nodes"].append(dict(name=name, mesh=len(doc["meshes"]) - 1, rotation=[0, 0.6, 0, 0.8], translation=move.tolist()))
        doc["scenes"][0]["nodes"].append(len(doc["nodes"]) - 1)
    doc["buffers"] = [dict(byteLength=len(blob))]
    head = json.dumps(doc).encode()
    head += b" " * (-len(head) % 4)
    body = struct.pack("<II", len(blob), 0x004E4942) + blob
    Path(path).write_bytes(struct.pack("<4sIIII", b"glTF", 2, 20 + len(head) + len(body), len(head), 0x4E4F534A) + head + body)


def character():
    body = ball([0, 0.8, 0], [0.5, 0.8, 0.35])
    head = ball([0, 1.8, 0.05], [0.4, 0.4, 0.4])
    nose = ball([0, 1.8, 0.5], [0.08, 0.08, 0.2], 16)
    return {"Body": [(*body, BLUE)], "Head": [(*head, RED), (*nose, BLUE)]}


def target(points):
    """What the drawings show: a wider middle, and everything leaning forward with height."""
    out = points.copy()
    out[:, 0] *= 1 + 0.12 * np.exp(-(((points[:, 1] - 0.8) / 0.4) ** 2))
    out[:, 2] += 0.05 * np.sin(points[:, 1] * 1.4)
    return out


class FitViews(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.dir = Path(temp.name)
        write_glb(cls.dir / "model.glb", character())
        write_glb(cls.dir / "truth.glb", {k: [(target(p), n, f, c) for p, n, f, c in v] for k, v in character().items()})
        cls.draw(cls.dir / "ref")
        cls.run_fit("fit")

    @classmethod
    def draw(cls, folder, clear=False):
        """Render the target as drawings of another size and position than the working grid."""
        folder.mkdir()
        glb = fv.Glb(cls.dir / "truth.glb")
        points = np.vstack([p["points"] for p in glb.parts])
        faces = np.vstack([glb.parts[0]["faces"], glb.parts[1]["faces"] + len(glb.parts[0]["points"])])
        camera = fv.Camera(points, 0.8 * 700, 700)
        for view in fv.VIEWS:
            _, owner, bary = fv.raster(camera.project(points, view), faces, 700)
            rgb = fv.Shader(glb.parts)(owner, bary, owner >= 0).astype("u1")
            page = np.full((760, 900, 4), 255, "u1")
            page[..., 3] = 0 if clear else 255
            page[30:730, 120:820, :3] = rgb
            page[30:730, 120:820, 3] = np.where(owner >= 0, 255, page[0, 0, 3])
            Image.fromarray(page).save(folder / f"{view}.png")

    @classmethod
    def run_fit(cls, out, *extra, model="model.glb", ref="ref"):
        fv.main(["--model", str(cls.dir / model), "--ref", str(cls.dir / ref), "--out", str(cls.dir / out), "--size", str(SIZE), "--rounds", ROUNDS, *extra])
        return json.loads((cls.dir / out / "report.json").read_text())

    def points(self, name):
        return [p["points"] for p in fv.Glb(self.dir / name).parts]

    def error(self, name):
        gap = np.vstack(self.points(name)) - np.vstack(self.points("truth.glb"))
        gap[:, 2] -= np.median(gap[:, 2])  # drawings do not say where depth zero is
        return np.linalg.norm(gap, axis=1).mean()

    def test_moves_the_model_onto_the_drawings(self):
        report = json.loads((self.dir / "fit/report.json").read_text())
        self.assertLess(report["before"]["mean"]["iou"], 0.96)
        self.assertGreater(report["after"]["mean"]["iou"], 0.98)
        self.assertEqual(report["moved"]["flipped_area_pct"], 0)
        self.assertEqual(report["colour_areas"], 2)
        self.assertLess(self.error("fit/fitted.glb"), 0.5 * self.error("model.glb"))

    def test_fitted_glb_changes_only_positions_and_normals(self):
        before, after = fv.Glb(self.dir / "model.glb"), fv.Glb(self.dir / "fit/fitted.glb")
        self.assertEqual(before.doc["materials"], after.doc["materials"])
        for a, b in zip(before.parts, after.parts):
            self.assertEqual(a["name"], b["name"])
            np.testing.assert_array_equal(a["faces"], b["faces"])
            normals = after.normals(b)
            faces = b["points"][b["faces"]]
            flat = np.cross(faces[:, 1] - faces[:, 0], faces[:, 2] - faces[:, 0])
            big = np.linalg.norm(flat, axis=1) > 1e-5
            agree = np.abs((fv.unit(flat[big]) * fv.unit(normals[b["faces"][big]].sum(1))).sum(1))
            self.assertGreater(agree.min(), 0.95)

    def test_locked_objects_stay_and_groups_move_apart(self):
        report = self.run_fit("locked", "--lock", "Head")
        start, end = self.points("model.glb"), self.points("locked/fitted.glb")
        np.testing.assert_allclose(start[1], end[1], atol=1e-6)
        self.assertGreater(np.abs(start[0] - end[0]).max(), 0.02)
        self.assertGreater(report["after"]["mean"]["iou"], report["before"]["mean"]["iou"])
        self.run_fit("grouped", "--group", "Hea*")
        field = json.loads((self.dir / "grouped/field.json").read_text())
        self.assertEqual(field["groups"], {"Body": "1", "Head": "0"})

    def test_check_measures_without_moving(self):
        report = self.run_fit("check", "--check")
        self.assertNotIn("after", report)
        self.assertEqual(sorted(p.name for p in (self.dir / "check").iterdir()), ["overlay.png", "report.json"])

    def test_transparent_drawings_match_opaque_ones(self):
        self.draw(self.dir / "clear", clear=True)
        clear, plain = self.run_fit("c1", "--check", ref="clear"), self.run_fit("c2", "--check")
        self.assertAlmostEqual(clear["before"]["mean"]["iou"], plain["before"]["mean"]["iou"], delta=0.004)

    def test_ignored_area_does_not_pull(self):
        marked = self.dir / "marked"
        shutil.copytree(self.dir / "ref", marked)
        with Image.open(marked / "left.png") as image:
            page = np.array(image)
        page[330:430, 560:760] = (30, 40, 180, 255)  # a drawn mark that is not part of the shape
        Image.fromarray(page).save(marked / "left.png")
        raw = self.run_fit("marked-raw", ref="marked")
        held = self.run_fit("marked-held", "--ignore", "left:540,310,780,450", ref="marked")
        self.assertEqual(raw["before"]["left"]["iou"], held["before"]["left"]["iou"])
        self.assertLess(self.error("marked-held/fitted.glb"), self.error("marked-raw/fitted.glb"))

    def test_front_only(self):
        (self.dir / "one").mkdir()
        shutil.copy(self.dir / "ref/front.png", self.dir / "one")
        self.assertGreater(self.run_fit("front", ref="one")["after"]["front"]["iou"], 0.98)

    def test_refuses_what_it_cannot_fit(self):
        write_glb(self.dir / "rigged.glb", character(), skins=[dict(joints=[0])])
        (self.dir / "sides").mkdir()
        shutil.copy(self.dir / "ref/left.png", self.dir / "sides")
        cases = (("before rigging", [], dict(model="rigged.glb")), ("front.png or back.png", [], dict(ref="sides")))
        cases += (("no object matches 'Hiar'", ["--group", "Hiar"], {}), ("every object is locked", ["--lock", "*"], {}), ("view:x0", ["--ignore", "top:1,2,3,4"], {}))
        for message, extra, where in cases:
            with self.subTest(message), self.assertRaises(SystemExit) as stop:
                self.run_fit("refused", *extra, **where)
            self.assertIn(message, str(stop.exception))
        self.assertFalse((self.dir / "refused").exists())

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_apply_field_moves_scene_vertices_like_the_glb(self):
        code = """
const fs = require('fs'), [dir, input] = process.argv.slice(1), data = JSON.parse(fs.readFileSync(input));
const world = [[0, -2, 0, .3], [1, 0, 0, -.1], [0, 0, .5, .2]], full = [...world, [0, 0, 0, 1]];
// world columns undone by hand: x = (wy + .1), y = -(wx - .3) / 2, z = (wz - .2) * 2
const local = p => [p[1] + .1, -(p[0] - .3) / 2, (p[2] - .2) * 2];
const objects = Object.entries(data).map(([name, pts]) => ({ name, type: 'MESH', matrix_world: full,
  data: { vertices: pts.map(p => ({ co: local([p[0], -p[2], p[1]]) })), update() {} } }));
const run = list => new Function('fs', 'D', fs.readFileSync(dir + '/apply_field.js', 'utf8'))({ read: f => fs.readFileSync(dir + '/' + f, 'utf8') }, { objects: list });
let refused = '';
try { run(objects.slice(1)); } catch (e) { refused = e.message; }
run(objects);
const out = Object.fromEntries(objects.map(o => [o.name, o.data.vertices.map(({ co }) => {
  const p = world.map(r => r[0] * co[0] + r[1] * co[1] + r[2] * co[2] + r[3]); return [p[0], p[2], -p[1]]; })]));
console.log(JSON.stringify({ out, refused }));
"""
        start = {p["name"]: p["points"][::7].tolist() for p in fv.Glb(self.dir / "model.glb").parts}
        (self.dir / "points.json").write_text(json.dumps(start))
        run = subprocess.run(["node", "-e", code, str(self.dir / "fit"), str(self.dir / "points.json")], capture_output=True, text=True, check=True)
        result = json.loads(run.stdout)
        for part in fv.Glb(self.dir / "fit/fitted.glb").parts:
            np.testing.assert_allclose(result["out"][part["name"]], part["points"][::7], atol=2e-6)
        self.assertIn("Body", result["refused"])


if __name__ == "__main__":
    unittest.main()
