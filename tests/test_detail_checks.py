"""Boundary tests for the detail-region checks. Run: python -m unittest tests/test_detail_checks.py (needs cv2, numpy)."""
import copy, sys, tempfile, unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1] / "role-skills"
sys.path.insert(0, str(ROOT / "model-delivery-checks" / "scripts"))
import detail_checks as dc  # noqa: E402

W, H = 200, 160
EXTRA = list(dc.EXTRA_NAMES)


def foot(toe_depths=(10, 14, 8), valley=2, toe_w=10, body=(20, 60, 100, 100), x0=40):
    """Foot mask: a body block with downward toes separated by `valley`-wide gaps. Returns (mask, bottom y of the body)."""
    m = np.zeros((H, W), bool)
    bx0, by0, bx1, by1 = body
    m[by0:by1, bx0 + 20:bx0 + 20 + 3 * toe_w + 2 * valley] = True
    x = bx0 + 20
    for depth in toe_depths:
        m[by1:by1 + depth, x:x + toe_w] = True
        x += toe_w + valley
    return m


def save(path, mask):
    cv2.imwrite(str(path), mask.astype(np.uint8) * 255)
    return str(path)


def shaded(mask=None):
    """A non-flat clay / art frame."""
    img = np.full((H, W, 3), 40, np.uint8)
    img[::2, :, 1] += 20
    if mask is not None:
        img[mask] = (150, 170, 200)
    return img


def save_img(path, img):
    cv2.imwrite(str(path), img)
    return str(path)


class Fixture:
    """Writes one region (`toes`) with its reference, the measured GLB data and the ten extra views."""

    def __init__(self, root, ref=None, model=None, lobes=True, **region):
        self.root = Path(root)
        self.ref = foot() if ref is None else ref
        self.model = self.ref.copy() if model is None else model
        ys, xs = np.nonzero(self.ref)
        crop = [int(xs.min()) - 4, int(ys.min()) - 4, int(xs.max() - xs.min()) + 9, int(ys.max() - ys.min()) + 9]
        self.region = {"name": "toes", "view": "front", "structure": "three toes joined to the ankle", "objects": ["FootMinus", "ToeMinus"],
                       "image": save_img(self.root / "front-color.png", shaded(self.ref)), "mask": save(self.root / "toes.png", self.ref),
                       "crop": crop, **region}
        if lobes:
            self.region["lobes"] = {"edge": "bottom", "count": 3, "min_depth_px": 2}
        self.spec = {"views": [{"name": "front", "width": W, "height": H, "azimuth_deg": 10, "elevation_deg": 0},
                               {"name": "side", "width": W, "height": H, "azimuth_deg": 100, "elevation_deg": 0}],
                     "detail_review": {"regions": [self.region]}}
        self.detail = {"views": {"front": {"clay": save_img(self.root / "front-clay.png", shaded(self.model))}},
                       "regions": {"toes": {"mask": save(self.root / "model-toes.png", self.model)}},
                       "extra": {}}
        for i, name in enumerate(EXTRA):
            az, el = (10 + 22.5 + 45 * i, 0) if i < 8 else (10, 45 if name == "above" else -45)
            self.detail["extra"][name] = {"azimuth_deg": az % 360, "elevation_deg": el, "clay": save_img(self.root / f"{name}.png", shaded(self.model)),
                                          "areas": {"FootMinus": 900, "ToeMinus": 120}}

    def run(self):
        return dc.check_details(copy.deepcopy(self.spec), copy.deepcopy(self.detail), self.root / "detail")


