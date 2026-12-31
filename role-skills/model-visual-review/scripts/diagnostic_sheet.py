#!/usr/bin/env python3
"""One diagnostic picture for a correction round: every view before and after, a heat map and zoomed crops.

usage: diagnostic_sheet.py --view NAME BEFORE.png AFTER.png [--view ...] --out sheet.png [--report report.json]

Give both renders of a view the same camera, size, light and samples. Each row of the sheet is one view: before,
after, heat map, then the changed area before and after at the same zoom.

The report holds, per view, `silhouette_iou`, `silhouette_px` (outline pixels that differ), `changed_px` (pixels
whose colour differs by more than --threshold) and `changed_box` [x, y, w, h]. They are diagnostics: they say where
to look, not whether the change is right. `silhouette_iou` is null, with the reason in `note`, when the model cannot
be told from the background; render with a transparent film or a flat background then.

Exit 0 = sheet written; 2 = bad input. Needs cv2 and numpy.
"""
import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np

CELL = 256
LABEL = 20
ALPHA_MIN = 8  # Baku's transparent film leaves a few levels of alpha noise in the background
BACKGROUND_TOLERANCE = 14


def read(path):
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"cannot read {path}")
    if img.dtype != np.uint8:
        raise ValueError(f"{path}: expected an 8-bit image, got {img.dtype}")
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    return img


def silhouette(img):
    """Mask of the model, or (None, reason) when it cannot be told from the background."""
    if img.shape[2] == 4 and img[:, :, 3].min() <= ALPHA_MIN:
        mask = img[:, :, 3] > ALPHA_MIN
    else:
        rgb = img[:, :, :3].astype(np.int16)
        border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
        background = np.median(border, axis=0)
        off = np.abs(border - background).max(axis=1) > BACKGROUND_TOLERANCE
        if off.mean() > 0.25:
            return None, "background is not flat"
        mask = np.abs(rgb - background).max(axis=2) > BACKGROUND_TOLERANCE
    if not mask.any():
        return None, "no model found"
    if mask.all():
        return None, "the model fills the whole frame"
    return mask, None


def on_grey(img):
    if img.shape[2] == 3:
        return img
    alpha = img[:, :, 3:4].astype(np.float32) / 255.0
    return (img[:, :, :3] * alpha + 96.0 * (1.0 - alpha)).round().astype(np.uint8)


def fit(img, interpolation=cv2.INTER_AREA):
    """Scale into one square cell, keeping the aspect ratio."""
    h, w = img.shape[:2]
    scale = CELL / max(h, w)
    size = (max(1, round(w * scale)), max(1, round(h * scale)))
    cell = np.zeros((CELL, CELL, 3), np.uint8)
    x, y = (CELL - size[0]) // 2, (CELL - size[1]) // 2
    cell[y:y + size[1], x:x + size[0]] = cv2.resize(img, size, interpolation=interpolation)
    return cell


def crop_box(box, shape):
    """The changed box with a margin, as a square kept inside the frame where it fits."""
    x, y, w, h = box
    height, width = shape[:2]
    side = max(w, h, 48) + 24
    sw, sh = min(side, width), min(side, height)
    x0 = min(max(x + w // 2 - sw // 2, 0), width - sw)
    y0 = min(max(y + h // 2 - sh // 2, 0), height - sh)
    return x0, y0, sw, sh


def compare(before, after, threshold):
    """Measurements and the five cells of one view."""
    if before.shape[:2] != after.shape[:2]:
        raise ValueError(f"sizes differ: {before.shape[1]}x{before.shape[0]} and {after.shape[1]}x{after.shape[0]}")
    a, b = on_grey(before), on_grey(after)
    delta = cv2.GaussianBlur(cv2.absdiff(a, b).max(axis=2), (3, 3), 0)
    changed = (delta > threshold).astype(np.uint8)
    row = {"silhouette_iou": None, "silhouette_px": None, "changed_px": int(changed.sum()), "changed_box": None}
    (ma, why_a), (mb, why_b) = silhouette(before), silhouette(after)
    if ma is None or mb is None:
        row["note"] = "; ".join(f"{n}: {w}" for n, w in (("before", why_a), ("after", why_b)) if w)
    else:
        differs = ma ^ mb
        row["silhouette_iou"] = round(float((ma & mb).sum() / (ma | mb).sum()), 4)
        row["silhouette_px"] = int(differs.sum())
    heat = cv2.applyColorMap(cv2.convertScaleAbs(delta, alpha=3), cv2.COLORMAP_TURBO)
    zoom = [np.zeros((CELL, CELL, 3), np.uint8)] * 2
    if changed.any():
        row["changed_box"] = [int(v) for v in cv2.boundingRect(changed)]
        x, y, w, h = crop_box(row["changed_box"], a.shape)
        zoom = [fit(img[y:y + h, x:x + w], cv2.INTER_CUBIC) for img in (a, b)]
    return row, [fit(a), fit(b), fit(heat), *zoom]


def label(name, row):
    if row["silhouette_iou"] is None:
        outline = "silhouette n/a"
    else:
        outline = f"silhouette IoU {row['silhouette_iou']:.4f} ({row['silhouette_px']} px)"
    return f"{name}: {outline}, changed {row['changed_px']} px | before | after | heat | zoom before | zoom after"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Before/after diagnostic sheet over several views.")
    ap.add_argument("--view", nargs=3, action="append", required=True, metavar=("NAME", "BEFORE", "AFTER"))
    ap.add_argument("--out", required=True)
    ap.add_argument("--report")
    ap.add_argument("--threshold", type=int, default=12, help="colour difference (0-255) that counts as a change")
    args = ap.parse_args(argv)
    names = [v[0] for v in args.view]
    if len(set(names)) != len(names):
        ap.error("view names must differ")
    report, rows = {}, []
    try:
        for name, before, after in args.view:
            try:
                report[name], cells = compare(read(before), read(after), args.threshold)
            except ValueError as exc:
                raise ValueError(f"view {name}: {exc}") from None
            head = np.full((LABEL, CELL * len(cells), 3), 32, np.uint8)
            cv2.putText(head, label(name, report[name]), (6, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (235, 235, 235), 1, cv2.LINE_AA)
            rows += [head, np.hstack(cells)]
        for path in filter(None, (args.out, args.report)):
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        if not cv2.imwrite(args.out, np.vstack(rows)):
            raise ValueError(f"cannot write {args.out}")
    except (ValueError, cv2.error) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    text = json.dumps({"views": report, "sheet": args.out}, indent=2)
    if args.report:
        Path(args.report).write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
