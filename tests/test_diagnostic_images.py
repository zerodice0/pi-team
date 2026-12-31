"""Tests for the diagnostic sheet and the mask extraction of the reference validators.

Run: python -m unittest tests/test_diagnostic_images.py (needs cv2, numpy).
"""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1] / "role-skills"
sys.path.insert(0, str(ROOT / "model-visual-review" / "scripts"))
import diagnostic_sheet as sheet  # noqa: E402

SKILLS = ROOT / "cc-blender" / "skills"
OVERLAY = SKILLS / "reference-analysis-validator" / "scripts" / "render_overlay_validator.py"
SILHOUETTE = SKILLS / "reference-to-3d" / "scripts" / "silhouette_validator.py"
MULTIVIEW = SKILLS / "multiview-fit-loop" / "scripts" / "multiview_fit_report.py"
MANIFEST = SKILLS / "reference-analysis-validator" / "scripts" / "reference_manifest_compiler.py"
ATLAS = SKILLS / "atlas-uv-fitting" / "scripts" / "atlas_region_detector.py"


def render(width=80, eye=60, alpha=None, background=60):
    """A light body on grey; `alpha` None = RGB, 'opaque' = alpha 255 everywhere, 'clear' = transparent background."""
    img = np.full((200, 200, 3), background, np.uint8)
    body = np.zeros((200, 200), bool)
    body[60:140, 100 - width // 2:100 + width // 2] = True
    img[body] = 200
    img[80:90, 100 - width // 2 + eye // 4:100 - width // 2 + eye // 4 + 10] = 20
    if alpha is None:
        return img
    channel = np.full((200, 200), 255, np.uint8)
    if alpha == "clear":
        channel[~body] = 1  # Baku leaves alpha noise in a transparent background
    return np.dstack([img, channel])


class Files(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def save(self, name, img):
        path = self.dir / name
        cv2.imwrite(str(path), img)
        return str(path)

    def run_script(self, script, *args):
        out = self.dir / "out.json"
        out.unlink(missing_ok=True)
        done = subprocess.run([sys.executable, str(script), *args, "--out", str(out)], capture_output=True, text=True)
        return done, json.loads(out.read_text()) if out.exists() else None


class ValidatorMaskTest(Files):
    def test_opaque_alpha_is_not_reported_as_a_match(self):
        ref, ren = self.save("ref.png", render(80, alpha="opaque")), self.save("ren.png", render(56, alpha="opaque"))
        done, rep = self.run_script(OVERLAY, "--reference", ref, "--render", ren)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(rep["reference_mode"], "bright_on_dark")
        self.assertLess(rep["iou"], 0.8)
        done, rep = self.run_script(SILHOUETTE, "--reference", ref, "--render", ren)
        self.assertEqual(done.returncode, 2)
        self.assertIsNone(rep)
        self.assertIn("covers the frame edge", done.stderr)

    def test_transparent_renders_use_alpha_in_both_validators(self):
        ref, ren = self.save("ref.png", render(80, alpha="clear")), self.save("ren.png", render(56, alpha="clear"))
        for script in (OVERLAY, SILHOUETTE):
            done, rep = self.run_script(script, "--reference", ref, "--render", ren)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertAlmostEqual(rep["iou"], 0.7, places=2)
            self.assertEqual(rep["render_bbox"], [72, 60, 56, 80])

    def test_black_and_white_masks_saved_with_opaque_alpha(self):
        def mask(width):
            m = np.zeros((200, 200, 4), np.uint8)
            m[60:140, 100 - width // 2:100 + width // 2, :3] = 255
            m[:, :, 3] = 255
            return m
        done, rep = self.run_script(SILHOUETTE, "--reference", self.save("a.png", mask(80)), "--render", self.save("b.png", mask(56)))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertAlmostEqual(rep["iou"], 0.7, places=2)

    def test_forced_alpha_on_an_opaque_or_missing_channel_is_an_error(self):
        for img in (render(alpha="opaque"), render()):
            path = self.save("a.png", img)
            done, rep = self.run_script(OVERLAY, "--reference", path, "--render", path, "--mode", "alpha")
            self.assertEqual((done.returncode, rep), (2, None))
            self.assertIn("error:", done.stderr)

    def test_multiview_view_with_background_in_the_mask_fails(self):
        path = self.save("a.png", render(alpha="opaque"))
        done, rep = self.run_script(MULTIVIEW, "--front-template", path, "--front-render", path, "--overlay-dir", str(self.dir / "ov"))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse(rep["views"]["front"]["pass"])
        self.assertIn("render mask covers the frame edge", rep["views"]["front"]["errors"])
        self.assertFalse(rep["summary"]["all_views_pass_first_pass"])

    def test_component_scripts_find_parts_in_an_opaque_rgba_image(self):
        img = np.full((200, 200, 4), 255, np.uint8)
        img[:, :, :3] = 10
        img[20:60, 20:60, :3] = img[120:180, 100:180, :3] = 220
        path = self.save("atlas.png", img)
        done, rep = self.run_script(ATLAS, "--image", path)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(len(rep["regions"]), 2)


class DiagnosticSheetTest(Files):
    def sheet(self, *views):
        out, rep = self.dir / "s" / "sheet.png", self.dir / "r" / "rep.json"
        args = [x for v in views for x in ("--view", *v)]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = sheet.main([*args, "--out", str(out), "--report", str(rep)])
        return code, json.loads(rep.read_text())["views"] if rep.exists() else None, out, err.getvalue()

    def test_outline_inner_and_unchanged_views_are_told_apart(self):
        for alpha in (None, "opaque", "clear"):
            base = self.save("base.png", render(alpha=alpha))
            code, views, out, _ = self.sheet(
                ("outline", base, self.save("w.png", render(60, alpha=alpha))),
                ("inner", base, self.save("e.png", render(eye=140, alpha=alpha))),
                ("same", base, base))
            self.assertEqual(code, 0)
            self.assertAlmostEqual(views["outline"]["silhouette_iou"], 0.75, places=2)
            self.assertEqual(views["inner"]["silhouette_iou"], 1.0)
            self.assertGreater(views["inner"]["changed_px"], 150)
            x, y, w, h = views["inner"]["changed_box"]
            self.assertTrue(x <= 76 and x + w >= 104 and y <= 81 and y + h >= 89)
            self.assertEqual((views["same"]["changed_px"], views["same"]["changed_box"]), (0, None))
            self.assertEqual(cv2.imread(str(out)).shape, (3 * (sheet.CELL + sheet.LABEL), 5 * sheet.CELL, 3))

    def test_unmeasurable_silhouette_is_null_and_not_one(self):
        noise = np.random.default_rng(1).integers(0, 255, (200, 200, 3), np.uint8)
        code, views, _, _ = self.sheet(("n", self.save("n.png", noise), self.save("m.png", noise)))
        self.assertEqual(code, 0)
        self.assertIsNone(views["n"]["silhouette_iou"])
        self.assertIn("not flat", views["n"]["note"])
        flat = self.save("f.png", np.full((50, 80, 3), 60, np.uint8))
        self.assertIn("no model", self.sheet(("f", flat, flat))[1]["f"]["note"])

    def test_change_at_the_corner_of_a_wide_image(self):
        a = np.full((60, 300, 3), 60, np.uint8)
        b = a.copy()
        b[:6, -6:] = 220
        code, views, _, _ = self.sheet(("c", self.save("a.png", a), self.save("b.png", b)))
        self.assertEqual(code, 0)
        x, y, w, h = views["c"]["changed_box"]
        self.assertEqual((x + w, y), (300, 0))

    def test_bad_input_exits_2_without_a_sheet(self):
        a, small = self.save("a.png", render()), self.save("b.png", render()[:100])
        for pair, words in (((a, small), "sizes differ"), ((a, str(self.dir / "none.png")), "cannot read")):
            code, views, out, err = self.sheet(("front", *pair))
            self.assertEqual((code, views, out.exists()), (2, None, False))
            self.assertIn("view front", err)
            self.assertIn(words, err)


if __name__ == "__main__":
    unittest.main()
