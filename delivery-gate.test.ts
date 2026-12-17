import './test-isolation.ts';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const gate = join(import.meta.dirname, 'role-skills', 'model-delivery-checks', 'scripts', 'delivery_gate.py');
const dir = mkdtempSync(join(tmpdir(), 'pi-team-delivery-gate-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const python = spawnSync('python3', ['--version']);
const skip = python.status === 0 ? false : 'python3 is not available';

// A fake Blender: the "blend" file holds the number of errors to report; it logs its arguments.
const blender = join(dir, 'blender');
writeFileSync(blender, `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
open(sys.argv[0] + '.argv', 'w').write(json.dumps(args))
blend = args[args.index('--disable-autoexec') + 1]
out = args[args.index('--out') + 1]
text = open(blend).read().strip()
if text == 'crash':
    sys.exit(1)
errors = ['bad ' + 'abcdefghij'[i] for i in range(int(text.split()[0]))]
json.dump({'errors': errors, 'warnings': [], 'measured': {'n': len(errors)}}, open(out + '/inspection.json', 'w'))
`);
chmodSync(blender, 0o755);
function script(name: string, body: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env python3\nimport json, sys\nreport, blend, glb = sys.argv[1:]\nn = int(open(blend).read().split()[0])\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
const shrink = script('shrink', "assert json.load(open(report))['inspection']['measured']['n'] == n\nopen(blend, 'w').write(str(n - 1) + ' fixed')");
const tamper = script('tamper', "open(json.load(open(report))['lock'], 'a').write(' ')");
const idle = script('idle', 'pass');
const broken = script('broken', 'sys.exit(3)');

interface Case { spec: string; lock: string; blend: string; glb: string; out: string; ref: string }
// A complete view as the lock requires it; `extra` overrides or adds keys.
const eye = [{ name: 'Eye', object: 'Eye', xy: [1, 1], tolerance_px: 5 }];
const view = (name: string, extra: object = {}) => ({ name, azimuth_deg: 0, elevation_deg: 0, center: [0, 0, 0.5], ortho_scale: 1.2, reference: 'front.png', ...extra });
let counter = 0;
function fixture(blendText: string): Case {
  const root = join(dir, `case-${counter++}`);
  spawnSync('mkdir', ['-p', root]);
  const files = { spec: join(root, 'spec.json'), lock: join(root, 'lock.json'), blend: join(root, 'a.blend'), glb: join(root, 'a.glb'), out: join(root, 'out'), ref: join(root, 'front.png') };
  writeFileSync(files.spec, JSON.stringify({ collection: 'Asset', budget: 100 }));
  writeFileSync(files.blend, blendText);
  writeFileSync(files.glb, 'glb');
  return files;
}
function py(args: string[]) {
  const r = spawnSync('python3', [gate, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()!) : undefined };
}
function lock(f: Case) { return py(['lock', '--spec', f.spec, '--lock', f.lock]); }
function run(f: Case, ...extra: string[]) {
  return py(['run', '--lock', f.lock, '--blend', f.blend, '--glb', f.glb, '--out', f.out, '--blender', blender, ...extra]);
}
const report = (f: Case) => JSON.parse(readFileSync(join(f.out, 'report.json'), 'utf8'));
// IHDR-only PNG: the gate reads just the size.
function png(path: string, width: number, height: number) {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12);
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  writeFileSync(path, head);
}

test('the lock pins the spec and references, reports changes and never overwrites', { skip }, () => {
  const f = fixture('0');
  png(f.ref, 440, 480);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye })] }));
  const made = lock(f);
  assert.equal(made.code, 0);
  assert.equal(made.json.state, 'created');
  const text = readFileSync(f.lock, 'utf8');
  const locked = JSON.parse(text);
  assert.equal(locked.spec.views[0].reference, f.ref);
  assert.deepEqual([locked.spec.views[0].width, locked.spec.views[0].height], [440, 480]);
  assert.match(made.json.sha256, /^[0-9a-f]{64}$/);
  assert.equal(lock(f).json.state, 'unchanged');
  png(f.ref, 440, 481);
  const moved = lock(f);
  assert.equal(moved.code, 2);
  assert.match(moved.err, /reference front changed/);
  assert.equal(readFileSync(f.lock, 'utf8'), text);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', budget: 5 }));
  assert.equal(lock(f).code, 2);
  assert.equal(readFileSync(f.lock, 'utf8'), text);
});

test('the lock refuses empty values, unknown keys and a missing reference', { skip }, () => {
  for (const [spec, message] of [
    [{ collection: 'Asset', open_parts: [] }, /empty value/],
    [{ collection: 'Asset', budgt: 5 }, /unknown keys/],
    [{ collection: 'Asset', views: [view('front', { reference: 'nope.png' })] }, /reference missing/],
    [{ views: [] }, /empty value/],
  ] as const) {
    const f = fixture('0');
    writeFileSync(f.spec, JSON.stringify(spec));
    const r = lock(f);
    assert.equal(r.code, 2);
    assert.match(r.err, message);
    assert.equal(existsSync(f.lock), false);
  }
});

test('a pass needs every measurement and Blender gets --disable-autoexec before the blend', { skip }, () => {
  const f = fixture('0');
  const pinned = lock(f).json.sha256;
  const r = run(f, '--lock-sha256', pinned);
  assert.equal(r.code, 0);
  assert.equal(report(f).status, 'passed');
  assert.equal(report(f).lock.pinned_by_owner, true);
  const args: string[] = JSON.parse(readFileSync(`${blender}.argv`, 'utf8'));
  assert.deepEqual(args.slice(0, 5), ['-b', '-t', '2', '--disable-autoexec', f.blend]);
  assert.ok(args.indexOf('--python-exit-code') > 4 && args.indexOf('-P') > args.indexOf('--python-exit-code'));
  assert.equal(args.at(-7), '--');
  assert.equal(run(f, '--lock-sha256', '0'.repeat(64)).code, 2);
});

test('a failed run stays failed until the files change and the failures differ', { skip }, () => {
  const f = fixture('2');
  lock(f);
  assert.equal(run(f).code, 1);
  assert.equal(report(f).status, 'failed');
  assert.deepEqual(report(f).inspection.measured, { n: 2 });
  const again = run(f);
  assert.equal(again.code, 1);
  assert.equal(again.json.status, 'unchanged');
  writeFileSync(f.blend, '1 fixed');
  assert.equal(run(f).json.status, 'failed');
  const better = report(f);
  assert.equal(better.attempts.at(-1).progress.error_count, 'fewer');
  assert.deepEqual(better.improvement.errors_per_attempt, [2, 1]);
  writeFileSync(f.blend, '1 other');
  assert.equal(run(f).json.status, 'stalled');
  writeFileSync(f.blend, 'crash');
  const crashed = run(f);
  assert.equal(crashed.code, 2);
  assert.equal(crashed.json.status, 'tool_error');
});

test('repair loops stop at the limit, on no change and on a broken executable', { skip }, () => {
  const limited = fixture('3');
  lock(limited);
  const cut = run(limited, '--repair', shrink, '--max-repairs', '2');
  assert.equal(cut.json.status, 'limit');
  assert.equal(cut.code, 1);
  const kept = report(limited).attempts;
  assert.deepEqual(kept.map((a: { errors: string[] }) => a.errors.length), [3, 2, 1]);
  assert.equal(readFileSync(join(kept[0].candidate, 'a.blend'), 'utf8'), '3');
  assert.ok(kept[0].repair.exit === 0 && existsSync(kept[0].repair.failure_report));
  assert.equal(readFileSync(limited.glb, 'utf8'), 'glb');

  const fixed = fixture('3');
  lock(fixed);
  assert.equal(run(fixed, '--repair', shrink, '--max-repairs', '3').code, 0);

  const idleRun = fixture('1');
  lock(idleRun);
  assert.equal(run(idleRun, '--repair', idle, '--max-repairs', '2').json.status, 'unchanged');
  assert.equal(report(idleRun).attempts.length, 2);

  const brokenRun = fixture('1');
  lock(brokenRun);
  const dead = run(brokenRun, '--repair', broken, '--max-repairs', '2');
  assert.equal(dead.code, 2);
  assert.equal(dead.json.status, 'repair_error');

  assert.equal(run(fixture('1'), '--repair', 'shrink', '--max-repairs', '2').code, 2);
  assert.equal(run(fixture('1'), '--max-repairs', '2').code, 2);
  assert.equal(run(fixture('1'), '--repair', shrink).code, 2);
  assert.equal(run(fixture('1'), '--repair', shrink, '--max-repairs', '99').code, 2);
});

