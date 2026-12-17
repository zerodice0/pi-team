#!/usr/bin/env python3
"""External delivery gate for a 3D asset: lock the verification inputs, then measure the files.

    delivery_gate.py lock --spec SPEC.json --lock LOCK.json
    delivery_gate.py run --lock LOCK.json --blend X.blend --glb X.glb --out OUT
                         [--lock-sha256 HEX] [--repair /abs/exe | --repair-mesh] [--max-repairs N]

`lock` normalizes the spec (absolute reference paths, reference width/height), records the SHA-256
of the spec and of every reference picture, and prints the lock file's SHA-256 so the owner can pin
it. It never overwrites: an existing lock is only compared, and a changed or missing input (the source
spec file and the reference pictures included) fails.
`run` pins the lock's SHA-256 (--lock-sha256, else the hash of its first read) for the whole run,
re-verifies the lock before and after every measurement, measures the real BLEND and GLB in a fresh headless Blender through
inspect_delivery.py, checks the views with reference_checks.py, and writes OUT/report.json. Each
attempt keeps its files in OUT/attempt-NNN/ (inspection.json, reference.json, attempt.json). Running
again with the same OUT adds an attempt and compares it with the earlier ones.
spec.detail_review (optional; contract in detail_spec.py) names regions that are checked closely: the lock validates it
strictly (absolute image and mask paths, PNGs of the view's full size, crop, objects that are no outline shell, numbers),
records the hash of every region picture and asks detail_checks.validate_reference(region) about its contents. A run calls
detail_checks.check_details(spec, inspection["detail"], ATTEMPT/detail) and stores the report as reference["detail"]; a result
that is missing, inconsistent or not measured is never a pass. Every measurement of the same --out (a repair or a change by hand) is
also compared with the best earlier values and with the first measurement: a worse contour distance, IoU or lobe count, a region
that passed and fails now, or an object that vanished from an in-between, top or bottom view is a failure of that attempt. A
check-only run (no --repair) never replaces the files.
With --repair (an absolute path, and --max-repairs N, which is required) the executable is called as
[EXE, failure report, BLEND, GLB] without a shell after a failed attempt; the result is measured
again. --repair-mesh (instead of --repair; also needs --max-repairs) runs repair_mesh.py in Blender as
[BLENDER -b -t 2 --disable-autoexec BLEND --python-exit-code 1 -P repair_mesh.py -- FAILURE_JSON BLEND GLB],
and only when the failed attempt's QA names a mesh with uv_maps == 0 or loose_verts > 0; with nothing of that
kind it is not called and the run ends `unrepairable`.
Every repaired candidate is compared with the one it came from (candidate_selection.py: measured items and
values, one pixel of noise, no weights). It is kept only when nothing that passed fails now, no measured
value got worse by more than the noise and something is clearly better. Otherwise (`regressed`, `stalled`),
and on a repair error, missing files, a tool error or a changed lock, the preserved original pair is
restored (checked by SHA-256; a failed restore is `restore_error`). The loop also stops on: no change, a
changed lock, the same failure again, or N repairs.
report.json: "reference" and "inspection" are the full results of the selected attempt (the one whose files
are in place); every attempt keeps its own, with its repair, "judgment" (decision, regressions, improvements)
and "restore". "selection" names the selected attempt, the reason, the rejected attempts with their evidence,
the policy and whether the final BLEND/GLB hashes equal the selected attempt's. "improvement" counts error
messages per attempt (fewer is not the same as closer; compare the measured values).

Exit codes: 0 passed; 1 measured and not passed (failed, stalled, unchanged, limit, regressed, unrepairable);
2 not measured or not trusted (bad input, tool error, lock error, repair error, restore error, sync error).
"""
import argparse
import datetime
import hashlib
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import candidate_selection  # noqa: E402
import detail_spec  # noqa: E402
from visible_spec import PART_METRICS, validate_visible_parts  # noqa: E402
INSPECT = HERE / "inspect_delivery.py"
REPAIR_MESH = HERE / "repair_mesh.py"
SCHEMA = 1
VIEW_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}")  # inspect_delivery: the mask file name as it is
VIEW_REQUIRED = {"name", "azimuth_deg", "elevation_deg", "center", "ortho_scale", "reference"}
VIEW_KEYS = VIEW_REQUIRED | {"landmarks", "min_iou", "visible_parts"}
VISIBLE_KEYS = PART_METRICS
LANDMARK_REQUIRED = {"name", "object", "xy", "tolerance_px"}
LANDMARK_KEYS = LANDMARK_REQUIRED | {"anchor"}
ANCHORS = ("center", "left", "right")
SPEC_KEYS = {"collection", "views", "poses", "budget", "open_parts", "outline_parts", "required_objects", "detail_review"}
MAX_REPAIRS, DEFAULT_TIMEOUT = 10, 1800
EXIT = {"passed": 0, "failed": 1, "stalled": 1, "unchanged": 1, "limit": 1, "regressed": 1, "unrepairable": 1}  # others: 2


class GateError(Exception):
    """Bad input or a tool that could not run."""


class LockError(GateError):
    def __init__(self, problems):
        super().__init__("; ".join(problems))
        self.problems = problems


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256_json(value):
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def write_json(path, value):
    tmp = Path(f"{path}.tmp")
    tmp.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    os.replace(tmp, path)