class LobeCountTest(unittest.TestCase):
    def test_plain_block_is_one_lobe(self):
        m = np.zeros((50, 50), bool)
        m[10:30, 10:40] = True
        self.assertEqual([dc.count_lobes(m, e) for e in dc.EDGES], [1, 1, 1, 1])

    def test_three_toes_with_one_pixel_valleys_of_depth_five(self):
        m = np.zeros((60, 60), bool)
        m[10:30, 10:40] = True
        for x, depth in ((10, 8), (21, 9), (32, 8)):
            m[30:30 + depth, x:x + 8] = True
        m[30:35, 10:40] = True  # valleys are 3 px wide gaps; make them 1 px wide and 5 deep
        m[35:38, 18:19] = m[35:38, 29:30] = False
        self.assertEqual(dc.count_lobes(m, "bottom", 2), 3)

    def test_missing_toe_with_identical_area_changes_the_count(self):
        ref = foot()
        flat = np.zeros_like(ref)
        flat[60:100, 60:92] = True
        flat[100:112, 60:92] = True
        self.assertEqual(dc.count_lobes(ref, "bottom", 2), 3)
        self.assertEqual(dc.count_lobes(flat, "bottom", 2), 1)

    def test_ripples_below_min_depth_are_ignored_but_not_deeper_valleys(self):
        base = foot(valley=3)
        rippled = np.zeros_like(base)
        rippled[60:100, 60:94] = True
        rippled[100:110, 60:94] = True
        rippled[110:111, 64:66] = rippled[110:111, 70:72] = rippled[110:111, 76:78] = True  # 1 px ripples
        self.assertEqual(dc.count_lobes(rippled, "bottom", 2), 1)
        self.assertEqual(dc.count_lobes(rippled, "bottom", 1), 3)
        self.assertEqual(dc.count_lobes(base, "bottom", 2), 3)

    def test_unequal_outer_peaks_and_edge_peaks_count(self):
        m = np.zeros((80, 80), bool)
        m[10:40, 10:70] = True
        for x, depth in ((10, 8), (30, 16), (62, 5)):  # outer peaks of different height, touching the side edges
            m[40:40 + depth, x:x + 8] = True
        m[40:42, 10:70] = True
        self.assertEqual(dc.count_lobes(m, "bottom", 2), 3)
        self.assertEqual(dc.count_lobes(m, "bottom", 4), 2)  # the 3 px bump is not a lobe at depth 4

    def test_every_edge(self):
        m = foot()
        self.assertEqual(dc.count_lobes(m.T, "right", 2), 3)
        self.assertEqual(dc.count_lobes(m[::-1], "top", 2), 3)
        self.assertEqual(dc.count_lobes(m.T[:, ::-1], "left", 2), 3)
        self.assertEqual(dc.count_lobes(np.zeros((9, 9), bool), "top"), 0)
        with self.assertRaises(ValueError):
            dc.count_lobes(m, "middle")

    def test_separate_blobs_each_count(self):
        m = np.zeros((40, 60), bool)
        for x in (5, 25, 45):
            m[10:25, x:x + 8] = True
        self.assertEqual(dc.count_lobes(m, "bottom", 2), 3)


class ReferenceTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.fx = Fixture(self.root)

    def test_valid_reference(self):
        info = dc.validate_reference(self.fx.region)
        self.assertEqual(info["lobes"], 3)
        self.assertGreater(info["mask_px"], 0)

    def rejects(self, **changes):
        region = {**self.fx.region, **changes}
        with self.assertRaises(ValueError):
            dc.validate_reference(region)

    def test_empty_mask(self):
        self.rejects(mask=save(self.root / "empty.png", np.zeros((H, W), bool)))

    def test_mask_cut_by_crop(self):
        x, y, w, h = self.fx.region["crop"]
        self.rejects(crop=[x, y, w, h - 8])
        self.rejects(crop=[x + 10, y, w - 10, h])

    def test_crop_outside_image(self):
        self.rejects(crop=[0, 0, W + 1, H])

    def test_lobe_count_contradicting_the_art(self):
        self.rejects(lobes={"edge": "bottom", "count": 4, "min_depth_px": 2})
        self.rejects(lobes={"edge": "top", "count": 3, "min_depth_px": 2})

    def test_unreadable_missing_or_wrong_size_files(self):
        (self.root / "junk.png").write_bytes(b"not a png")
        self.rejects(image=str(self.root / "junk.png"))
        self.rejects(mask=str(self.root / "missing.png"))
        self.rejects(mask=save(self.root / "small.png", self.fx.ref[:80, :100]))

    def test_flat_image(self):
        self.rejects(image=save_img(self.root / "flat.png", np.full((H, W, 3), 90, np.uint8)))

    def test_bad_lobes_and_iou_values(self):
        self.rejects(lobes={"edge": "bottom", "count": 0})
        self.rejects(lobes={"edge": "bottom", "count": 3, "min_depth_px": True})
        self.rejects(min_iou=1.5)
        self.rejects(min_iou=0)
        self.rejects(name="a/b")


class CheckDetailsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def test_faithful_model_passes_and_writes_boards(self):
        result = Fixture(self.root).run()
        self.assertEqual(result["errors"], [])
        self.assertTrue(result["pass"])
        row = result["regions"]["toes"]
        self.assertEqual((row["iou"], row["contour_px"], row["lobes"]), (1.0, 0.0, 3))
        self.assertTrue(row["pass"])
        for path in (row["comparison"], result["sheet"]):
            self.assertTrue(Path(path).is_file())
            self.assertIsNotNone(cv2.imread(path))
        self.assertEqual(Path(row["comparison"]).parent, self.root / "detail")
        sheet = cv2.imread(result["sheet"])
        self.assertGreater(sheet.shape[1], 3 * dc.TILE_WIDTH)

    def test_lobes_are_optional_and_iou_is_only_a_diagnostic(self):
        fx = Fixture(self.root, lobes=False)
        fx.region["crop"] = [0, 0, W, H]
        fx.detail["regions"]["toes"]["mask"] = save(self.root / "far.png", np.roll(fx.ref, 20, axis=1))  # IoU drops, outline is the same
        result = fx.run()
        row = result["regions"]["toes"]
        self.assertNotIn("lobes", row)
        self.assertLess(row["iou"], 0.8)
        self.assertEqual(row["contour_px"], 0.0)  # aligned outlines agree: the contour measure ignores the shift
        self.assertTrue(row["pass"])
        self.assertEqual(row["contour_shift_px"], [-20, 0])

    def test_min_iou_boundary(self):
        fx = Fixture(self.root, lobes=False)
        fx.detail["regions"]["toes"]["mask"] = save(self.root / "m.png", np.roll(fx.ref, 3, axis=1))
        iou = fx.run()["regions"]["toes"]["iou"]
        fx.region["min_iou"] = iou  # exactly equal passes
        self.assertTrue(fx.run()["regions"]["toes"]["pass"])
        fx.region["min_iou"] = min(1.0, iou + 1e-6)
        result = fx.run()
        self.assertFalse(result["regions"]["toes"]["pass"])
        self.assertTrue(any("min_iou" in e for e in result["errors"]))

    def test_toes_gone_with_same_area_and_width_fails_on_lobes(self):
        ref = foot()
        model = np.zeros_like(ref)
        ys, xs = np.nonzero(ref)
        x0, x1 = xs.min(), xs.max() + 1  # same width
        model[60:100, x0:x1] = True
        extra = int(ref.sum() - model.sum())
        rows = -(-extra // (x1 - x0))
        model[100:100 + rows, x0:x1] = True  # same bottom edge ballpark: a plain slab, no toes
        model[100 + rows - 1, x0:x0 + (rows * (x1 - x0) - extra)] = False  # trim to the exact area
        self.assertEqual(int(model.sum()), int(ref.sum()))
        fx = Fixture(self.root, ref=ref, model=model)
        result = fx.run()
        row = result["regions"]["toes"]
        self.assertGreater(row["iou"], 0.85)
        self.assertEqual(row["lobes"], 1)
        self.assertFalse(row["pass"])
        self.assertTrue(any("1 lobes" in e and "spec says 3" in e for e in result["errors"]))
        self.assertGreaterEqual(row["contour_px"], 4.0)

    def test_toes_gone_without_lobes_spec_still_shows_in_contour(self):
        ref, filled = foot(valley=3), foot(valley=3)
        filled[100:104, :] |= ref[100:104, :].any(axis=0)  # toes' valleys closed
        filled[100:104, 60:93] = True
        fx = Fixture(self.root, ref=ref, model=filled, lobes=False)
        row = fx.run()["regions"]["toes"]
        self.assertGreaterEqual(row["contour_px"], 5.0)

    def test_switched_off_measurement_never_passes(self):
        fx = Fixture(self.root, model=np.zeros((H, W), bool))
        result = fx.run()
        row = result["regions"]["toes"]
        self.assertFalse(row["pass"])
        self.assertEqual(row["iou"], 0.0)
        self.assertFalse(row["measured"])
        self.assertTrue(any("empty" in e for e in result["errors"]))
        self.assertTrue(Path(row["comparison"]).is_file())

    def test_measured_mask_outside_crop_fails(self):
        ref = foot()
        model = ref.copy()
        model[5:9, 150:160] = True
        fx = Fixture(self.root, ref=ref, model=model, lobes=False)
        result = fx.run()
        self.assertFalse(result["regions"]["toes"]["pass"])
        self.assertTrue(any("outside the crop" in e for e in result["errors"]))

    def test_missing_files_and_mismatches_never_pass(self):
        for mutate, text in (
            (lambda d: d["regions"].pop("toes"), "no measured mask"),
            (lambda d: d["regions"]["toes"].update(mask=str(self.root / "gone.png")), "no measured mask"),
            (lambda d: d["regions"]["toes"].update(mask=save(self.root / "s.png", np.ones((10, 10), bool))), "measured mask is 10x10"),
            (lambda d: d["views"].pop("front"), "no clay render"),
            (lambda d: d["views"]["front"].update(clay=save_img(self.root / "blank.png", np.full((H, W, 3), 7, np.uint8))), "blank frame"),
            (lambda d: d["views"]["front"].update(clay=save_img(self.root / "c.png", np.zeros((10, 10, 3), np.uint8))), "clay of view front is 10x10"),
        ):
            with self.subTest(text):
                fx = Fixture(self.root)
                mutate(fx.detail)
                result = fx.run()
                self.assertFalse(result["regions"]["toes"]["pass"])
                self.assertTrue(any(text in e for e in result["errors"]), result["errors"])
                self.assertFalse(result["pass"])

    def test_bad_reference_raises_before_anything_is_written(self):
        fx = Fixture(self.root)
        fx.region["lobes"]["count"] = 2
        with self.assertRaises(ValueError):
            fx.run()
        self.assertFalse((self.root / "detail").exists())

    def test_contract_errors_raise(self):
        for mutate in (lambda s, d: s.pop("detail_review"), lambda s, d: s["detail_review"].update(regions=[]),
                       lambda s, d: s["detail_review"]["regions"][0].update(view="nope"), lambda s, d: d.pop("extra"),
                       lambda s, d: s["detail_review"]["regions"].append(dict(s["detail_review"]["regions"][0]))):
            fx = Fixture(self.root)
            mutate(fx.spec, fx.detail)
            with self.assertRaises(ValueError):
                fx.run()


class ExtraViewTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def fails(self, mutate, text):
        fx = Fixture(self.root)
        mutate(fx.detail["extra"])
        result = fx.run()
        self.assertFalse(result["pass"])
        self.assertTrue(any(text in e for e in result["errors"]), result["errors"])
        self.assertTrue(result["regions"]["toes"]["pass"])  # the region itself is fine
        self.assertTrue(Path(result["sheet"]).is_file())  # the sheet is still produced

    def test_missing_view(self):
        self.fails(lambda e: e.pop("mid_3"), "extra view mid_3: was not measured")
        self.fails(lambda e: e.pop("below"), "extra view below: was not measured")

    def test_wrong_cameras(self):
        self.fails(lambda e: e["mid_0"].update(azimuth_deg=10), "mid_0: azimuth_deg is 10")
        self.fails(lambda e: e["mid_2"].update(elevation_deg=5), "mid_2: elevation_deg is 5")
        self.fails(lambda e: e["above"].update(elevation_deg=-45), "above: elevation_deg")
        self.fails(lambda e: e["below"].update(azimuth_deg=55), "below: azimuth_deg")
        self.fails(lambda e: e["mid_1"].pop("azimuth_deg"), "mid_1: azimuth_deg is missing")

    def test_wraparound_azimuth_is_accepted(self):
        fx = Fixture(self.root)
        fx.detail["extra"]["mid_7"]["azimuth_deg"] = fx.detail["extra"]["mid_7"]["azimuth_deg"] - 360
        self.assertTrue(fx.run()["pass"])

    def test_blank_missing_or_wrong_sized_frames(self):
        self.fails(lambda e: e["mid_4"].update(clay=save_img(self.root / "b.png", np.full((H, W, 3), 3, np.uint8))), "mid_4: clay is a blank frame")
        self.fails(lambda e: e["mid_5"].pop("clay"), "mid_5: has no clay render")
        self.fails(lambda e: e["mid_6"].update(clay=save_img(self.root / "w.png", shaded()[:50])), "mid_6: clay is 200x50")

    def test_areas_must_be_complete_integers(self):
        self.fails(lambda e: e["mid_0"]["areas"].pop("ToeMinus"), "mid_0: areas missing or not non-negative integers for ToeMinus")
        self.fails(lambda e: e["mid_1"]["areas"].update(FootMinus=12.5), "mid_1: areas missing")
        self.fails(lambda e: e["mid_2"]["areas"].update(FootMinus=True), "mid_2: areas missing")
        self.fails(lambda e: e["mid_3"]["areas"].update(FootMinus=-1), "mid_3: areas missing")
        self.fails(lambda e: e["above"].pop("areas"), "above: areas are missing")

    def test_object_hidden_in_one_view_is_fine(self):
        fx = Fixture(self.root)
        fx.detail["extra"]["below"]["areas"]["ToeMinus"] = 0
        self.assertTrue(fx.run()["pass"])

    def test_every_detail_object_hidden_in_a_view_is_fine_when_the_clay_shows_the_model(self):
        fx = Fixture(self.root)
        for name in ("mid_3", "mid_4", "mid_5"):  # back views: the eyes are not visible at all
            fx.detail["extra"][name]["areas"] = {"FootMinus": 0, "ToeMinus": 0}
        result = fx.run()
        self.assertTrue(result["pass"], result["errors"])
        self.assertEqual(result["warnings"], [])

    def test_region_never_visible_in_any_extra_view_only_warns(self):
        fx = Fixture(self.root)
        for entry in fx.detail["extra"].values():
            entry["areas"] = {"FootMinus": 0, "ToeMinus": 0}
        result = fx.run()
        self.assertTrue(result["pass"])
        self.assertTrue(any("not visible in any extra view" in w for w in result["warnings"]))

    def test_greyscale_and_sixteen_bit_clay_are_read(self):
        fx = Fixture(self.root)
        grey = cv2.cvtColor(shaded(fx.model), cv2.COLOR_BGR2GRAY)
        fx.detail["views"]["front"]["clay"] = save_img(self.root / "g.png", grey)
        fx.detail["extra"]["mid_0"]["clay"] = save_img(self.root / "g0.png", grey)
        fx.detail["extra"]["mid_1"]["clay"] = save_img(self.root / "g16.png", grey.astype(np.uint16) * 257)
        result = fx.run()
        self.assertTrue(result["pass"], result["errors"])
        flat = cv2.imread(result["regions"]["toes"]["comparison"])
        self.assertIsNotNone(flat)


if __name__ == "__main__":
    unittest.main()