test('a changed or missing lock input is never a pass', { skip }, () => {
  const f = fixture('0');
  png(f.ref, 4, 4);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye })] }));
  lock(f);
  png(f.ref, 5, 5);
  const changed = run(f);
  assert.equal(changed.code, 2);
  assert.equal(changed.json.status, 'lock_error');
  rmSync(f.lock);
  assert.equal(run(f).json.status, 'lock_error');
});

test('some views may lack landmarks but not all, and an IoU floor stays locked', { skip }, () => {
  const mark = eye;
  const f = fixture('0');
  png(f.ref, 8, 8);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('a', { landmarks: [] }), view('b', { landmarks: [] })] }));
  assert.match(lock(f).err, /at least one view needs a landmark/);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('a', { landmarks: [] }), view('b', { landmarks: mark, min_iou: 1.5 })] }));
  assert.match(lock(f).err, /min_iou/);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('a', { landmarks: [] }), view('b', { landmarks: mark, min_iou: 0.9 })] }));
  assert.equal(lock(f).json.state, 'created');
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).spec.views[1].min_iou, 0.9);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('a', { landmarks: [] }), view('b', { landmarks: mark, min_iou: 0.5 })] }));
  assert.equal(lock(f).code, 2);
});

test('the lock is pinned on first read, and a changed source spec is a lock error', { skip }, () => {
  const f = fixture('1');
  lock(f);
  const tampered = run(f, '--repair', tamper, '--max-repairs', '2');
  assert.equal(tampered.code, 2);
  assert.equal(tampered.json.status, 'lock_error');
  assert.match(tampered.json.reason, /pinned/);
  assert.equal(report(f).attempts.length, 2);
  const g = fixture('0');
  lock(g);
  writeFileSync(g.spec, JSON.stringify({ collection: 'Asset', budget: 200 }));
  const edited = run(g);
  assert.equal(edited.code, 2);
  assert.match(edited.json.reason, /source spec changed/);
  rmSync(g.spec);
  assert.match(run(g).json.reason, /source spec missing/);
});

test('the lock rejects a view the inspector or the checks would read differently', { skip }, () => {
  const bad: [object, RegExp][] = [
    [view('front', { landmarks: eye, azimuth_deg: 'x' }), /azimuth_deg must be a finite number/],
    [view('front', { landmarks: eye, elevation_deg: '90' }), /elevation_deg must be a finite number/],
    [view('front', { landmarks: eye, center: [0, 0] }), /center must be/],
    [view('front', { landmarks: eye, ortho_scale: 0 }), /ortho_scale must be a finite positive/],
    [view('front', { landmarks: eye, ortho_sacle: 1 }), /unknown keys \['ortho_sacle'\]/],
    [{ ...view('front', { landmarks: eye }), center: undefined }, /missing keys \['center'\]/],
    [view('front', { landmarks: eye, width: 8 }), /unknown keys \['width'\]/],
    [view('a/b', { landmarks: eye }), /name must match/],
    [view('.hidden', { landmarks: eye }), /name must match/],
    [view('x'.repeat(65), { landmarks: eye }), /name must match/],
    [view('front', { landmarks: [{ ...eye[0], tolerance_px: 0 }] }), /tolerance_px must be a finite positive/],
    [view('front', { landmarks: [{ ...eye[0], toleranse: 3 }] }), /unknown keys \['toleranse'\]/],
    [view('front', { landmarks: [{ name: 'Eye', xy: [1, 1], tolerance_px: 5 }] }), /missing keys \['object'\]/],
    [view('front', { landmarks: [{ ...eye[0], anchor: 'top' }] }), /anchor must be one of/],
    [view('front', { landmarks: [{ ...eye[0], xy: [9, 1] }] }), /outside the 8x8 reference/],
    [view('front', { landmarks: [{ ...eye[0], xy: [1] }] }), /xy must be/],
    [view('front', { landmarks: [eye[0], eye[0]] }), /duplicate landmark name/],
  ];
  for (const [entry, message] of bad) {
    const f = fixture('0');
    png(f.ref, 8, 8);
    writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [entry] }));
    const r = lock(f);
    assert.equal(r.code, 2, JSON.stringify(entry));
    assert.match(r.err, message);
    assert.equal(existsSync(f.lock), false);
  }
  const f = fixture('0');
  png(f.ref, 8, 8);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('Front', { landmarks: eye }), view('front')] }));
  assert.match(lock(f).err, /duplicate name front, also ignoring case/);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', open_parts: ['Shell'], outline_parts: ['Shell'] }));
  assert.match(lock(f).err, /must not share an object/);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye })] }));
  assert.equal(lock(f).code, 0);
  assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).spec.views[0].landmarks[0].anchor, 'center');
});

test('a reused --out refuses attempts recorded under another lock', { skip }, () => {
  const f = fixture('1');
  lock(f);
  assert.equal(run(f).json.status, 'failed');
  const other = { ...f, lock: join(join(f.lock, '..'), 'other.lock.json'), spec: join(join(f.lock, '..'), 'other.json') };
  writeFileSync(other.spec, JSON.stringify({ collection: 'Asset', budget: 7 }));
  lock(other);
  writeFileSync(f.blend, '0');
  const mixed = run(other);
  assert.equal(mixed.code, 2);
  assert.match(mixed.err, /attempt-000 .* another lock/);
  assert.equal(report(f).status, 'failed');
  assert.equal(run(f).json.status, 'passed');
});