def load_json(path, what):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError) as err:
        raise GateError(f"cannot read {what} {path}: {err}") from err


def png_size(path):
    with open(path, "rb") as handle:
        head = handle.read(24)
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        raise GateError(f"reference is not a PNG: {path}")
    return struct.unpack(">II", head[16:24])


def reject_empty(value, where):
    """An explicit empty value means the spec forgot something; leave the key out instead."""
    if value is None or value == "" or value == [] or value == {}:
        raise GateError(f"spec: empty value at {where}; omit the key instead")
    if isinstance(value, dict):
        for key, item in value.items():
            if key != "landmarks" or item != []:  # a view without feature points is allowed
                reject_empty(item, f"{where}.{key}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            reject_empty(item, f"{where}[{i}]")


def name_list(spec, key):
    items = spec.get(key)
    if items is not None and not (isinstance(items, list) and all(isinstance(n, str) for n in items)):
        raise GateError(f"spec.{key} must be a list of names")


def number(value, what, positive=False):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or (positive and value <= 0):
        raise GateError(f"{what} must be a finite {'positive ' if positive else ''}number, not {value!r}")
    return value


def count(value, what):
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise GateError(f"{what} must be a non-negative integer, not {value!r}")
    return value


def check_view(view, i, spec_path, refs):
    """Validate one view the way inspect_delivery and reference_checks use it, add width/height and the
    absolute reference path, record the reference hash in refs; return its landmark count."""
    if not isinstance(view, dict):
        raise GateError(f"spec.views[{i}] must be an object")
    name = view.get("name")
    if not isinstance(name, str) or not VIEW_NAME.fullmatch(name):
        raise GateError(f"spec.views[{i}]: name must match {VIEW_NAME.pattern} (it becomes a mask file name): {name!r}")
    if name.lower() in {n.lower() for n in refs}:
        raise GateError(f"spec.views: duplicate name {name}, also ignoring case")
    where = f"view {name}"
    missing = sorted(VIEW_REQUIRED - set(view))
    unknown = sorted(set(view) - VIEW_KEYS)
    if missing or unknown:
        raise GateError(f"{where}: missing keys {missing}, unknown keys {unknown}; "
                        f"the lock adds width and height itself; allowed {sorted(VIEW_KEYS)}")
    for key in ("azimuth_deg", "elevation_deg"):
        number(view[key], f"{where}: {key}")
    number(view["ortho_scale"], f"{where}: ortho_scale", positive=True)
    center = view["center"]
    if not isinstance(center, list) or len(center) != 3:
        raise GateError(f"{where}: center must be [x, y, z]")
    for value in center:
        number(value, f"{where}: center")
    if "min_iou" in view and not 0 < number(view["min_iou"], f"{where}: min_iou") <= 1:  # only when the user asked for a floor
        raise GateError(f"{where}: min_iou must be in (0, 1]")
    path = (spec_path.parent / view["reference"]).resolve() if isinstance(view["reference"], str) else None
    if not path or not path.is_file():
        raise GateError(f"{where}: reference missing: {path or view['reference']!r}")
    view["width"], view["height"] = png_size(path)
    view["reference"] = str(path)
    try:
        validate_visible_parts(view)
    except ValueError as err:
        raise GateError(str(err)) from err
    landmarks = view.get("landmarks", [])
    if not isinstance(landmarks, list):
        raise GateError(f"{where}: landmarks must be a list")
    seen = set()
    for j, mark in enumerate(landmarks):
        label = f"{where}: landmarks[{j}]"
        if not isinstance(mark, dict):
            raise GateError(f"{label} must be an object")
        missing = sorted(LANDMARK_REQUIRED - set(mark))
        unknown = sorted(set(mark) - LANDMARK_KEYS)
        if missing or unknown:
            raise GateError(f"{label}: missing keys {missing}, unknown keys {unknown}; allowed {sorted(LANDMARK_KEYS)}")
        for key in ("name", "object"):
            if not isinstance(mark[key], str) or not mark[key]:
                raise GateError(f"{label}: {key} must be a name")
        if mark["name"] in seen:
            raise GateError(f"{label}: duplicate landmark name {mark['name']}")
        seen.add(mark["name"])
        mark.setdefault("anchor", "center")
        if mark["anchor"] not in ANCHORS:
            raise GateError(f"{label}: anchor must be one of {list(ANCHORS)}")
        xy = mark["xy"]
        if not isinstance(xy, list) or len(xy) != 2:
            raise GateError(f"{label}: xy must be [x, y]")
        for value, size in zip(xy, (view["width"], view["height"])):
            if not 0 <= number(value, f"{label}: xy") <= size:
                raise GateError(f"{label}: xy {xy} lies outside the {view['width']}x{view['height']} reference")
        number(mark["tolerance_px"], f"{label}: tolerance_px", positive=True)
    refs[name] = {"path": str(path), "sha256": sha256_file(path)}
    return len(landmarks)


def normalize_spec(spec_path):
    """Return (spec with absolute references and sizes, {view: {path, sha256}})."""
    spec_path = Path(spec_path).resolve()
    spec = load_json(spec_path, "spec")
    if not isinstance(spec, dict):
        raise GateError("spec must be a JSON object")
    reject_empty(spec, "spec")
    unknown = sorted(set(spec) - SPEC_KEYS)
    if unknown:
        raise GateError(f"spec: unknown keys {unknown}; allowed {sorted(SPEC_KEYS)}")
    if not isinstance(spec.get("collection"), str):
        raise GateError("spec.collection (the exported asset collection) is required")
    if "budget" in spec and (not isinstance(spec["budget"], int) or isinstance(spec["budget"], bool) or spec["budget"] < 1):
        raise GateError("spec.budget must be a positive integer")
    if "poses" in spec and not isinstance(spec["poses"], dict):
        raise GateError("spec.poses must be an object")
    name_list(spec, "open_parts")
    name_list(spec, "outline_parts")
    name_list(spec, "required_objects")
    if set(spec.get("open_parts", [])) & set(spec.get("outline_parts", [])):
        raise GateError("spec: open_parts and outline_parts must not share an object; an outline shell has to be closed")
    refs, total = {}, 0
    views = spec.get("views")
    if views is not None and not isinstance(views, list):
        raise GateError("spec.views must be a list")
    for i, view in enumerate(views or []):
        total += check_view(view, i, spec_path, refs)
    if views and total == 0:
        raise GateError("spec.views: at least one view needs a landmark; omit views for a model without a reference")
    if "detail_review" in spec:
        try:
            detail_refs = detail_spec.normalize(spec, spec_path.parent, png_size, sha256_file)
        except ValueError as err:
            raise GateError(str(err)) from err
        problems = detail_lock_problems(spec, detail_refs)
        if problems:
            raise GateError("; ".join(problems))
        return spec, refs, spec_path, detail_refs
    return spec, refs, spec_path, None


_VALIDATED = set()  # region pictures already accepted by detail_checks.validate_reference in this process


def detail_lock_problems(spec, recorded):
    """The locked detail pictures against disk, then their contents through detail_checks.validate_reference(region);
    called only when something is locked, so a model without detail_review never needs detail_checks."""
    problems = detail_spec.verify_locked(spec, recorded, png_size, sha256_file)
    if problems or not spec.get("detail_review"):
        return problems
    try:
        import detail_checks
        for region in detail_spec.regions(spec):
            key = (sha256_json(region), recorded[region["name"]]["image"]["sha256"], recorded[region["name"]]["mask"]["sha256"])
            if key not in _VALIDATED:
                detail_checks.validate_reference(region)
                _VALIDATED.add(key)
    except ValueError as err:
        problems.append(f"detail reference rejected: {err}")
    except (ImportError, AttributeError, OSError) as err:
        problems.append(f"detail_checks.validate_reference is not usable: {err!r}")
    return problems


def verify_lock(path, pinned=None):
    """Return (lock, lock file sha256); raise LockError listing everything that changed."""
    path = Path(path)
    if not path.is_file():
        raise LockError([f"lock missing: {path}"])
    sha = sha256_file(path)
    problems = [f"lock file sha256 {sha} is not the pinned {pinned}"] if pinned and sha != pinned else []
    try:
        lock = json.loads(path.read_text())
        spec, refs = lock["spec"], lock["references"]
        if lock["schema"] != SCHEMA:
            problems.append(f"lock schema {lock['schema']} is not {SCHEMA}")
        if sha256_json(spec) != lock["spec_sha256"]:
            problems.append("locked spec no longer matches its recorded sha256")
        views = {v["name"]: v for v in spec.get("views", [])}
    except (ValueError, KeyError, TypeError, AttributeError) as err:
        raise LockError(problems + [f"lock unreadable or incomplete: {err!r}"]) from err
    source = lock.get("source") or {}
    if not Path(source.get("path", "")).is_file():
        problems.append(f"source spec missing: {source.get('path')}")
    elif sha256_file(source["path"]) != source.get("sha256"):
        problems.append(f"source spec changed after locking: {source['path']}")
    if set(views) != set(refs):
        problems.append(f"lock references {sorted(refs)} differ from spec views {sorted(views)}")
    for name, ref in refs.items():
        file = Path(ref["path"])
        if not file.is_file():
            problems.append(f"reference {name} missing: {file}")
        elif sha256_file(file) != ref["sha256"]:
            problems.append(f"reference {name} changed: {file}")
        elif name in views and (views[name].get("reference") != ref["path"] or [views[name].get("width"), views[name].get("height")] != list(png_size(file))):
            problems.append(f"reference {name} size or path no longer matches the locked view")
    problems += detail_lock_problems(spec, lock.get("detail_references"))
    if problems:
        raise LockError(problems)
    return lock, sha


def cmd_lock(args):
    spec, refs, spec_path, detail_refs = normalize_spec(args.spec)
    doc = {"schema": SCHEMA, "created_utc": now(), "source": {"path": str(spec_path), "sha256": sha256_file(spec_path)},
           "spec_sha256": sha256_json(spec), "spec": spec, "references": refs}
    if detail_refs:
        doc["detail_references"] = detail_refs
    lock = Path(args.lock).resolve()
    if lock.exists():
        old, sha = verify_lock(lock)  # also fails when the source spec file changed or went missing
        changes = [f"spec.{k} changed" for k in sorted(SPEC_KEYS) if old["spec"].get(k) != spec.get(k)]
        changes += [f"reference {n} changed" for n in sorted(refs) if old["references"].get(n) != refs[n]]
        if old.get("detail_references") != doc.get("detail_references"):
            changes.append("detail references changed")
        if changes:
            raise LockError(["lock exists and differs, not overwritten: " + ", ".join(changes)])
        state = "unchanged"
    else:
        lock.parent.mkdir(parents=True, exist_ok=True)
        with open(lock, "x") as handle:
            handle.write(json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n")
        state, sha = "created", sha256_file(lock)
    print(json.dumps({"lock": str(lock), "state": state, "sha256": sha, "spec_sha256": doc["spec_sha256"]}))
    return 0


def tail(path, size=2000):
    try:
        return Path(path).read_text(errors="replace")[-size:]
    except OSError:
        return ""


def list_of_str(value, what):
    if not isinstance(value, list) or not all(isinstance(e, str) for e in value):
        raise GateError(f"{what} must be a list of strings")
    return value


def verify_visible_parts(spec, measured, ref):
    """The locked visible_parts ranges against what the inspection measured and reference_checks reported.
    Anything missing or inconsistent is untrusted (GateError), never a pass and never replaced by zeros."""
    for view in spec.get("views") or []:
        wanted, name = view.get("visible_parts"), view["name"]
        if not wanted:
            continue
        found = (measured.get(name) or {}).get("visible_parts") if isinstance(measured.get(name), dict) else None
        reported = ((ref.get("views") or {}).get(name) or {}).get("visible_parts")
        if not isinstance(found, dict) or not isinstance(reported, dict):
            raise GateError(f"view {name}: visible_parts were not measured or not reported")
        for item in wanted:
            obj = item["object"]
            where = f"view {name} visible part {obj}"
            got, row = found.get(obj), reported.get(obj)
            if not isinstance(got, dict) or not isinstance(row, dict):
                raise GateError(f"{where}: no measurement; an object that is absent is an error, not zeros")
            values = {key: got.get(key) for key in VISIBLE_KEYS}
            for key, value in values.items():
                count(value, f"{where}: measured {key}")
            area, width, height = values["area_px"], values["width_px"], values["height_px"]
            if len({area == 0, width == 0, height == 0}) != 1 or area > width * height \
                    or width > view["width"] or height > view["height"]:
                raise GateError(f"{where}: measured {values} is not a possible visible part in a {view['width']}x{view['height']} view")
            if any(row.get(key) != value for key, value in values.items()):
                raise GateError(f"{where}: reference_checks reports other numbers than the inspection measured")
            if not isinstance(row.get("pass"), bool) or not isinstance(row.get("errors"), list) or not all(isinstance(e, str) for e in row["errors"]):
                raise GateError(f"{where}: reference_checks gave no pass flag and error list")
            expected = {key: item[key] for key in VISIBLE_KEYS if key in item}
            if row.get("expected") != expected:
                raise GateError(f"{where}: reference_checks used the ranges {row.get('expected')}, the lock says {expected}")
            ok = all(item[key][0] <= values[key] <= item[key][1] for key in expected)
            if row["pass"] != ok or (ok and row["errors"]) or (not ok and not row["errors"]):
                raise GateError(f"{where}: reference_checks says pass={row['pass']} with {len(row['errors'])} errors, "
                                f"the lock's ranges say pass={ok} for {values}")


def history_checks(attempts):
    """(index, checks) of the earlier attempts whose files were kept: not a repair that was rejected and restored, and not a
    change by hand that was rejected for a detail regression (it would lower the bar for the next one)."""
    return [(a["index"], a["checks"]) for a in attempts
            if a.get("status") in ("failed", "passed") and isinstance(a.get("checks"), dict)
            and not (a.get("judgment") and a["judgment"].get("decision") != "adopt")
            and not a.get("detail_history")]  # a measurement that was itself rejected for its detail regression is no reference


def run_detail(spec, found, directory):
    """Measure spec.detail_review through detail_checks and verify what came back; GateError when it cannot be trusted.
    Returns None when the inspection itself failed before it could render the regions (its errors say why)."""
    detail = found.get("detail")
    if not isinstance(detail, dict):
        if found["errors"]:
            return None
        raise GateError("inspection.json has no detail measurement although spec.detail_review is set")
    exists = Path.is_file
    try:
        detail_spec.verify_extra(spec, detail, directory, exists)
        import detail_checks
        out = directory / "detail"
        out.mkdir(exist_ok=True)
        report = detail_checks.check_details(spec, detail, out)
        detail_spec.verify_report(spec, report, directory, exists)
    except ValueError as err:
        raise GateError(f"detail: {err}") from err
    return report


def detail_history(att, attempts):
    """Errors for a detail measurement that is worse than the best earlier one or than the first one of this --out."""
    prior = history_checks(attempts)
    found = candidate_selection.detail_regressions([checks for _, checks in prior], att["checks"])
    if not found:
        return []
    att["detail_history"] = {"first_attempt": prior[0][0], "compared_with_attempts": [i for i, _ in prior], "regressions": found}
    return [f"detail regression against the {e['against']} measurement: {e['label']}: {e['reason']}" for e in found]


def measure(ctx, att, directory, spec, attempts=()):
    """Fill att with the measurement of the files as they are now; raise on anything untrustworthy."""
    spec_json = directory / "spec.json"
    write_json(spec_json, spec)
    log = directory / "blender.log"
    cmd = [ctx.blender, "-b", "-t", "2", "--disable-autoexec", str(ctx.blend), "--python-exit-code", "1",
           "-P", str(INSPECT), "--", "--spec", str(spec_json), "--glb", str(ctx.glb), "--out", str(directory)]
    att["command"] = cmd
    try:
        with open(log, "wb") as out:
            done = subprocess.run(cmd, cwd=directory, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, timeout=ctx.timeout)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise GateError(f"Blender did not run to completion: {err}") from err
    if done.returncode:
        raise GateError(f"Blender exited {done.returncode}: ...{tail(log)}")
    if (sha256_file(ctx.blend), sha256_file(ctx.glb)) != (att["blend_sha256"], att["glb_sha256"]):
        raise GateError("BLEND or GLB changed while it was measured")
    found = load_json(directory / "inspection.json", "inspection output")
    if not isinstance(found, dict) or not isinstance(found.get("measured"), dict):
        raise GateError("inspection.json has no measured object")
    att["inspection"] = found
    errors = [f"inspection: {e}" for e in list_of_str(found.get("errors"), "inspection errors")]
    warnings = [f"inspection: {w}" for w in list_of_str(found.get("warnings"), "inspection warnings")]
    if spec.get("views"):
        from reference_checks import check_views
        (directory / "reference").mkdir(exist_ok=True)
        ref = check_views(spec["views"], found["measured"], directory / "reference")
        if not isinstance(ref, dict):
            raise GateError("reference_checks.check_views did not return a dict")
        write_json(directory / "reference.json", ref)
        verify_visible_parts(spec, found["measured"], ref)
        errors += [f"reference: {e}" for e in list_of_str(ref.get("errors"), "reference errors")]
        warnings += [f"reference: {w}" for w in list_of_str(ref.get("warnings"), "reference warnings")]
        if spec.get("detail_review"):
            detail = run_detail(spec, found, directory)
            if detail is None:
                errors.append("detail: not measured, the inspection stopped before it rendered the regions (see the inspection errors)")
            else:
                ref["detail"] = detail
                errors += [f"detail: {e}" for e in detail["errors"]]
                warnings += [f"detail: {w}" for w in detail["warnings"]]
                write_json(directory / "reference.json", ref)  # with the detail report
        att["reference"] = ref
    elif spec.get("detail_review"):
        raise GateError("spec.detail_review needs spec.views")
    verify_lock(ctx.lock, ctx.pinned)  # the inputs must not move while measuring
    att["checks"] = candidate_selection.extract(spec, found, att.get("reference"), errors)
    if spec.get("detail_review"):
        errors += detail_history(att, attempts)
        att["checks"]["kinds"] = sorted({candidate_selection.normalize(e) for e in errors})
    att.update(errors=errors, warnings=warnings, signature=sha256_json(sorted(errors)), status="failed" if errors else "passed")


def attempt(ctx, attempts, after=None):
    index = len(attempts)
    directory = ctx.out / f"attempt-{index:03d}"
    directory.mkdir()
    att = {"index": index, "dir": str(directory), "started_utc": now(), "status": "running", "after_repair_of": after, "lock_sha256": ctx.pinned,
           "blend_sha256": sha256_file(ctx.blend), "glb_sha256": sha256_file(ctx.glb), "errors": [], "warnings": []}
    same = next((a for a in reversed(attempts) if a["status"] == "failed"), None)
    try:
        lock, _ = verify_lock(ctx.lock, ctx.pinned)
        if same and (same["blend_sha256"], same["glb_sha256"]) == (att["blend_sha256"], att["glb_sha256"]):
            att.update(status="unchanged", same_as=same["index"], errors=same["errors"], signature=same["signature"])
        else:
            measure(ctx, att, directory, lock["spec"], attempts)
    except LockError as err:
        att.update(status="lock_error", errors=err.problems)
    except (GateError, OSError, ValueError, ImportError, subprocess.SubprocessError) as err:  # not measured is never a pass
        att.update(status="tool_error", errors=[f"{type(err).__name__}: {err}"])
    prev = next((a for a in reversed(attempts) if a["status"] in ("failed", "passed")), None)
    if att["status"] in ("failed", "passed"):
        if prev:
            old, new = prev["errors"], att["errors"]
            att["progress"] = {"against": prev["index"], "error_count_before": len(old), "error_count_after": len(new),
                               "error_count": "fewer" if len(new) < len(old) else "more" if len(new) > len(old) else "same",
                               "resolved": [e for e in old if e not in new], "new": [e for e in new if e not in old]}
        att["stalled"] = att["status"] == "failed" and any(a["status"] == "failed" and a["signature"] == att["signature"] for a in attempts)
    att["finished_utc"] = now()
    write_json(directory / "attempt.json", att)
    return att


def load_history(out, pinned):
    """Earlier attempts of this --out; every one must have been measured under the same pinned lock."""
    attempts = []
    for path in sorted(out.glob("attempt-*")):
        if not re.fullmatch(r"attempt-\d{3}", path.name) or int(path.name[8:]) != len(attempts):
            raise GateError(f"{out} has an unexpected entry {path.name}; use an empty or earlier gate directory")
        found = load_json(path / "attempt.json", "earlier attempt")
        sha = found.get("lock_sha256") if isinstance(found, dict) else None
        if pinned and sha != pinned and not (sha is None and found.get("status") == "lock_error"):  # no lock: this run fails as lock_error
            raise GateError(f"{path.name} in {out} was recorded under another lock ({sha}), this run is pinned to {pinned}; use a new --out")
        attempts.append(found)
    return attempts


def mesh_targets(att):
    """The meshes of the last inspection that repair_mesh.py can fix: no UV map, or loose vertices."""
    qa = (att.get("inspection") or {}).get("qa")
    objects = qa.get("objects") if isinstance(qa, dict) else None
    found = []
    for name, metrics in sorted((objects or {}).items()):
        if not isinstance(metrics, dict):
            continue
        uv, loose = metrics.get("uv_maps"), metrics.get("loose_verts")
        if uv == 0 or (isinstance(loose, int) and loose > 0):
            found.append({"object": name, "uv_maps": uv, "loose_verts": loose})
    return found


def repair_command(ctx, failure):
    if ctx.repair:
        return [ctx.repair, str(failure), str(ctx.blend), str(ctx.glb)]
    return [ctx.blender, "-b", "-t", "2", "--disable-autoexec", str(ctx.blend), "--python-exit-code", "1",
            "-P", str(REPAIR_MESH), "--", str(failure), str(ctx.blend), str(ctx.glb)]


def repair(ctx, att, targets):
    """Preserve the failed candidate, hand the failure report to the repair, keep what it left; return None or an error."""
    directory = Path(att["dir"])
    keep = directory / "candidate"
    keep.mkdir()
    shutil.copy2(ctx.blend, keep / ctx.blend.name)
    shutil.copy2(ctx.glb, keep / ctx.glb.name)
    att["candidate"] = str(keep)
    failure = directory / "failure.json"
    last = {k: att[k] for k in ("inspection", "reference") if k in att}
    write_json(failure, {"schema": SCHEMA, "status": "failed", "attempt": att["index"], "attempt_dir": att["dir"],
                         "blend": str(ctx.blend), "glb": str(ctx.glb), "errors": att["errors"], "warnings": att["warnings"],
                         "lock": str(ctx.lock), "mesh_targets": targets, **last})
    log = directory / "repair.log"
    command = repair_command(ctx, failure)
    att["repair"] = {"mode": "mesh" if ctx.mesh else "exe", "exe": ctx.repair, "command": command, "failure_report": str(failure),
                     "log": str(log), "exit": None}
    try:
        with open(log, "wb") as out:
            done = subprocess.run(command, cwd=directory, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, timeout=ctx.timeout)
        att["repair"]["exit"] = done.returncode
        return f"repair exited {done.returncode}: ...{tail(log)}" if done.returncode else None
    except (OSError, subprocess.TimeoutExpired) as err:
        return f"repair did not run to completion: {err}"
    finally:
        try:  # what the repair left, kept even when it is rejected and the original is restored
            if ctx.blend.is_file() and ctx.glb.is_file():
                result = directory / "repaired"
                result.mkdir(exist_ok=True)
                shutil.copy2(ctx.blend, result / ctx.blend.name)
                shutil.copy2(ctx.glb, result / ctx.glb.name)
                att["repair"]["result"] = str(result)
        except OSError as err:
            att["repair"]["result_error"] = str(err)
        write_json(directory / "attempt.json", att)


def restore(ctx, base):
    """Put the pair preserved before the repair back and verify it by SHA-256; return None or the problem.
    Both files are staged next to their destinations first, so a failure to stage changes nothing."""
    keep = Path(base["candidate"])
    pairs = ((keep / ctx.blend.name, ctx.blend, base["blend_sha256"]), (keep / ctx.glb.name, ctx.glb, base["glb_sha256"]))
    staged = []
    try:
        for source, target, sha in pairs:
            if sha256_file(source) != sha:
                return f"the preserved {source} no longer matches the recorded hash"
            tmp = target.with_name(f".{target.name}.restore")
            staged.append(tmp)
            shutil.copy2(source, tmp)
            if sha256_file(tmp) != sha:
                return f"the copy of {source} is not identical"
        for tmp, (_, target, sha) in zip(staged, pairs):
            os.replace(tmp, target)
            if sha256_file(target) != sha:
                return f"{target} does not match the preserved hash after restoring"
    except OSError as err:
        return f"{type(err).__name__}: {err}"
    finally:
        for tmp in staged:
            tmp.unlink(missing_ok=True)
    return None


def give_up(ctx, attempts, base, status, reason):
    """End the run on a candidate that must not stay: put the original pair back first."""
    problem = restore(ctx, base)
    record = {"to_attempt": base["index"], "ok": problem is None, "problem": problem,
              "blend_sha256": base["blend_sha256"], "glb_sha256": base["glb_sha256"]}
    for att in {base["index"]: base, attempts[-1]["index"]: attempts[-1]}.values():
        att["restore"] = record
        if Path(att["dir"]).is_dir():
            write_json(Path(att["dir"]) / "attempt.json", att)
    if problem:
        return "restore_error", f"{reason}; the original pair of attempt {base['index']} could not be restored: {problem}"
    return status, f"{reason}; BLEND and GLB were restored to attempt {base['index']}"


def judge(base, att, origin):
    """Compare a repaired attempt with the one it came from (and the first of the run) on measured items."""
    verdict = candidate_selection.decide(base["checks"], att["checks"], origin["checks"] if origin is not base else None)
    return {"against": base["index"], "origin": origin["index"], **verdict}


def settle(ctx, attempts):
    """The measure and repair loop; return (status, reason)."""
    base = origin = None  # base: the attempt the last repair started from; origin: the first measured attempt
    repairs = 0
    while True:
        if base is not None and not (ctx.blend.is_file() and ctx.glb.is_file()):
            return give_up(ctx, attempts, base, "repair_error", f"BLEND or GLB is missing after the repair of attempt {base['index']}")
        att = attempt(ctx, attempts, base["index"] if base else None)
        attempts.append(att)
        status = att["status"]
        if base is not None and status in ("passed", "failed"):
            att["judgment"] = verdict = judge(base, att, origin)
            write_json(Path(att["dir"]) / "attempt.json", att)
            if verdict["decision"] != "adopt":
                shown = "; ".join(f"{e['label']}: {e['reason']}" for e in verdict["regressions"][:3])
                why = (f"attempt {att['index']} is worse than attempt {base['index']} and was not adopted: {shown}"
                       if verdict["regressions"] else
                       f"attempt {att['index']} is not clearly better than attempt {base['index']}: nothing measured improved by more than a pixel of noise")
                return give_up(ctx, attempts, base, "regressed" if verdict["regressions"] else "stalled", why)
        if status == "passed":
            return "passed", "every check passed on the measured files"
        if status == "unchanged":
            return "unchanged", f"BLEND and GLB are identical to failed attempt {att['same_as']}; change them before measuring again"
        if status != "failed":
            reason = "; ".join(att["errors"])
            return give_up(ctx, attempts, base, status, reason) if base is not None else (status, reason)
        if att["stalled"]:
            return "stalled", "the same failures as an earlier attempt; change the approach, not just the numbers"
        if not (ctx.repair or ctx.mesh):
            return "failed", "fix the listed errors, then run again with the same --out"
        targets = mesh_targets(att)
        if ctx.mesh and not targets:
            return "unrepairable", "no mesh has uv_maps == 0 or loose vertices in the QA, so repair_mesh.py was not called; fix the listed errors another way"
        if repairs >= ctx.max_repairs:
            return "limit", f"still failing after {ctx.max_repairs} repairs"
        problem = repair(ctx, att, targets)
        repairs += 1
        if problem:
            return give_up(ctx, attempts, att, "repair_error", problem)
        base, origin = att, origin or att


def selection(ctx, attempts, status):
    """Which attempt's files are in place now and why; the hashes must belong to a measured attempt."""
    blend = sha256_file(ctx.blend) if ctx.blend.is_file() else None
    glb = sha256_file(ctx.glb) if ctx.glb.is_file() else None
    chosen = next((a for a in reversed(attempts) if a["status"] in ("failed", "passed") and (a["blend_sha256"], a["glb_sha256"]) == (blend, glb)), None)
    rejected = [{"attempt": a["index"], "against": a["judgment"]["against"], "decision": a["judgment"]["decision"], "status": a["status"],
                 "regressions": a["judgment"]["regressions"], "improvements": a["judgment"]["improvements"],
                 "repaired_files": attempts[a["judgment"]["against"]].get("repair", {}).get("result")}
                for a in attempts if a.get("judgment") and a["judgment"]["decision"] != "adopt"]
    adopted = [a["index"] for a in attempts if a.get("judgment") and a["judgment"]["decision"] == "adopt"]
    if chosen is None:
        why = "the files in place are not the files of any measured attempt"
    else:
        why = f"attempt {chosen['index']} ({chosen['status']}) holds the files in place"
        if chosen["index"] in adopted:
            why += "; adopted: nothing measured got worse and " + "; ".join(e["label"] for e in chosen["judgment"]["improvements"][:3]) + " improved"
        if rejected:
            why += "; rejected and restored: " + ", ".join(f"attempt {r['attempt']} ({r['decision']})" for r in rejected)
    return {"selected_attempt": chosen["index"] if chosen else None, "reason": why, "adopted_attempts": adopted, "rejected": rejected,
            "final_blend_sha256": blend, "final_glb_sha256": glb, "in_sync": chosen is not None,
            "policy": candidate_selection.POLICY if ctx.repair or ctx.mesh else None}


def build_report(ctx, attempts, status, reason, lock_sha, chosen):
    measured = [a for a in attempts if "inspection" in a]
    counts = [len(a["errors"]) for a in attempts if a["status"] in ("failed", "passed")]
    mode = "mesh" if ctx.mesh else "exe" if ctx.repair else None
    report = {"schema": SCHEMA, "status": status, "ok": status == "passed", "reason": reason, "finished_utc": now(),
              "lock": {"path": str(ctx.lock), "sha256": lock_sha, "pinned_by_owner": ctx.owner_pin},
              "blend": str(ctx.blend), "glb": str(ctx.glb),
              "blend_sha256": chosen["final_blend_sha256"], "glb_sha256": chosen["final_glb_sha256"],
              "repair": {"mode": mode, "exe": ctx.repair, "script": str(REPAIR_MESH) if ctx.mesh else None, "max_repairs": ctx.max_repairs} if mode else None,
              "selection": chosen,
              "improvement": {"metric": "number of error messages per measured attempt", "errors_per_attempt": counts,
                              "fewer_errors": len(counts) > 1 and counts[-1] < counts[0]},
              "errors": attempts[-1]["errors"] if attempts else [reason], "warnings": attempts[-1]["warnings"] if attempts else [],
              "scripts": {p.name: sha256_file(p) for p in sorted(HERE.glob("*.py"))},
              "attempts": attempts}
    source = attempts[chosen["selected_attempt"]] if chosen["selected_attempt"] is not None else measured[-1] if measured else None
    if source is not None and "inspection" in source:
        report["inspection"] = source["inspection"]
        if "reference" in source:
            report["reference"] = source["reference"]
    if chosen["selected_attempt"] is not None:
        report["errors"], report["warnings"] = source["errors"], source["warnings"]
    return report


def cmd_run(args):
    if args.repair and args.repair_mesh:
        raise GateError("--repair and --repair-mesh exclude each other")
    if not os.path.isabs(args.repair or "/"):
        raise GateError("--repair must be an absolute path to an executable file")
    if args.repair and not (os.path.isfile(args.repair) and os.access(args.repair, os.X_OK)):
        raise GateError(f"--repair is not an executable file: {args.repair}")
    if args.repair_mesh and not REPAIR_MESH.is_file():
        raise GateError(f"--repair-mesh needs {REPAIR_MESH}")
    repairing = bool(args.repair or args.repair_mesh)
    if repairing != (args.max_repairs is not None):
        raise GateError("--repair or --repair-mesh and --max-repairs go together; name the number of repairs explicitly")
    max_repairs = args.max_repairs
    if repairing and not 1 <= max_repairs <= MAX_REPAIRS:
        raise GateError(f"--max-repairs must be 1..{MAX_REPAIRS}")
    ctx = argparse.Namespace(lock=Path(args.lock).resolve(), blend=Path(args.blend).resolve(), glb=Path(args.glb).resolve(),
                             out=Path(args.out).resolve(), pinned=args.lock_sha256, owner_pin=args.lock_sha256 is not None, repair=args.repair,
                             mesh=args.repair_mesh, max_repairs=max_repairs if repairing else None, blender=args.blender, timeout=args.timeout)
    for label, path in (("BLEND", ctx.blend), ("GLB", ctx.glb)):
        if not path.is_file():
            raise GateError(f"{label} not found: {path}")
    if ctx.blend.name == ctx.glb.name:
        raise GateError("BLEND and GLB must have different file names (the original pair is kept under those names)")
    if ctx.pinned is None and ctx.lock.is_file():
        ctx.pinned = sha256_file(ctx.lock)  # the first read is the lock for every retry
    ctx.out.mkdir(parents=True, exist_ok=True)
    attempts = load_history(ctx.out, ctx.pinned)
    (ctx.out / "report.json").unlink(missing_ok=True)  # derived from the attempts; never leave a stale verdict
    status, reason = settle(ctx, attempts)
    chosen = selection(ctx, attempts, status)
    if status == "passed" and chosen["selected_attempt"] != attempts[-1]["index"]:
        status, reason = "sync_error", f"the files in place are not the files measured as passed ({chosen['reason']})"
    try:
        _, lock_sha = verify_lock(ctx.lock, ctx.pinned)
    except LockError:
        lock_sha = sha256_file(ctx.lock) if ctx.lock.is_file() else None
    report = build_report(ctx, attempts, status, reason, lock_sha, chosen)
    write_json(ctx.out / "report.json", report)
    print(json.dumps({"status": status, "ok": status == "passed", "reason": reason, "report": str(ctx.out / "report.json"),
                      "attempts": len(attempts), "selected_attempt": chosen["selected_attempt"], "errors": report["errors"][:5]}))
    return EXIT.get(status, 2)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    lock = sub.add_parser("lock", help="create or check the lock")
    lock.add_argument("--spec", required=True)
    lock.add_argument("--lock", required=True)
    run = sub.add_parser("run", help="measure the files and write OUT/report.json")
    run.add_argument("--lock", required=True)
    run.add_argument("--lock-sha256", help="SHA-256 the owner pinned for the lock file")
    run.add_argument("--blend", required=True)
    run.add_argument("--glb", required=True)
    run.add_argument("--out", required=True)
    repair = run.add_mutually_exclusive_group()
    repair.add_argument("--repair", help="absolute path of an executable called as EXE FAILURE_REPORT BLEND GLB")
    repair.add_argument("--repair-mesh", action="store_true", help="run repair_mesh.py in Blender on QA meshes with no UV map or loose vertices")
    run.add_argument("--max-repairs", type=int, help=f"required with --repair or --repair-mesh: repairs allowed, 1..{MAX_REPAIRS}")
    run.add_argument("--blender", default="blender")
    run.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="seconds allowed for each Blender or repair process")
    args = parser.parse_args(argv)
    try:
        return cmd_lock(args) if args.command == "lock" else cmd_run(args)
    except GateError as err:
        print(f"delivery_gate: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # keep exit code 1 for "measured and not passed"
        traceback.print_exc()
        sys.exit(2)
