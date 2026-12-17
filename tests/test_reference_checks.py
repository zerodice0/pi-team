"""Boundary tests for the 2D reference checks. Run: python -m unittest tests/test_reference_checks.py (needs cv2, numpy)."""
import contextlib, io, json, math, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1] / "role-skills"
sys.path.insert(0, str(ROOT / "model-delivery-checks" / "scripts"))
import reference_checks as rc  # noqa: E402

fit, lm = rc._fit, rc._landmarks


def rect(w, h, x0, y0, x1, y1):
    m = np.zeros((h, w), bool)
    m[y0:y1, x0:x1] = True
    return m


def save(path, mask, invert=False):
    img = (mask.astype(np.uint8) * 255)
    cv2.imwrite(str(path), 255 - img if invert else img)
    return str(path)


class MeasureTest(unittest.TestCase):
    ref = rect(1000, 1000, 400, 400, 500, 500)  # 100x100 bbox

    def check(self, ren, view):
        rep, overlay = fit.measure(self.ref, ren, view)
        return rep

    def test_center_limit_is_one_and_a_half_percent(self):
        self.assertTrue(self.check(rect(1000, 1000, 415, 400, 515, 500), "front")["pass_bbox_center"])
        self.assertFalse(self.check(rect(1000, 1000, 416, 400, 516, 500), "front")["pass_bbox_center"])
        self.assertTrue(self.check(rect(1000, 1000, 400, 385, 500, 485), "side")["pass_bbox_center"])
        self.assertFalse(self.check(rect(1000, 1000, 400, 384, 500, 484), "side")["pass_bbox_center"])

    def test_front_size_limit_three_percent_others_five(self):
        wide = lambda n: rect(1000, 1000, 400, 400, 400 + n, 500)
        self.assertTrue(self.check(wide(103), "front")["pass"])
        self.assertTrue(self.check(wide(97), "front")["pass"])
        self.assertFalse(self.check(wide(104), "front")["pass"])
        self.assertFalse(self.check(wide(105), "front")["pass"])
        self.assertTrue(self.check(wide(105), "side")["pass"])
        self.assertTrue(self.check(wide(105), "front_left")["pass"])
        self.assertFalse(self.check(wide(106), "back")["pass"])
        tall = rect(1000, 1000, 400, 400, 500, 504)  # height 104 -> 4 % on one axis only
        self.assertFalse(self.check(tall, "front")["pass_bbox_size"])

    def test_empty_and_mismatched_masks_never_pass(self):
        for ren in (np.zeros((1000, 1000), bool), rect(500, 500, 100, 100, 200, 200)):
            rep, overlay = fit.measure(self.ref, ren, "front")
            self.assertFalse(rep["pass"])
            self.assertTrue(rep["errors"])
            self.assertIsNone(overlay)
        self.assertTrue(fit.measure(np.zeros((10, 10), bool), self.ref[:10, :10], "front")[0]["errors"])

    def test_signed_diagnostics_are_render_minus_reference(self):
        rep = self.check(rect(1000, 1000, 410, 400, 520, 500), "side")
        self.assertEqual(rep["bbox_edge_delta_px"], {"left": 10, "right": 20, "top": 0, "bottom": 0})
        self.assertEqual(rep["bbox_center_drift_px"], [15.0, 0.0])
        self.assertAlmostEqual(rep["bbox_size_error_ratio"][0], 0.1)
        self.assertEqual(rep["pixel_delta"]["missing_px"], 1000)
        self.assertEqual(rep["pixel_delta"]["extra_px"], 2000)
        self.assertAlmostEqual(rep["iou"], 9000 / 12000)