// ---- visible_parts, regression detection and --repair-mesh: the gate runs from a copy of the scripts with stand-ins for the
// reference check and repair_mesh.py, and a fake Blender whose "blend" is a JSON state.
const scripts = join(dir, 'scripts');
mkdirSync(scripts);
const real = join(import.meta.dirname, 'role-skills', 'model-delivery-checks', 'scripts');
for (const name of ['delivery_gate.py', 'candidate_selection.py', 'visible_spec.py', 'detail_spec.py']) copyFileSync(join(real, name), join(scripts, name));
writeFileSync(join(scripts, 'repair_mesh.py'), '# stand-in: the fake Blender emulates the repair\n');
// check_views as the contract describes it, computed from the numbers the fake Blender "measured".
writeFileSync(join(scripts, 'reference_checks.py'), `
def check_views(views, measured, out_dir):
    result = {"schema": "stub", "errors": [], "warnings": [], "views": {}}
    for view in views:
        m = measured[view["name"]]
        out = {"errors": [], "warnings": [], "landmarks": {}}
        out.update(m.get("silhouette", {}))
        for mark in view.get("landmarks", []):
            d = m["distance"][mark["name"]]
            ok = d <= mark["tolerance_px"]
            out["landmarks"][mark["name"]] = {"distance_px": d, "tolerance_px": mark["tolerance_px"], "pass": ok}
            if not ok:
                out["errors"].append("landmark %s is %.2f px off, tolerance %s" % (mark["name"], d, mark["tolerance_px"]))
        parts = {}
        for item in view.get("visible_parts", []):
            got = m.get("visible_parts", {}).get(item["object"])
            if got is None:
                continue
            expected = {k: v for k, v in item.items() if k != "object"}
            ok = all(lo <= got[k] <= hi for k, (lo, hi) in expected.items())
            flipped = m.get("lie")
            parts[item["object"]] = {**got, "expected": dict(expected, area_px=[0, 1]) if m.get("wrong_expected") else expected,
                                     "pass": (not ok) if flipped else ok, "errors": [] if ok else ["%s is outside its range" % item["object"]]}
            out["errors"] += parts[item["object"]]["errors"]
        if view.get("visible_parts"):
            out["visible_parts"] = parts
        out["pass"] = not out["errors"]
        result["views"][view["name"]] = out
        result["errors"] += [view["name"] + ": " + e for e in out["errors"]]
    return result
`);
const APPLY = `
def apply(blend, glb, lock):
    state = json.load(open(blend))
    if 'next' in state:
        open(blend, 'w').write(json.dumps(state['next']))
    if state.get('remove_glb'):
        os.remove(glb)
    if state.get('glb_dir'):
        os.remove(glb)
        os.mkdir(glb)
    if state.get('tamper_lock'):
        open(lock, 'a').write(' ')
    sys.exit(state.get('repair_exit', 0))
`;
const rich = join(dir, 'blender-rich');
writeFileSync(rich, `#!/usr/bin/env python3
import json, os, shutil, sys
${APPLY}
args = sys.argv[1:]
if '-P' in args and args[args.index('-P') + 1].endswith('repair_mesh.py'):
    rest = args[args.index('--') + 1:]
    open(sys.argv[0] + '.repair.argv', 'w').write(json.dumps(args))
    shutil.copy(rest[0], sys.argv[0] + '.failure.json')
    apply(rest[1], rest[2], json.load(open(rest[0]))['lock'])
state = json.load(open(args[args.index('--disable-autoexec') + 1]))
out = args[args.index('--out') + 1]
if state.get('crash'):
    sys.exit(1)
result = {'errors': state.get('errors', []), 'warnings': [], 'measured': state.get('measured', {}),
          'qa': {'objects': state.get('qa', {}), 'errors': [], 'warnings': []}}
if 'detail' in state:
    detail = state['detail']
    if detail is not None:
        detail = dict(detail)
        extra = {}
        for key, row in (detail.get('extra') or {}).items():
            path = out + '/' + key + '.png'
            open(path, 'w').write('x')
            extra[key] = dict(row, clay=path)
        detail['extra'] = extra
    result['detail'] = detail
json.dump(result, open(out + '/inspection.json', 'w'))
`);
// detail_checks as its contract describes it: the "blender" measured iou / contour / lobes per region, the stand-in judges them.
writeFileSync(join(scripts, 'detail_checks.py'), `
import os


def validate_reference(region):
    if region["mask"].endswith("empty.png"):
        raise ValueError("the reference mask of region %s is empty" % region["name"])


def check_details(spec, detail, out):
    out = str(out)
    os.makedirs(out, exist_ok=True)
    result = {"regions": {}, "errors": [], "warnings": []}
    for region in spec["detail_review"]["regions"]:
        m = detail["regions"][region["name"]]
        errors = []
        floor, want = region.get("min_iou"), region.get("lobes")
        if m.get("unmeasured"):
            path = os.path.join(out, region["name"] + "-comparison.png")
            open(path, "w").write("x")
            errors = ["measured mask is empty: the part is switched off, hidden or not rendered"]
            result["regions"][region["name"]] = {"measured": False, "iou": 0.0, "contour_px": 70.7, "pass": False, "comparison": path, "errors": errors}
            result["errors"] += ["region %s: %s" % (region["name"], e) for e in errors]
            continue
        if floor is not None and m["iou"] < floor:
            errors.append("IoU %.2f is below %s" % (m["iou"], floor))
        if want and m.get("lobes") != want["count"]:
            errors.append("%s lobes found, %s wanted" % (m.get("lobes"), want["count"]))
        path = os.path.join(out, region["name"] + "-comparison.png")
        open(path, "w").write("x")
        passed = (not errors) or region["name"] in detail.get("lie", [])
        row = {"iou": m["iou"], "contour_px": m["contour"], "pass": passed and not m.get("silent"), "comparison": path, "errors": errors}
        if "lobes" in m:
            row["lobes"] = m["lobes"]
        result["regions"][region["name"]] = row
        if not m.get("silent"):
            result["errors"] += ["region %s: %s" % (region["name"], e) for e in errors]
    sheet = os.path.join(out, "sheet.png")
    open(sheet, "w").write("x")
    result["sheet"] = sheet
    result["pass"] = not result["errors"]
    return result
`);
chmodSync(rich, 0o755);
function jscript(name: string) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env python3\nimport json, os, sys\n${APPLY}\nreport, blend, glb = sys.argv[1:]\napply(blend, glb, json.load(open(report))['lock'])\n`);
  chmodSync(path, 0o755);
  return path;
}
const advance = jscript('advance');
const gateBox = join(scripts, 'delivery_gate.py');
function box(args: string[]) {
  const r = spawnSync('python3', [gateBox, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()!) : undefined };
}
const mark = (name: string, x = 2, y = 2) => ({ name, object: name, xy: [x, y], tolerance_px: 5 });
const eyePart = { object: 'Eye', width_px: [8, 12], area_px: [50, 100] };
// A state: landmark distances (Beak passes up to 5 px, Tail too), QA metrics, extra error messages and fake-repair controls.
const state = (beak: number, tail: number, extra: Record<string, unknown> = {}) => ({
  errors: [], qa: {}, measured: { side: { distance: { Beak: beak, Tail: tail }, visible_parts: { Eye: { area_px: 80, width_px: 10, height_px: 10 } } } }, ...extra,
});
function setup(blend: object, parts: object[] | undefined = undefined) {
  const f = fixture(JSON.stringify(blend));
  png(f.ref, 100, 100);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('side', { landmarks: [mark('Beak'), mark('Tail', 20, 20)], ...(parts ? { visible_parts: parts } : {}) })] }));
  assert.equal(box(['lock', '--spec', f.spec, '--lock', f.lock]).code, 0);
  return f;
}
function go(f: Case, ...extra: string[]) {
  return box(['run', '--lock', f.lock, '--blend', f.blend, '--glb', f.glb, '--out', f.out, '--blender', rich, ...extra]);
}
const text = (path: string) => readFileSync(path, 'utf8');
// The fake Blender rewrites the blend with Python's JSON spacing: compare the parsed value.
const sameJson = (path: string, value: unknown) => assert.deepEqual(JSON.parse(text(path)), JSON.parse(JSON.stringify(value)));
const next = (value: object, extra: Record<string, unknown> = {}) => ({ ...value, ...extra });

test('visible_parts is validated by the lock and the lock keeps it', { skip }, () => {
  const bad: [unknown, RegExp][] = [
    [[], /empty value/],
    [[{ object: 'Eye' }], /at least one of/],
    [[{ object: 'Eye', area_px: [1, 2], depth: [1, 2] }], /nothing else/],
    [[{ area_px: [1, 2] }], /unique object name/],
    [[{ object: 'Eye', area_px: [1, 2] }, { object: 'Eye', width_px: [1, 2] }], /unique object name/],
    [[{ object: 'Eye', area_px: [-1, 2] }], /integers from 0/],
    [[{ object: 'Eye', area_px: [1.5, 2] }], /integers from 0/],
    [[{ object: 'Eye', area_px: [true, 2] }], /integers from 0/],
    [[{ object: 'Eye', area_px: [3, 2] }], /min <= max/],
    [[{ object: 'Eye', area_px: [1] }], /\[min, max\]/],
    [[{ object: 'Eye', width_px: [0, 9] }], /outside the 8x8 view/],
    [[{ object: 'Eye', area_px: [0, 65] }], /outside the 8x8 view/],
    ['Eye', /non-empty list/],
  ];
  for (const [parts, message] of bad) {
    const f = fixture('0');
    png(f.ref, 8, 8);
    writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye, visible_parts: parts })] }));
    const r = lock(f);
    assert.equal(r.code, 2, JSON.stringify(parts));
    assert.match(r.err, message);
    assert.equal(existsSync(f.lock), false);
  }
  const f = fixture('0');
  png(f.ref, 8, 8);
  const good = [{ object: 'Eye', area_px: [0, 64], width_px: [0, 8], height_px: [2, 2] }];
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye, visible_parts: good }), view('back', { visible_parts: [{ object: 'Foot', height_px: [1, 3] }] })] }));
  assert.equal(lock(f).code, 0);
  assert.deepEqual(JSON.parse(text(f.lock)).spec.views[0].visible_parts, good);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { visible_parts: good })] }));
  assert.match(lock(f).err, /at least one view needs a landmark/);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('front', { landmarks: eye, visible_parts: [{ object: 'Eye', area_px: [0, 63] }] })] }));
  assert.equal(lock(f).code, 2, 'a changed range is a changed lock');
});

test('visible parts are checked against the lock and are never replaced by zeros', { skip }, () => {
  const parts = [eyePart];
  const ok = setup(state(1, 1), parts);
  const first = go(ok); assert.equal(first.json.status, 'passed', first.json.reason);
  assert.deepEqual(report(ok).reference.views.side.visible_parts.Eye.expected, { width_px: [8, 12], area_px: [50, 100] });

  const small = setup(state(1, 1, { measured: { side: { distance: { Beak: 1, Tail: 1 }, visible_parts: { Eye: { area_px: 20, width_px: 4, height_px: 6 } } } } }), parts);
  const failed = go(small);
  assert.equal(failed.json.status, 'failed');
  assert.match(report(small).errors.join('\n'), /Eye is outside its range/);

  const absent = setup(state(1, 1, { measured: { side: { distance: { Beak: 1, Tail: 1 }, visible_parts: {} } } }), parts);
  const lost = go(absent);
  assert.equal(lost.code, 2);
  assert.equal(lost.json.status, 'tool_error');
  assert.match(lost.json.reason, /no measurement; an object that is absent is an error, not zeros/);

  const hidden = setup(state(1, 1, { measured: { side: { distance: { Beak: 1, Tail: 1 }, visible_parts: { Eye: { area_px: 0, width_px: 0, height_px: 0 } } } } }), parts);
  assert.equal(go(hidden).json.status, 'failed');  // fully hidden: zeros, out of the range, an error

  for (const [side, message] of [
    [{ lie: true }, /reference_checks says pass=False/],
    [{ wrong_expected: true }, /used the ranges/],
    [{ visible_parts: { Eye: { area_px: 80, width_px: 10, height_px: 7 } } }, /not a possible visible part/],
    [{ visible_parts: { Eye: { area_px: 80, width_px: 0, height_px: 10 } } }, /not a possible visible part/],
    [{ visible_parts: { Eye: { area_px: 80, width_px: 10, height_px: 8.5 } } }, /non-negative integer/],
    [{ visible_parts: { Eye: { area_px: 80, width_px: 101, height_px: 10 } } }, /not a possible visible part/],
  ] as const) {
    const f = setup(state(1, 1, { measured: { side: { distance: { Beak: 1, Tail: 1 }, visible_parts: { Eye: { area_px: 80, width_px: 10, height_px: 10 } }, ...side } } }), parts);
    const r = go(f);
    assert.equal(r.json.status, 'tool_error', JSON.stringify(side));
    assert.match(r.json.reason, message);
    assert.equal(r.code, 2);
  }
});

test('a repair that fixes one item and worsens a landmark inside its tolerance is rejected and the original pair comes back', { skip }, () => {
  // 1.5 -> 4.5 px of the beak stays inside the 5 px tolerance, the tail 9 -> 4 px passes: the old run-through would have shipped it
  const before = state(1.5, 9);
  const g = setup({ ...before, next: state(4.5, 4) });
  const bad = go(g, '--repair', advance, '--max-repairs', '2');
  assert.equal(bad.json.status, 'regressed');
  assert.equal(bad.code, 1);
  sameJson(g.blend, { ...before, next: state(4.5, 4) });
  const rep = report(g);
  assert.equal(rep.attempts.length, 2);
  assert.equal(rep.attempts[1].status, 'passed');
  assert.equal(rep.attempts[1].judgment.decision, 'regressed');
  assert.match(rep.attempts[1].judgment.regressions[0].reason, /worse by 3 px \(1\.5 -> 4\.5\)/);
  assert.equal(rep.attempts[1].judgment.regressions[0].label, 'landmark side/Beak');
  assert.equal(rep.selection.selected_attempt, 0);
  assert.equal(rep.selection.in_sync, true);
  assert.equal(rep.ok, false);
  assert.equal(rep.blend_sha256, rep.attempts[0].blend_sha256);
  assert.equal(rep.selection.final_glb_sha256, rep.attempts[0].glb_sha256);
  assert.deepEqual(rep.attempts[0].restore, { to_attempt: 0, ok: true, problem: null, blend_sha256: rep.attempts[0].blend_sha256, glb_sha256: rep.attempts[0].glb_sha256 });
  assert.equal(rep.selection.rejected[0].attempt, 1);
  sameJson(join(rep.selection.rejected[0].repaired_files, 'a.blend'), state(4.5, 4));  // the rejected candidate is kept
  assert.equal(text(join(rep.attempts[0].candidate, 'a.blend')), text(g.blend));
  assert.match(rep.selection.reason, /attempt 0 \(failed\) holds the files in place; rejected and restored: attempt 1 \(regressed\)/);
  assert.equal(rep.inspection.measured.side.distance.Beak, 1.5);  // the report describes the files that are in place
  assert.equal(rep.reference.views.side.landmarks.Tail.distance_px, 9);
  assert.equal(rep.selection.policy.pixel_noise_px, 1);
});

test('one pixel of noise is allowed, more is a regression, and a step that adds up is caught against the first candidate', { skip }, () => {
  const noise = setup({ ...state(1.5, 9), next: state(2.5, 4) });  // exactly 1 px
  const fine = go(noise, '--repair', advance, '--max-repairs', '2');
  assert.equal(fine.json.status, 'passed');
  assert.equal(report(noise).selection.selected_attempt, 1);
  assert.deepEqual(report(noise).selection.adopted_attempts, [1]);
  const over = setup({ ...state(1.5, 9), next: state(2.75, 4) });
  assert.equal(go(over, '--repair', advance, '--max-repairs', '2').json.status, 'regressed');
  // 1.5 -> 2.5 -> 3.5: each step is one pixel, together two pixels against the first candidate
  const chain = setup({ ...state(1.5, 9), next: { ...state(2.5, 7), next: state(3.5, 4) } });
  const walked = go(chain, '--repair', advance, '--max-repairs', '3');
  assert.equal(walked.json.status, 'regressed');
  const rep = report(chain);
  assert.equal(rep.attempts[1].judgment.decision, 'adopt');
  assert.equal(rep.attempts[2].judgment.regressions[0].against, 'origin');
  assert.equal(rep.selection.selected_attempt, 1);
  sameJson(chain.blend, { ...state(2.5, 7), next: state(3.5, 4) });
});

test('a repair that changes nothing clearly stalls; a clearly closer failing item is adopted', { skip }, () => {
  const tiny = setup({ ...state(1.5, 9), next: state(1.5, 8.5) });  // closer by half a pixel: rounding
  const same = go(tiny, '--repair', advance, '--max-repairs', '3');
  assert.equal(same.json.status, 'stalled');
  assert.equal(same.code, 1);
  assert.equal(report(tiny).selection.selected_attempt, 0);
  sameJson(tiny.blend, { ...state(1.5, 9), next: state(1.5, 8.5) });
  const closer = setup({ ...state(1.5, 9), next: state(1.5, 6) });
  const adopted = go(closer, '--repair', advance, '--max-repairs', '1');
  assert.equal(adopted.json.status, 'limit');
  assert.equal(report(closer).selection.selected_attempt, 1);
  sameJson(closer.blend, state(1.5, 6));
  assert.equal(report(closer).attempts[1].judgment.improvements[0].label, 'landmark side/Tail');
});

test('QA counts, UV maps and visible parts that passed must stay as they were', { skip }, () => {
  const qa = (uv: number, nm: number, loose = 0) => ({ Cube: { uv_maps: uv, loose_verts: loose, nonmanifold_edges: nm } });
  const msg = (uv: number, nm: number) => [...(uv ? [] : ['qa: Cube: no UV map']), ...(nm ? [`qa: Cube: non-manifold edges=${nm} wire=0`] : [])];
  // the UV map is added but the mesh gets non-manifold edges: a new failure
  const trade = setup({ ...state(1, 1, { qa: qa(0, 0), errors: msg(0, 0) }), next: state(1, 1, { qa: qa(1, 2), errors: msg(1, 2) }) });
  assert.equal(go(trade, '--repair', advance, '--max-repairs', '2').json.status, 'regressed');
  assert.match(JSON.stringify(report(trade).attempts[1].judgment.regressions), /mesh Cube nonmanifold_edges/);
  // an existing defect that grows is a regression although its message stays the same kind
  const grows = setup({ ...state(1, 1, { qa: qa(0, 2), errors: msg(0, 2) }), next: state(1, 1, { qa: qa(1, 5), errors: msg(1, 5) }) });
  assert.equal(go(grows, '--repair', advance, '--max-repairs', '2').json.status, 'regressed');
  // a visible part that was in its range now outside it
  const small = { Eye: { area_px: 20, width_px: 4, height_px: 6 } };
  const part = setup({ ...state(1, 9), next: state(1, 4, { measured: { side: { distance: { Beak: 1, Tail: 4 }, visible_parts: small } } }) }, [eyePart]);
  assert.equal(go(part, '--repair', advance, '--max-repairs', '2').json.status, 'regressed');
  assert.match(JSON.stringify(report(part).attempts[1].judgment.regressions), /visible Eye/);
  // a view that passed before
  const gone = setup({ ...state(1, 9), next: state(1, 4, { measured: { side: { distance: { Beak: 9, Tail: 4 } } } }) });
  const lostView = go(gone, '--repair', advance, '--max-repairs', '2');
  assert.equal(lostView.json.status, 'regressed');
  // a failing visible part that moves further out is worse even though it still fails
  const far = setup({ ...state(1, 9, { measured: { side: { distance: { Beak: 1, Tail: 9 }, visible_parts: { Eye: { area_px: 40, width_px: 7, height_px: 7 } } } } }),
    next: state(1, 4, { measured: { side: { distance: { Beak: 1, Tail: 4 }, visible_parts: { Eye: { area_px: 20, width_px: 4, height_px: 5 } } } } }) }, [eyePart]);
  assert.equal(go(far, '--repair', advance, '--max-repairs', '2').json.status, 'regressed');
});

test('a failed, missing, broken or lock-changing repair leaves the original pair in place', { skip }, () => {
  for (const [name, extra, status, code] of [
    ['exit', { repair_exit: 3 }, 'repair_error', 2],
    ['no glb', { remove_glb: true }, 'repair_error', 2],
    ['lock', { tamper_lock: true }, 'lock_error', 2],
  ] as const) {
    const original = { ...state(1.5, 9), ...extra, next: state(1.5, 4) };
    const f = setup(original);
    const r = go(f, '--repair', advance, '--max-repairs', '2');
    assert.equal(r.json.status, status, name);
    assert.equal(r.code, code, name);
    sameJson(f.blend, original);
    assert.equal(text(f.glb), 'glb', name);
    assert.equal(report(f).selection.selected_attempt, 0, name);
    assert.equal(report(f).ok, false);
    assert.ok(report(f).attempts.at(-1).restore.ok || report(f).attempts[0].restore.ok, name);
  }
  const crash = setup({ ...state(1.5, 9), next: { crash: true } });
  const dead = go(crash, '--repair', advance, '--max-repairs', '2');
  assert.equal(dead.json.status, 'tool_error');
  sameJson(crash.blend, { ...state(1.5, 9), next: { crash: true } });
});

test('a restore that cannot finish is reported as such and never as a pass', { skip }, () => {
  const original = { ...state(1.5, 9), glb_dir: true, next: state(1.5, 4) };
  const f = setup(original);
  const r = go(f, '--repair', advance, '--max-repairs', '2');
  assert.equal(r.code, 2);
  assert.equal(r.json.status, 'restore_error');
  assert.match(r.json.reason, /could not be restored/);
  const rep = report(f);
  assert.equal(rep.ok, false);
  assert.equal(rep.selection.in_sync, false);
  assert.equal(rep.attempts[0].restore.ok, false);
  assert.equal(text(join(rep.attempts[0].candidate, 'a.glb')), 'glb');  // the original is still preserved
  assert.deepEqual(readdirNames(join(f.blend, '..')).filter((n) => n.endsWith('.restore')), []);
});
function readdirNames(path: string) { return spawnSync('ls', ['-A', path], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean); }

test('--repair-mesh runs only for a mesh with no UV map or loose vertices, and the options exclude each other', { skip }, () => {
  const logged = `${rich}.repair.argv`;
  const f = setup(state(1, 1));
  assert.equal(go(f, '--repair', advance, '--repair-mesh', '--max-repairs', '1').code, 2);
  assert.equal(go(f, '--repair-mesh').code, 2);
  assert.equal(go(f, '--repair-mesh', '--max-repairs', '0').code, 2);
  // nothing to fix by repair_mesh: the failure stays, the callback is not called
  rmSync(logged, { force: true });
  const other = setup(state(1, 9, { qa: { Cube: { uv_maps: 1, loose_verts: 0 } } }));
  const idleRun = go(other, '--repair-mesh', '--max-repairs', '2');
  assert.equal(idleRun.json.status, 'unrepairable');
  assert.equal(idleRun.code, 1);
  assert.equal(existsSync(logged), false);
  assert.equal(report(other).attempts.length, 1);
  // QA without per-object metrics: nothing to repair either
  assert.equal(go(setup(state(1, 9)), '--repair-mesh', '--max-repairs', '1').json.status, 'unrepairable');

  const missing = { Cube: { uv_maps: 0, loose_verts: 0 }, Eye: { uv_maps: 1, loose_verts: 3 }, Fine: { uv_maps: 1, loose_verts: 0 } };
  const fixed = { Cube: { uv_maps: 1, loose_verts: 0 }, Eye: { uv_maps: 1, loose_verts: 0 }, Fine: { uv_maps: 1, loose_verts: 0 } };
  const m = setup({ ...state(1, 1, { qa: missing, errors: ['qa: Cube: no UV map', 'qa: Eye: duplicate verts=0 loose verts=3'] }), next: state(1, 1, { qa: fixed }) });
  const done = go(m, '--repair-mesh', '--max-repairs', '1');
  assert.equal(done.json.status, 'passed');
  const args: string[] = JSON.parse(text(logged));
  assert.deepEqual(args.slice(0, 5), ['-b', '-t', '2', '--disable-autoexec', m.blend]);
  assert.deepEqual(args.slice(5, 9), ['--python-exit-code', '1', '-P', join(scripts, 'repair_mesh.py')]);
  assert.deepEqual(args.slice(9), ['--', join(m.out, 'attempt-000', 'failure.json'), m.blend, m.glb]);
  const failure = JSON.parse(text(`${rich}.failure.json`));
  assert.equal(failure.lock, m.lock);
  assert.equal(failure.inspection.qa.objects.Cube.uv_maps, 0);
  assert.deepEqual(failure.mesh_targets, [{ object: 'Cube', uv_maps: 0, loose_verts: 0 }, { object: 'Eye', uv_maps: 1, loose_verts: 3 }]);
  assert.equal(report(m).repair.mode, 'mesh');
  assert.equal(report(m).selection.selected_attempt, 1);

  const bad = setup({ ...state(1, 1, { qa: missing, errors: ['qa: Cube: no UV map'] }), repair_exit: 1, next: state(1, 1) });
  const failed = go(bad, '--repair-mesh', '--max-repairs', '2');
  assert.equal(failed.json.status, 'repair_error');
  assert.equal(failed.code, 2);
  assert.equal(JSON.parse(text(bad.blend)).repair_exit, 1);
});

test('the UV-only repair is adopted while the landmark and visible-part measurements stay as they were', { skip }, () => {
  const qa = (uv: number) => ({ Cube: { uv_maps: uv, loose_verts: 0 } });
  const before = state(1.5, 9, { qa: qa(0), errors: ['qa: Cube: no UV map'] });
  const f = setup({ ...before, next: state(1.5, 9, { qa: qa(1) }) }, [eyePart]);
  const r = go(f, '--repair-mesh', '--max-repairs', '1');
  assert.equal(r.json.status, 'unrepairable');  // still failing overall (the tail landmark), and nothing is left for repair_mesh
  assert.equal(r.code, 1);
  const rep = report(f);
  assert.equal(rep.selection.selected_attempt, 1);
  sameJson(f.blend, state(1.5, 9, { qa: qa(1) }));
  assert.equal(rep.attempts[1].judgment.decision, 'adopt');
  assert.equal(rep.attempts[1].judgment.regressions.length, 0);
  assert.deepEqual(rep.attempts[1].judgment.improvements.map((e: { item: string }) => e.item).sort(), ['error', 'qa:Cube:uv_maps']);
  assert.equal(rep.reference.views.side.landmarks.Beak.distance_px, 1.5);
});

test('--repair-mesh stops at the limit while repairable meshes remain', { skip }, () => {
  const loose = (n: number) => state(1, 1, { qa: { Cube: { uv_maps: 1, loose_verts: n } }, errors: [`qa: Cube: duplicate verts=0 loose verts=${n}`] });
  const f = setup({ ...loose(5), next: loose(2) });
  const r = go(f, '--repair-mesh', '--max-repairs', '1');
  assert.equal(r.json.status, 'limit');
  assert.equal(r.code, 1);
  assert.equal(report(f).selection.selected_attempt, 1);
});

test('candidate_selection compares measured items, masks numbers in messages and ignores message counts', { skip }, () => {
  const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify(scripts)})
import candidate_selection as c
item = lambda v, noise=1, ok=True: {"label": "x", "value": v, "noise": noise, "pass": ok, "unit": "px"}
def checks(items=None, kinds=()):
    return {"items": items or {}, "kinds": sorted(kinds)}
out = {
  "norm": [c.normalize("landmark Beak is -4.19 px off, tolerance 5"), c.normalize("landmark Beak is 1.11 px off, tolerance 5"), c.normalize("mesh Eye2: 12 loose")],
  "counts": c.decide(checks(kinds=["a"]), checks(kinds=["a"]))["decision"],
  "gone": c.decide(checks(kinds=["a", "b"]), checks(kinds=["a"]))["decision"],
  "new": c.decide(checks(kinds=["a"]), checks(kinds=["a", "z"]))["decision"],
  "vanish": c.decide(checks({"k": item(1)}), checks({}))["decision"],
  "edge": c.decide(checks({"k": item(1.5)}), checks({"k": item(2.5)}))["decision"],
  "over": c.decide(checks({"k": item(1.5)}), checks({"k": item(2.51)}))["decision"],
  "bigger_noise": c.decide(checks({"k": item(1, 4)}), checks({"k": item(4, 4)}))["decision"],
  "closer": c.decide(checks({"k": item(9, 1, False)}), checks({"k": item(7.5, 1, False)}))["decision"],
  "pass_gain": c.decide(checks({"k": item(9, 1, False)}), checks({"k": item(2)}))["decision"],
  "lost": c.decide(checks({"k": item(4.9)}), checks({"k": item(5.1, 1, False)}))["decision"],
  "worse_failing": c.decide(checks({"k": item(9, 1, False)}), checks({"k": item(11, 1, False)}))["decision"],
}
print(json.dumps(out))
`;
  const r = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    norm: ['landmark Beak is # px off, tolerance #', 'landmark Beak is # px off, tolerance #', 'mesh Eye2: # loose'],
    counts: 'stalled', gone: 'adopt', new: 'regressed', vanish: 'regressed', edge: 'stalled', over: 'regressed',
    bigger_noise: 'stalled', closer: 'adopt', pass_gain: 'adopt', lost: 'regressed', worse_failing: 'regressed',
  });
});

