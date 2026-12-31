// Move the working scene's meshes by the field fit_views.py solved. Run once per field, on the scene the GLB came from:
//   ba --session NAME script fit-01/apply_field.js --root fit-01
// Objects are matched by the GLB's node names. Apply mirror modifiers before exporting the GLB; subdivision may stay.
const field = JSON.parse(fs.read('field.json'));
const spline = u => [(1 - u) ** 3 / 6, (3 * u ** 3 - 6 * u * u + 4) / 6, (-3 * u ** 3 + 3 * u * u + 3 * u + 1) / 6, u ** 3 / 6];
const AXES = [0, 1, 2];

// p is a world point in glTF axes (Y up).
function warp(p, group) {
  for (const step of field.steps) {
    const g = step.groups[group];
    if (!g) continue;
    const cell = [], w = [], d = [0, 0, 0];
    for (const a of AXES) {
      const t = (p[a] - g.lo[a]) / g.h, k = Math.min(Math.max(Math.floor(t), 0), g.n[a] - 4);
      cell.push(k);
      w.push(spline(t - k));
    }
    for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (let c = 0; c < 4; c++) {
      const control = g.d[((cell[0] + a) * g.n[1] + cell[1] + b) * g.n[2] + cell[2] + c];
      const m = w[0][a] * w[1][b] * w[2][c];
      for (const k of AXES) d[k] += m * control[k];
    }
    p = AXES.map(k => p[k] + d[k]);
  }
  return p;
}

function inverse(r) {
  const minor = (i, j) => {
    const [a, b] = AXES.filter(k => k !== i), [c, d] = AXES.filter(k => k !== j);
    return ((i + j) % 2 ? -1 : 1) * (r[a][c] * r[b][d] - r[a][d] * r[b][c]);
  };
  const det = AXES.reduce((sum, j) => sum + r[0][j] * minor(0, j), 0);
  return AXES.map(i => AXES.map(j => minor(j, i) / det));
}

const scene = new Map(Array.from(D.objects).filter(o => o.type === 'MESH').map(o => [o.name, o]));
const wanted = Object.keys(field.groups).filter(name => field.groups[name] !== '-1');
const missing = wanted.filter(name => !scene.has(name));
if (missing.length) throw new Error(`nothing was moved; objects missing from the scene: ${missing.join(', ')}`);

const moved = {};
for (const name of wanted) {
  const o = scene.get(name), world = Array.from(o.matrix_world, r => Array.from(r)), back = inverse(world);
  let far = 0;
  for (const v of Array.from(o.data.vertices)) {
    const co = Array.from(v.co);
    const p = AXES.map(r => world[r][0] * co[0] + world[r][1] * co[1] + world[r][2] * co[2] + world[r][3]);
    const q = warp([p[0], p[2], -p[1]], field.groups[name]);
    const d = [q[0] - p[0], -q[2] - p[1], q[1] - p[2]];
    far = Math.max(far, Math.hypot(...d));
    v.co = AXES.map(r => co[r] + back[r][0] * d[0] + back[r][1] * d[1] + back[r][2] * d[2]);
  }
  o.data.update();
  moved[name] = Number(far.toFixed(4));
}
return { moved };