class CliTest(unittest.TestCase):
    def run_multiview(self, tmp, *args):
        out = Path(tmp) / "r.json"
        argv = ["x", "--out", str(out), "--overlay-dir", str(Path(tmp) / "ov"), *args]
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
            fit.main()
        return json.loads(out.read_text())

    def pair(self, tmp, name, ren):
        ref = rect(300, 300, 100, 100, 200, 200)
        return [f"--{name}-template", save(Path(tmp) / f"{name}_t.png", ref, invert=True),
                f"--{name}-render", save(Path(tmp) / f"{name}_r.png", ren)]

    def test_required_view_set(self):
        with tempfile.TemporaryDirectory() as tmp:
            good = rect(300, 300, 100, 100, 200, 200)
            front = self.pair(tmp, "front", good)
            self.assertTrue(self.run_multiview(tmp, *front)["summary"]["all_views_pass_first_pass"])
            # a template without its render is a missing view, not a skipped one
            half = front + ["--side-template", str(Path(tmp) / "front_t.png")]
            s = self.run_multiview(tmp, *half)["summary"]
            self.assertEqual(s["missing_views"], ["side"])
            self.assertFalse(s["all_views_pass_first_pass"])
            # a required view that was not given at all
            s = self.run_multiview(tmp, *front, "--require-views", "front,back")["summary"]
            self.assertEqual(s["missing_views"], ["back"])
            self.assertFalse(s["all_views_pass_first_pass"])
            # nothing given
            self.assertFalse(self.run_multiview(tmp)["summary"]["all_views_pass_first_pass"])
            # one good view does not hide a failed one; an empty render fails
            bad = self.pair(tmp, "side", np.zeros((300, 300), bool))
            rep = self.run_multiview(tmp, *front, *bad)
            self.assertEqual(rep["summary"]["failed_views"], ["side"])
            self.assertTrue(rep["views"]["front"]["pass"])
            self.assertFalse(rep["summary"]["all_views_pass_first_pass"])


class LandmarkCliTest(unittest.TestCase):
    def run_cli(self, source, product, *extra):
        with tempfile.TemporaryDirectory() as tmp:
            s, p, o = (Path(tmp) / n for n in ("s.json", "p.json", "o.json"))
            s.write_text(json.dumps(source)); p.write_text(json.dumps(product))
            argv = ["x", "--source", str(s), "--product", str(p), "--out", str(o), *extra]
            with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
                lm.main()
            return json.loads(o.read_text())

    def L(self, name, x, y, view="front", **kw):
        return {"view": view, "name": name, "x": x, "y": y, **kw}

    def test_tolerance_boundary_and_per_landmark_tolerance(self):
        src = {"landmarks": [self.L("a", 0, 0)]}
        self.assertTrue(self.run_cli(src, {"landmarks": [self.L("a", 12, 0)]})["all_pass"])
        self.assertFalse(self.run_cli(src, {"landmarks": [self.L("a", 12.01, 0)]})["all_pass"])
        self.assertTrue(self.run_cli({"landmarks": [self.L("a", 0, 0, tolerance_px=5)]}, {"landmarks": [self.L("a", 3, 4)]})["all_pass"])
        self.assertFalse(self.run_cli({"landmarks": [self.L("a", 0, 0, tolerance_px=5)]}, {"landmarks": [self.L("a", 3, 4.1)]}, "--tolerance-px", "50")["all_pass"])

    def test_empty_missing_duplicate_and_nan_never_pass(self):
        one = {"landmarks": [self.L("a", 0, 0)]}
        with self.assertRaises(SystemExit):
            self.run_cli({"landmarks": []}, one)
        self.assertFalse(self.run_cli(one, {"landmarks": []})["all_pass"])
        self.assertFalse(self.run_cli(one, {"landmarks": [self.L("a", 0, 0, view="side")]})["all_pass"])
        nan = self.run_cli(one, {"landmarks": [self.L("a", math.nan, 0)]})
        self.assertFalse(nan["all_pass"])
        self.assertEqual(nan["landmarks"][0]["status"], "invalid_product")
        with self.assertRaises(ValueError):
            self.run_cli({"landmarks": [self.L("a", 0, 0), self.L("a", 1, 1)]}, one)
        with self.assertRaises(SystemExit):
            self.run_cli(one, one, "--tolerance-px", "inf")
        extra = self.run_cli(one, {"landmarks": [self.L("a", 0, 0), self.L("b", 9, 9)]})
        self.assertTrue(extra["all_pass"])


class CheckViewsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.ref_mask = rect(200, 200, 50, 50, 150, 150)

    def view(self, name="front", landmarks=None, **kw):
        ref = save(self.tmp / f"{name}_ref.png", self.ref_mask)
        marks = [{"name": "Eye", "object": "Eye", "anchor": "center", "xy": [100.0, 80.0], "tolerance_px": 5}] if landmarks is None else landmarks
        return {"name": name, "width": 200, "height": 200, "reference": ref, "landmarks": marks, **kw}

    def meas(self, name="front", mask=None, marks=None):
        path = save(self.tmp / f"{name}_m.png", self.ref_mask if mask is None else mask)
        return {"mask": path, "landmarks": {"Eye": [100.0, 80.0]} if marks is None else marks}

    def run_check(self, views, measured):
        return rc.check_views(views, measured, self.tmp / "out")

    def test_exact_match_passes_with_overlay_and_signed_fields(self):
        r = self.run_check([self.view()], {"front": self.meas(marks={"Eye": [102.0, 81.0]})})
        self.assertEqual(r["errors"], [])
        self.assertTrue(r["summary"]["all_pass"])
        v = r["views"]["front"]
        self.assertEqual(v["bbox_center_drift_px"], [0.0, 0.0])
        self.assertEqual(v["bbox_size_error_ratio"], [0.0, 0.0])
        self.assertEqual(v["iou"], 1.0)
        self.assertEqual(v["landmarks"]["Eye"]["delta_px"], [2.0, 1.0])
        self.assertAlmostEqual(v["landmarks"]["Eye"]["distance_px"], math.hypot(2, 1))
        self.assertTrue(Path(v["overlay"]).is_file())
        json.dumps(r)

    def test_failures_keep_other_results(self):
        views = [self.view("front"), self.view("side")]
        r = self.run_check(views, {"front": self.meas("front", marks={"Eye": [100.0, 86.0]})})
        self.assertFalse(r["summary"]["all_pass"])
        self.assertEqual(r["summary"]["failed_views"], ["front", "side"])
        self.assertEqual(r["views"]["front"]["landmarks"]["Eye"]["delta_px"], [0.0, 6.0])  # still measured
        self.assertEqual(r["views"]["front"]["iou"], 1.0)
        self.assertTrue(any(e.startswith("side: no measurement") for e in r["errors"]))
        self.assertTrue(any("front: landmark Eye is 6.00" in e for e in r["errors"]))

    def test_landmark_boundary_missing_nan_and_extra(self):
        ok = self.run_check([self.view()], {"front": self.meas(marks={"Eye": [103.0, 84.0]})})  # distance exactly 5
        self.assertTrue(ok["summary"]["all_pass"])
        for marks in ({}, {"Eye": [math.nan, 80.0]}, {"Eye": [100.0]}, {"Eye": "x"}, {"Eye": [True, 80.0]}, {"Other": [100.0, 80.0]}):
            r = self.run_check([self.view()], {"front": self.meas(marks=marks)})
            self.assertFalse(r["summary"]["all_pass"], marks)
        extra = self.run_check([self.view()], {"front": self.meas(marks={"Eye": [100.0, 80.0], "Nose": [1.0, 1.0]})})
        self.assertTrue(extra["summary"]["all_pass"])
        self.assertTrue(any("Nose" in w for w in extra["warnings"]))
        self.assertFalse(self.run_check([self.view()], {"front": {"mask": self.meas()["mask"]}})["summary"]["all_pass"])

    def test_view_without_landmarks_may_measure_none(self):
        views = [self.view("front"), self.view("back_left", landmarks=[])]
        r = self.run_check(views, {"front": self.meas("front"), "back_left": self.meas("back_left", marks={})})
        self.assertTrue(r["summary"]["all_pass"])
        r = self.run_check(views, {"front": self.meas("front"), "back_left": {"mask": self.meas("back_left")["mask"]}})
        self.assertTrue(r["summary"]["all_pass"])

    def test_mask_failures(self):
        for name, mask in (("empty", np.zeros((200, 200), bool)), ("small", rect(100, 100, 10, 10, 60, 60))):
            r = self.run_check([self.view()], {"front": self.meas(mask=mask)})
            self.assertFalse(r["summary"]["all_pass"], name)
            self.assertNotIn("overlay", r["views"]["front"])
            self.assertEqual(r["views"]["front"]["landmarks"]["Eye"]["distance_px"], 0.0)  # landmarks still measured
        missing = self.meas()
        missing["mask"] = str(self.tmp / "nope.png")
        self.assertFalse(self.run_check([self.view()], {"front": missing})["summary"]["all_pass"])
        self.assertFalse(self.run_check([self.view()], {"front": {"landmarks": {"Eye": [100.0, 80.0]}}})["summary"]["all_pass"])

    def test_front_three_percent_others_five(self):
        wide = lambda n: rect(200, 200, 50, 50, 50 + n, 150)
        front = lambda n: self.run_check([self.view("front")], {"front": self.meas("front", mask=wide(n))})
        self.assertTrue(front(103)["summary"]["all_pass"])
        self.assertFalse(front(104)["summary"]["all_pass"])
        side = lambda n: self.run_check([self.view("side")], {"side": self.meas("side", mask=wide(n))})
        self.assertTrue(side(105)["summary"]["all_pass"])
        self.assertFalse(side(106)["summary"]["all_pass"])
        shifted = self.run_check([self.view("front")], {"front": self.meas("front", mask=rect(200, 200, 53, 50, 153, 150))})  # 3 px = 1.5 %
        self.assertTrue(shifted["summary"]["all_pass"])
        shifted = self.run_check([self.view("front")], {"front": self.meas("front", mask=rect(200, 200, 54, 50, 154, 150))})
        self.assertFalse(shifted["summary"]["all_pass"])
        self.assertEqual(shifted["views"]["front"]["bbox_center_drift_px"], [4.0, 0.0])

    def test_min_iou_is_opt_in_and_inclusive(self):
        holed = self.ref_mask.copy()
        holed[80:90, 50:150] = False  # same bbox, IoU exactly 9000 / 10000
        run = lambda **kw: self.run_check([self.view(**kw)], {"front": self.meas(mask=holed)})
        unset = run()
        self.assertTrue(unset["summary"]["all_pass"])
        self.assertAlmostEqual(unset["views"]["front"]["iou"], 0.9)
        self.assertTrue(run(min_iou=0.9)["summary"]["all_pass"])
        self.assertTrue(run(min_iou=0.5)["summary"]["all_pass"])
        low = run(min_iou=0.91)
        self.assertFalse(low["summary"]["all_pass"])
        self.assertTrue(any("IoU" in e for e in low["errors"]))
        self.assertEqual(low["views"]["front"]["landmarks"]["Eye"]["distance_px"], 0.0)
        self.assertTrue(self.run_check([self.view(min_iou=1)], {"front": self.meas()})["summary"]["all_pass"])
        for bad in (0, -0.1, 1.01, math.nan, True, "0.5", None):
            with self.assertRaises(ValueError, msg=repr(bad)):
                run(min_iou=bad)

    def parts_view(self, parts, **kw):
        return self.view(**kw, visible_parts=parts)

    def part(self, obj="Eye_L", **kw):
        return {"object": obj, **(kw or {"area_px": [30, 50], "width_px": [6, 10], "height_px": [6, 10]})}

    def parts_meas(self, parts, name="front", **kw):
        return {**self.meas(name, **kw), "visible_parts": parts}

    def eyes(self, left, right):
        spec = [self.part("Eye_L"), self.part("Eye_R")]
        return self.run_check([self.parts_view(spec)], {"front": self.parts_meas({"Eye_L": left, "Eye_R": right})})

    def test_visible_part_bounds_are_inclusive(self):
        low = {"area_px": 30, "width_px": 6, "height_px": 6}
        high = {"area_px": 50, "width_px": 10, "height_px": 10}
        r = self.eyes(low, high)
        self.assertTrue(r["summary"]["all_pass"], r["errors"])
        row = r["views"]["front"]["visible_parts"]["Eye_L"]
        self.assertEqual((row["area_px"], row["width_px"], row["height_px"], row["pass"], row["errors"]), (30, 6, 6, True, []))
        self.assertEqual(r["summary"]["visible_parts"], 2)
        json.dumps(r)
        for key, value, text in (("area_px", 29, "1 below min 30"), ("area_px", 51, "1 above max 50"),
                                 ("width_px", 5, "1 below min 6"), ("width_px", 11, "1 above max 10"),
                                 ("height_px", 5, "1 below min 6"), ("height_px", 11, "1 above max 10")):
            got = {"area_px": 40, "width_px": 8, "height_px": 8, key: value}
            r = self.eyes(got, high)
            self.assertFalse(r["summary"]["all_pass"], key + str(value))
            self.assertEqual(r["summary"]["failed_views"], ["front"])
            self.assertTrue(any(f"Eye_L {key} {value} is {text}" in e for e in r["errors"]), r["errors"])
            self.assertTrue(r["views"]["front"]["visible_parts"]["Eye_R"]["pass"])
            self.assertEqual(r["views"]["front"]["landmarks"]["Eye"]["distance_px"], 0.0)  # others untouched
            self.assertEqual(r["views"]["front"]["iou"], 1.0)

    def test_one_metric_is_enough(self):
        r = self.run_check([self.parts_view([self.part("Beak", area_px=[10, 10])])],
                           {"front": self.parts_meas({"Beak": {"area_px": 10, "width_px": 5, "height_px": 2}})})
        self.assertTrue(r["summary"]["all_pass"], r["errors"])
        r = self.run_check([self.parts_view([self.part("Beak", area_px=[10, 10])])],
                           {"front": self.parts_meas({"Beak": {"area_px": 11, "width_px": 5, "height_px": 3}})})
        self.assertFalse(r["summary"]["all_pass"])

    def test_one_eye_hidden_in_a_view_fails_that_view(self):
        seen = {"area_px": 40, "width_px": 8, "height_px": 8}
        hidden = {"area_px": 0, "width_px": 0, "height_px": 0}
        r = self.eyes(seen, hidden)
        self.assertFalse(r["summary"]["all_pass"])
        row = r["views"]["front"]["visible_parts"]["Eye_R"]
        self.assertTrue(row["occluded"])
        self.assertEqual((row["area_px"], row["width_px"], row["height_px"]), (0, 0, 0))  # occluded is a measured 0
        self.assertIn("front: visible part Eye_R is fully occluded: area_px 0 is 30 below min 30", r["errors"])
        self.assertFalse(r["views"]["front"]["visible_parts"]["Eye_L"]["occluded"])
        # a part allowed to vanish passes when fully occluded
        spec = [self.part("Eye_R", area_px=[0, 5], width_px=[0, 2])]
        ok = self.run_check([self.parts_view(spec)], {"front": self.parts_meas({"Eye_R": hidden})})
        self.assertTrue(ok["summary"]["all_pass"], ok["errors"])

    def test_missing_measurement_is_not_occlusion(self):
        seen = {"area_px": 40, "width_px": 8, "height_px": 8}
        spec = [self.part("Eye_L"), self.part("Eye_R")]
        # a spec of only ranges that accept 0 still needs a real measurement
        zero_ok = [self.part("Eye_R", area_px=[0, 5])]
        for views, meas in (
            (spec, {"front": self.parts_meas({"Eye_L": seen})}),  # object missing
            (spec, {"front": self.meas()}),  # no visible_parts at all
            (zero_ok, {"front": self.meas()}),
            (zero_ok, {"front": self.parts_meas({})}),
            (spec, {"front": self.parts_meas([])}),  # not a dict
            (spec, {"front": self.parts_meas({"Eye_L": seen, "Eye_R": None})}),
            (spec, {"front": self.parts_meas({"Eye_L": seen, "Eye_R": [0, 0, 0]})}),
            (spec, {"front": self.parts_meas({"Eye_L": seen, "Eye_R": {"area_px": 40, "width_px": 8}})}),  # key missing
        ):
            r = self.run_check([self.parts_view(views)], meas)
            self.assertFalse(r["summary"]["all_pass"], meas)
            self.assertTrue(any("visible part Eye_R" in e for e in r["errors"]), r["errors"])
            row = r["views"]["front"]["visible_parts"]["Eye_R"]
            self.assertFalse(row["pass"])
            self.assertNotIn("occluded", row)
        r = self.run_check([self.parts_view(spec)], {"front": self.meas()})
        self.assertEqual(r["views"]["front"]["visible_parts"]["Eye_L"]["area_px"], None)  # never replaced by 0
        self.assertTrue(any("missing from the measurement" in e for e in r["errors"]))
        r = self.run_check([self.parts_view(spec)], {"front": self.parts_meas([])})
        self.assertTrue(any("visible_parts must be" in e for e in r["errors"]))

    def test_invalid_measured_values_fail(self):
        spec = [self.part("Eye_L")]
        good = {"area_px": 40, "width_px": 8, "height_px": 8}
        for bad in ({**good, "area_px": 50.0}, {**good, "area_px": True}, {**good, "area_px": -1}, {**good, "width_px": "8"},
                    {**good, "height_px": math.nan}, {**good, "width_px": None},
                    {"area_px": 0, "width_px": 8, "height_px": 8}, {"area_px": 40, "width_px": 0, "height_px": 0},
                    {"area_px": 65, "width_px": 8, "height_px": 8}):  # area beyond width x height
            r = self.run_check([self.parts_view(spec)], {"front": self.parts_meas({"Eye_L": bad})})
            self.assertFalse(r["summary"]["all_pass"], bad)
            self.assertFalse(r["views"]["front"]["visible_parts"]["Eye_L"]["pass"], bad)
            self.assertTrue(any("front: visible part Eye_L" in e for e in r["errors"]), bad)
        full = self.run_check([self.parts_view([self.part("Eye_L", area_px=[64, 64])])], {"front": self.parts_meas({"Eye_L": {**good, "area_px": 64}})})
        self.assertTrue(full["summary"]["all_pass"], full["errors"])  # area == width x height is consistent

    def test_visible_parts_are_optional_and_independent_of_landmarks(self):
        plain = self.run_check([self.view()], {"front": self.meas()})
        self.assertNotIn("visible_parts", plain["views"]["front"])
        self.assertEqual(plain["summary"]["visible_parts"], 0)
        extra = self.run_check([self.view()], {"front": self.parts_meas({"Eye_L": {"area_px": 1, "width_px": 1, "height_px": 1}})})
        self.assertTrue(extra["summary"]["all_pass"])
        self.assertTrue(any("visible_parts measured but not in the spec" in w for w in extra["warnings"]))
        spec = [self.part("Eye_L")]
        good = {"area_px": 40, "width_px": 8, "height_px": 8}
        extra = self.run_check([self.parts_view(spec)], {"front": self.parts_meas({"Eye_L": good, "Beak": good})})
        self.assertTrue(extra["summary"]["all_pass"])
        self.assertTrue(any("Beak is not in the spec" in w for w in extra["warnings"]))
        # a landmark failure does not hide the part result, and the reverse
        r = self.run_check([self.parts_view(spec)], {"front": {**self.parts_meas({"Eye_L": good}), "landmarks": {"Eye": [100.0, 90.0]}}})
        self.assertFalse(r["summary"]["all_pass"])
        self.assertTrue(r["views"]["front"]["visible_parts"]["Eye_L"]["pass"])
        # parts are checked per view
        views = [self.parts_view(spec), self.parts_view(spec, name="side")]
        r = self.run_check(views, {"front": self.parts_meas({"Eye_L": good}), "side": self.parts_meas({"Eye_L": {"area_px": 0, "width_px": 0, "height_px": 0}}, "side")})
        self.assertEqual(r["summary"]["failed_views"], ["side"])
        self.assertTrue(any(e.startswith("side: visible part Eye_L") for e in r["errors"]))

    def test_bad_visible_parts_spec_raises(self):
        ok = {"object": "Eye_L", "area_px": [1, 2]}
        for parts in ([], {}, None, "x", [ok, ok], [{"area_px": [1, 2]}], [{"object": "", "area_px": [1, 2]}], [{"object": "E"}],
                      [{**ok, "extra": 1}], [{**ok, "area_px": [3, 2]}], [{**ok, "area_px": [-1, 2]}], [{**ok, "area_px": [1.0, 2]}],
                      [{**ok, "area_px": [True, 2]}], [{**ok, "area_px": [1]}], [{**ok, "area_px": [1, 2, 3]}], [{**ok, "area_px": 5}],
                      [{**ok, "width_px": None}], [5], [{**ok, "area_px": [0, 200 * 200 + 1]}], [{**ok, "width_px": [0, 201]}],
                      [{**ok, "height_px": [0, 201]}]):
            with self.assertRaises(ValueError, msg=repr(parts)):
                self.run_check([self.view(visible_parts=parts)], {"front": self.meas()})
        self.run_check([self.view(visible_parts=[{**ok, "area_px": [2, 2]}])], {"front": self.meas()})  # min == max is allowed
        self.run_check([self.view(visible_parts=[{"object": "E", "area_px": [0, 40000], "width_px": [0, 200], "height_px": [200, 200]}])], {"front": self.meas()})

    def test_bad_input_raises(self):
        good, m = self.view(), {"front": self.meas()}
        for views in ([], None, [self.view("a"), self.view("a")], [self.view(landmarks=[])],
                      [{**good, "width": 0}], [{**good, "width": 200.0}], [{k: v for k, v in good.items() if k != "height"}],
                      [self.view(landmarks=[{"name": "E", "xy": [1, 1], "tolerance_px": 0}])],
                      [self.view(landmarks=[{"name": "E", "xy": [math.nan, 1], "tolerance_px": 3}])],
                      [self.view(landmarks=[{"name": "E", "xy": [500, 1], "tolerance_px": 3}])],
                      [self.view(landmarks=[{"name": "E", "xy": [1, 1], "tolerance_px": 3}] * 2)],
                      [self.view("../x")], [{**good, "width": 100}], [{**good, "reference": str(self.tmp / "none.png")}]):
            with self.assertRaises((ValueError, RuntimeError), msg=str(views)[:80]):
                self.run_check(views, m)
        save(self.tmp / "blank.png", np.zeros((200, 200), bool))
        with self.assertRaises(ValueError):
            self.run_check([{**good, "reference": str(self.tmp / "blank.png")}], m)
        with self.assertRaises(ValueError):
            self.run_check([good], [])


if __name__ == "__main__":
    unittest.main()