// ---- spec.detail_review: strict lock, measured detail report, and no regression that another improvement can hide
const EXTRA_KEYS = [...Array.from({ length: 8 }, (_, i) => `mid_${i}`), 'above', 'below'];
const extras = (areas: Record<string, number> = { Foot: 40 }) => Object.fromEntries(EXTRA_KEYS.map((k, i) => [k,
  { azimuth_deg: k === 'above' || k === 'below' ? 0 : 22.5 + 45 * i, elevation_deg: k === 'above' ? 45 : k === 'below' ? -45 : 0, areas }]));
const toes = (contour = 3, iou = 0.9, lobes = 3, more: object = {}) => ({ iou, contour, lobes, ...more });
const det = (o: Record<string, unknown> = {}) => ({ regions: { toes: toes() }, extra: extras(), ...o });
const baseRegion = { name: 'toes', view: 'side', structure: 'three toes joined to the ankle', objects: ['Foot'], image: 'color.png', mask: 'toes.png',
  crop: [10, 10, 50, 50], lobes: { edge: 'bottom', count: 3, min_depth_px: 2 } };
function dspec(f: Case, region: object = {}, extra: Record<string, unknown> = {}, review?: unknown) {
  const root = join(f.spec, '..');
  png(join(root, 'color.png'), 100, 100);
  png(join(root, 'toes.png'), 100, 100);
  writeFileSync(f.spec, JSON.stringify({ collection: 'Asset', views: [view('side', { landmarks: [mark('Beak'), mark('Tail', 20, 20)] })],
    detail_review: review ?? { regions: [{ ...baseRegion, ...region }] }, ...extra }));
}
function dsetup(blend: object, region: object = {}, extra: Record<string, unknown> = {}) {
  const f = fixture(JSON.stringify(blend));
  png(f.ref, 100, 100);
  dspec(f, region, extra);
  const r = box(['lock', '--spec', f.spec, '--lock', f.lock]);
  assert.equal(r.code, 0, r.err);
  return f;
}
const dstate = (beak: number, tail: number, detail: unknown, more: Record<string, unknown> = {}) => state(beak, tail, { detail, ...more });
const attempts = (f: Case) => report(f).attempts;

test('detail_review is validated strictly by the lock and the lock keeps the pictures', { skip }, () => {
  const bad: [object, Record<string, unknown>, RegExp][] = [
    [{ extra_key: 1 }, {}, /unknown keys \[.extra_key.\]/],
    [{ name: '../toes' }, {}, /name must match/],
    [{ name: 'sheet' }, {}, /used by the detail output/],
    [{ view: 'nope' }, {}, /not one of the spec views/],
    [{ structure: '  ' }, {}, /structure must be a non-empty string/],
    [{ objects: [] }, {}, /empty value/],
    [{ objects: ['Foot', 'Foot'] }, {}, /lists a mesh twice/],
    [{ objects: ['FootOutline'] }, { outline_parts: ['FootOutline'] }, /outline shells/],
    [{ image: 'nope.png' }, {}, /image missing/],
    [{ mask: 'color.png' }, {}, /image and mask must be different/],
    [{ crop: [10, 10, 50] }, {}, /crop must be \[x, y, w, h\]/],
    [{ crop: [10.5, 10, 50, 50] }, {}, /crop must be an integer/],
    [{ crop: [true, 10, 50, 50] }, {}, /crop must be an integer/],
    [{ crop: [10, 10, 0, 50] }, {}, /empty or lies outside/],
    [{ crop: [60, 10, 50, 50] }, {}, /empty or lies outside/],
    [{ lobes: { edge: 'middle', count: 3 } }, {}, /lobes.edge must be one of/],
    [{ lobes: { edge: 'top', count: 0 } }, {}, /lobes.count must be an integer >= 1/],
    [{ lobes: { edge: 'top', count: 2.5 } }, {}, /lobes.count must be an integer/],
    [{ lobes: { edge: 'top' } }, {}, /lobes missing keys \[.count.\]/],
    [{ lobes: { edge: 'top', count: 2, depth: 1 } }, {}, /unknown keys \[.depth.\]/],
    [{ min_iou: 0 }, {}, /min_iou must be in \(0, 1\]/],
    [{ min_iou: 1.5 }, {}, /min_iou must be in \(0, 1\]/],
    [{ min_iou: '0.8' }, {}, /min_iou must be a finite number/],
    [{ mask: 'empty.png' }, {}, /detail reference rejected: the reference mask of region toes is empty/],
  ];
  for (const [region, extra, message] of bad) {
    const f = fixture('0');
    png(f.ref, 100, 100);
    png(join(f.spec, '..', 'empty.png'), 100, 100);
    dspec(f, region, extra);
    const r = box(['lock', '--spec', f.spec, '--lock', f.lock]);
    assert.equal(r.code, 2, JSON.stringify(region));
    assert.match(r.err, message, JSON.stringify(region));
    assert.equal(existsSync(f.lock), false);
  }
  const nan = fixture('0');
  png(nan.ref, 100, 100);
  dspec(nan, { min_iou: 0.5 });
  writeFileSync(nan.spec, text(nan.spec).replace('"min_iou":0.5', '"min_iou":NaN'));
  assert.match(box(['lock', '--spec', nan.spec, '--lock', nan.lock]).err, /min_iou must be a finite number/);
  // the picture sizes, the review keys, regions, duplicate names and shared masks
  for (const [mutate, message] of [
    [(f: Case) => png(join(f.spec, '..', 'color.png'), 100, 99), /image is 100x99, view side is 100x100/],
    [(f: Case) => png(join(f.spec, '..', 'toes.png'), 99, 100), /mask is 99x100, view side is 100x100/],
  ] as const) {
    const f = fixture('0');
    png(f.ref, 100, 100);
    dspec(f);
    mutate(f);
    assert.match(box(['lock', '--spec', f.spec, '--lock', f.lock]).err, message);
  }
  for (const [review, extra, message] of [
    [{ regions: [Object.fromEntries(Object.entries(baseRegion).filter(([k]) => k !== 'structure'))] }, {}, /missing keys \[.structure.\]/],
    [{ regions: [baseRegion], more: 1 }, {}, /unknown keys \[.more.\]/],
    [{ regions: [] }, {}, /empty value/],
    [{ regions: [baseRegion, { ...baseRegion, name: 'TOES', mask: 'second.png' }] }, {}, /duplicate region name TOES/],
    [{ regions: [baseRegion, { ...baseRegion, name: 'heel' }] }, {}, /mask .* is already another region's mask/],
  ] as const) {
    const f = fixture('0');
    png(f.ref, 100, 100);
    dspec(f, {}, extra, review);
    png(join(f.spec, '..', 'second.png'), 100, 100);
    assert.match(box(['lock', '--spec', f.spec, '--lock', f.lock]).err, message);
  }
  const noViews = fixture('0');
  png(join(noViews.spec, '..', 'color.png'), 100, 100);
  writeFileSync(noViews.spec, JSON.stringify({ collection: 'Asset', detail_review: { regions: [baseRegion] } }));
  assert.match(box(['lock', '--spec', noViews.spec, '--lock', noViews.lock]).err, /needs spec.views/);

  const f = dsetup(dstate(1, 1, det()));
  const locked = JSON.parse(text(f.lock));
  const root = join(f.spec, '..');
  assert.equal(locked.spec.detail_review.regions[0].image, join(root, 'color.png'));
  assert.equal(locked.spec.detail_review.regions[0].mask, join(root, 'toes.png'));
  assert.deepEqual(Object.keys(locked.detail_references), ['toes']);
  assert.match(locked.detail_references.toes.mask.sha256, /^[0-9a-f]{64}$/);
  assert.equal(box(['lock', '--spec', f.spec, '--lock', f.lock]).json.state, 'unchanged');
  const before = text(f.lock);
  dspec(f, { min_iou: 0.7 });  // a locked region is not changed afterwards
  const moved = box(['lock', '--spec', f.spec, '--lock', f.lock]);
  assert.equal(moved.code, 2);
  assert.match(moved.err, /source spec changed|spec.detail_review changed/);
  assert.equal(text(f.lock), before);
  // a picture changed or deleted after the lock is a lock error, never a pass
  for (const [name, mutate] of [
    ['mask', (p: string) => writeFileSync(p, Buffer.concat([readFileSync(p), Buffer.from('x')]))],
    ['mask', (p: string) => rmSync(p)],
    ['image', (p: string) => png(p, 100, 99)],
  ] as const) {
    const g = dsetup(dstate(1, 1, det()));
    mutate(join(g.spec, '..', name === 'mask' ? 'toes.png' : 'color.png'));
    const r = go(g);
    assert.equal(r.json.status, 'lock_error');
    assert.equal(r.code, 2);
    assert.match(r.json.reason, new RegExp(`detail toes ${name} (changed|missing)`));
  }
});

test('a detail report is checked against the lock, and a result that is missing is never a pass', { skip }, () => {
  const ok = dsetup(dstate(1, 1, det()), { min_iou: 0.8 });
  const passed = go(ok);
  assert.equal(passed.json.status, 'passed', passed.json.reason);
  const rep = report(ok);
  assert.equal(rep.reference.detail.regions.toes.contour_px, 3);
  assert.equal(rep.reference.detail.regions.toes.lobes, 3);
  assert.ok(existsSync(rep.reference.detail.sheet));
  assert.equal(rep.attempts[0].checks.items['detail:toes:contour'].value, 3);
  assert.equal(rep.attempts[0].checks.items['detail:view:mid_3:Foot'].value, 40);
  assert.equal(JSON.parse(text(join(ok.out, 'attempt-000', 'reference.json'))).detail.regions.toes.iou, 0.9);

  // a failing region is a failure of the run with the region's own messages
  const low = dsetup(dstate(1, 1, det({ regions: { toes: toes(3, 0.7, 2) } })), { min_iou: 0.8 });
  const failed = go(low);
  assert.equal(failed.json.status, 'failed');
  assert.deepEqual(report(low).errors.filter((e: string) => e.startsWith('detail:')),
    ['detail: region toes: IoU 0.70 is below 0.8', 'detail: region toes: 2 lobes found, 3 wanted']);

  const cases: [string, Record<string, unknown>, RegExp, string][] = [
    ['no extra view', { extra: Object.fromEntries(Object.entries(extras()).filter(([k]) => k !== 'mid_3')) }, /inspection.detail.extra has no \[.mid_3.\]/, 'tool_error'],
    ['no extra at all', { extra: undefined }, /inspection.detail.extra has no/, 'tool_error'],
    ['object missing', { extra: extras({ Other: 3 }) }, /areas has no measurement for \[.Foot.\]/, 'tool_error'],
    ['fractional area', { extra: extras({ Foot: 2.5 }) }, /areas\[Foot\] must be an integer/, 'tool_error'],
    ['above is below', { extra: { ...extras(), above: { ...extras().above, elevation_deg: -5 } } }, /is not above the model/, 'tool_error'],
    ['pass although a floor is missed', { regions: { toes: toes(3, 0.7, 3) }, lie: ['toes'] }, /reports pass although/, 'tool_error'],
    ['failure without a message', { regions: { toes: toes(3, 0.9, 3, { silent: true }) } }, /failed region but no error message/, 'tool_error'],
    ['iou outside 0..1', { regions: { toes: toes(3, 1.5) } }, /iou 1.5 is not in 0..1/, 'tool_error'],
    ['negative contour', { regions: { toes: toes(-1) } }, /contour_px must not be negative/, 'tool_error'],
    ['no lobes measured', { regions: { toes: { iou: 0.9, contour: 3 } } }, /lobes must be an integer/, 'tool_error'],
  ];
  for (const [name, patch, message, status] of cases) {
    const f = dsetup(dstate(1, 1, { ...det(), ...patch }), { min_iou: 0.8 });
    const r = go(f);
    assert.equal(r.json.status, status, name);
    assert.match(r.json.reason, message, name);
    assert.equal(r.code, 2, name);
  }
  // the inspection could not render the regions: its errors stand, the detail is reported as not measured, and it is no pass
  const stopped = dsetup(dstate(1, 1, null, { errors: ['detail region toes: object Foot has no measured mesh in the GLB'] }));
  const r = go(stopped);
  assert.equal(r.json.status, 'failed');
  assert.match(report(stopped).errors.join('\n'), /detail: not measured/);
  assert.equal(report(stopped).reference.detail, undefined);
  const silent = dsetup(dstate(1, 1, null));
  assert.match(go(silent).json.reason, /no detail measurement/);
  // without detail_review nothing of this is needed, not even detail_checks
  const plain = setup(state(1, 1));
  assert.equal(go(plain).json.status, 'passed');
  assert.equal(report(plain).reference.detail, undefined);
});

test('a repair that fixes a landmark but worsens the detail is rejected and the original comes back', { skip }, () => {
  const hiddenMid = { ...extras(), mid_3: { ...extras().mid_3, areas: { Foot: 0 } } };
  const cases: [string, unknown, unknown, string, RegExp | null, Record<string, unknown>?][] = [
    ['contour +2 px', det(), det({ regions: { toes: toes(5) } }), 'regressed', /detail region toes contour distance/],
    ['contour +1 px is noise', det(), det({ regions: { toes: toes(4) } }), 'passed', null],
    ['an object vanishes from mid_3', det(), det({ extra: hiddenMid }), 'regressed', /Foot visible in mid_3.*gone now/],
    ['a lobe count error grows', det({ regions: { toes: toes(3, 0.9, 2) } }), det({ regions: { toes: toes(3, 0.9, 1) } }), 'regressed', /lobe count error/],
    ['a lobe count error is fixed', det({ regions: { toes: toes(3, 0.9, 2) } }), det(), 'passed', null],
    ['fixing the toes cannot hide a worse contour', det({ regions: { toes: toes(3, 0.9, 2) } }), det({ regions: { toes: toes(5) } }), 'regressed', /detail region toes contour distance/],
    ['a region that passed fails', det(), det({ regions: { toes: toes(3, 0.7) } }), 'regressed', /detail region toes/, { min_iou: 0.8 }],
    ['IoU worse by more than the crop outline', det(), det({ regions: { toes: toes(3, 0.8) } }), 'regressed', /IoU shortfall/],
  ];
  for (const [name, before, after, status, message, region] of cases) {
    const original = { ...dstate(1.5, 9, before), next: dstate(1.5, 4, after) };
    const f = dsetup(original, region ?? {});
    const r = go(f, '--repair', advance, '--max-repairs', '2');
    assert.equal(r.json.status, status === 'passed' ? 'passed' : 'regressed', name);
    if (message) {
      sameJson(f.blend, original);  // the original pair is back
      assert.match(JSON.stringify(attempts(f)[1].judgment.regressions), message, name);
      assert.equal(report(f).selection.selected_attempt, 0, name);
    } else {
      assert.equal(report(f).selection.selected_attempt, 1, name);
    }
  }
  // 1 px to 0 is raster noise, 2 px to 1 px is no loss; 2 px to 0 is
  for (const [seen, now, status] of [[1, 0, 'passed'], [2, 1, 'passed'], [2, 0, 'regressed']] as const) {
    const area = (n: number) => ({ ...extras(), below: { ...extras().below, areas: { Foot: n } } });
    const f = dsetup({ ...dstate(1.5, 9, det({ extra: area(seen) })), next: dstate(1.5, 4, det({ extra: area(now) })) });
    assert.equal(go(f, '--repair', advance, '--max-repairs', '2').json.status, status, `${seen} -> ${now}`);
  }
  // an object that becomes visible is no improvement by itself: the repair stays `stalled`
  const gain = dsetup({ ...dstate(1.5, 9, det({ extra: extras({ Foot: 0 }) })), next: dstate(1.5, 9, det()) });
  assert.equal(go(gain, '--repair', advance, '--max-repairs', '2').json.status, 'stalled');
  // contour 5 -> 1 is clearly closer and adopted
  const closer = dsetup({ ...dstate(1.5, 9, det({ regions: { toes: toes(5) } })), next: dstate(1.5, 8, det({ regions: { toes: toes(1) } })) });
  assert.equal(go(closer, '--repair', advance, '--max-repairs', '1').json.status, 'limit');
  assert.equal(report(closer).selection.selected_attempt, 1);
});

test('a change by hand under the same --out is compared with the best and the first detail measurement and never passes a regression', { skip }, () => {
  const at = (contour: number, tail: number, more: Record<string, unknown> = {}) => dstate(1.5, tail, det({ regions: { toes: toes(contour) } }), more);
  const f = dsetup(at(5, 9));
  assert.equal(go(f).json.status, 'failed');
  writeFileSync(f.blend, JSON.stringify(at(2, 8)));  // better contour, the landmark still fails (another distance)
  assert.equal(go(f).json.status, 'failed');
  assert.equal(attempts(f)[1].detail_history, undefined);
  const worse = at(4, 4);  // the landmark is fixed, but the contour is worse than the best (2) although better than the first (5)
  writeFileSync(f.blend, JSON.stringify(worse));
  const r = go(f);
  assert.equal(r.json.status, 'failed');
  assert.equal(r.code, 1);
  const a2 = attempts(f)[2];
  assert.match(a2.errors.join('\n'), /detail regression against the best measurement: detail region toes contour distance/);
  assert.equal(a2.detail_history.first_attempt, 0);
  assert.equal(report(f).ok, false);
  sameJson(f.blend, worse);  // a check without --repair never replaces the files
  writeFileSync(f.blend, JSON.stringify(at(2, 4)));
  assert.equal(go(f).json.status, 'passed');
  // the first measurement counts as well: it passed, the next one has a worse contour
  const g = dsetup(at(3, 1));
  assert.equal(go(g).json.status, 'passed');
  writeFileSync(g.blend, JSON.stringify(at(5, 1)));
  const h = go(g);
  assert.equal(h.json.status, 'failed');
  assert.match(attempts(g)[1].errors.join('\n'), /detail regression against the first measurement/);
  // a part that vanished from a middle view is caught by hand as well
  writeFileSync(g.blend, JSON.stringify(dstate(1.5, 1, det({ extra: { ...extras(), mid_5: { ...extras().mid_5, areas: { Foot: 0 } } } }))));
  assert.match(go(g).json.reason, /fix the listed errors/);
  assert.match(attempts(g)[2].errors.join('\n'), /Foot visible in mid_5/);
  // a change by hand that was rejected for its detail regression is no best value for the next one
  const rejected = dsetup(at(5, 9));
  assert.equal(go(rejected).json.status, 'failed');
  const lost = dstate(1.5, 4, det({ regions: { toes: toes(1) }, extra: { ...extras(), mid_5: { ...extras().mid_5, areas: { Foot: 0 } } } }));
  writeFileSync(rejected.blend, JSON.stringify(lost));
  assert.equal(go(rejected).json.status, 'failed');
  assert.ok(attempts(rejected)[1].detail_history.regressions.every((e: { against: string; item: string }) => e.against === 'best' || e.against === 'first'));
  assert.deepEqual(attempts(rejected)[1].detail_history.regressions.map((e: { item: string }) => e.item), ['detail:view:mid_5:Foot']);
  writeFileSync(rejected.blend, JSON.stringify(at(3, 4)));  // contour 3 is worse than the rejected 1 but better than the kept 5
  assert.equal(go(rejected).json.status, 'passed');
  // a rejected repair is not a best value: it was restored and is no part of the delivered files
  const s = dsetup({ ...at(5, 9), next: at(1, 9, { measured: { side: { distance: { Beak: 4.5, Tail: 9 }, visible_parts: {} } } }) });
  assert.equal(go(s, '--repair', advance, '--max-repairs', '1').json.status, 'regressed');
  writeFileSync(s.blend, JSON.stringify(at(3, 4)));
  assert.equal(go(s).json.status, 'passed');
});

test('candidate_selection judges detail values: one pixel of noise, the first and the best, vanishing parts', { skip }, () => {
  const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify(scripts)})
import candidate_selection as c
spec = {"detail_review": {"regions": [{"name": "toes", "objects": ["Foot"], "crop": [0, 0, 50, 50], "lobes": {"edge": "top", "count": 3}}]}}
def checks(contour=3, iou=0.9, lobes=3, ok=True, seen=None):
    areas = {"Foot": 40 if seen is None else seen}
    extra = {k: {"areas": areas} for k in ["mid_%d" % i for i in range(8)] + ["above", "below"]}
    row = {"iou": iou, "contour_px": contour, "lobes": lobes, "pass": ok}
    return c.extract(spec, {"detail": {"extra": extra}}, {"detail": {"regions": {"toes": row}}}, [])
def verdict(old, new):
    return c.decide(old, new)["decision"]
out = {
  "keys": sorted(checks()["items"])[:5],
  "noise": verdict(checks(3), checks(4)),
  "over": verdict(checks(3), checks(4.5)),
  "closer": verdict(checks(5, ok=False), checks(3, ok=False)),
  "fail": verdict(checks(3), checks(3, ok=False)),
  "lobes": verdict(checks(lobes=2, ok=False), checks(lobes=1, ok=False)),
  "vanish": verdict(checks(seen=2), checks(seen=0)),
  "noise_pixel": verdict(checks(seen=1), checks(seen=0)),
  "shrunk": verdict(checks(seen=2), checks(seen=1)),
  "appear": verdict(checks(seen=0), checks(seen=9)),
  "none": c.detail_regressions([], checks()),
  "first": [e["against"] for e in c.detail_regressions([checks(3)], checks(5))],
  "best": [(e["against"], e["item"]) for e in c.detail_regressions([checks(5), checks(2)], checks(4))],
  "best_ok": c.detail_regressions([checks(5), checks(2)], checks(2)),
  "peak": [e["item"] for e in c.detail_regressions([checks(seen=9), checks(seen=0)], checks(seen=0))][:1],
}
print(json.dumps(out))
`;
  const r = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    keys: ['detail:toes', 'detail:toes:contour', 'detail:toes:iou', 'detail:toes:lobes', 'detail:view:above:Foot'],
    noise: 'stalled', over: 'regressed', closer: 'adopt', fail: 'regressed', lobes: 'regressed', vanish: 'regressed', noise_pixel: 'stalled',
    shrunk: 'stalled', appear: 'stalled', none: [], first: ['first'], best: [['best', 'detail:toes:contour']], best_ok: [],
    peak: ['detail:view:mid_0:Foot'],
  });
});

test('an empty measured region is a failure with its own errors, not a tool error, and the repair loop goes on', { skip }, () => {
  const gone = det({ regions: { toes: { iou: 0, contour: 70.7, unmeasured: true } } });
  const f = dsetup(dstate(1, 1, gone));
  const r = go(f);
  assert.equal(r.json.status, 'failed');
  assert.equal(r.code, 1);
  assert.match(report(f).errors.join('\n'), /detail: region toes: measured mask is empty/);
  assert.equal(report(f).reference.detail.regions.toes.measured, false);
  // a repair that empties a region is rejected and the original comes back; it does not stop as tool_error
  const original = { ...dstate(1.5, 9, det()), next: dstate(1.5, 4, gone) };
  const g = dsetup(original);
  const bad = go(g, '--repair', advance, '--max-repairs', '2');
  assert.equal(bad.json.status, 'regressed');
  assert.equal(bad.code, 1);
  sameJson(g.blend, original);
  assert.match(JSON.stringify(attempts(g)[1].judgment.regressions), /detail region toes/);
  // an unmeasured region that is measured after the repair is an improvement
  const fixed = dsetup({ ...dstate(1.5, 4, gone), next: dstate(1.5, 4, det()) });
  assert.equal(go(fixed, '--repair', advance, '--max-repairs', '1').json.status, 'passed');
});
