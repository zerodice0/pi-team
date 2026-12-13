import './test-isolation.ts';
import { assertTempRegistry } from './test-agent-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { getAgentDir, loadSkills } from '@earendil-works/pi-coding-agent';
import defaults from './presets.default.json' with { type: 'json' };

const temp = mkdtempSync(join(tmpdir(), 'pi-team-video-brief-'));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = join(temp, 'agent');
after(() => {
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  rmSync(temp, { recursive: true, force: true });
});
assertTempRegistry((await import('./registry.ts')).root, join(temp, 'agent'));
const { presetCatalog, roleAgent } = await import('./presets.ts');
const { roleSkillsDir } = await import('./skills.ts');

const scriptDir = join(dirname(fileURLToPath(import.meta.url)), 'role-skills', 'video-brief', 'scripts');
const probeScript = join(scriptDir, 'probe_video.py');
const exampleScript = join(dirname(fileURLToPath(import.meta.url)), 'role-skills', 'code-video-production', 'scripts', 'example_shot.py');
const run = (cmd: string, args: string[], cwd = temp) => spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
const hasTool = (name: string) => run(name, ['-version']).status === 0;
const python = hasTool('python3') || run('python3', ['--version']).status === 0;
const ffmpeg = hasTool('ffmpeg') && hasTool('ffprobe') && /libx264/.test(run('ffmpeg', ['-hide_banner', '-encoders']).stdout);
const needPython = python ? {} : { skip: 'python3 is not installed' };
const needFfmpeg = python && ffmpeg ? {} : { skip: 'python3, ffmpeg, ffprobe or libx264 is missing' };

for (const name of ['video-brief', 'code-video-production']) {
  test(`built-in presets list ${name} only for video-editor and never inline it`, () => {
    const { presets, problems } = presetCatalog(temp);
    assert.deepEqual(problems, {});
    const concrete = Object.entries(defaults.presets).filter(([, def]) => !('abstract' in def && def.abstract));
    assert.deepEqual(Object.keys(presets).sort(), concrete.map(([preset]) => preset).sort());
    for (const [preset, roles] of Object.entries(presets)) {
      for (const [role, item] of Object.entries(roles)) {
        const key = `${preset}.${role}`;
        const listed = role === 'video-editor';
        assert.equal(item.skills?.filter(skill => skill === name).length ?? 0, listed ? 1 : 0, key);
        assert.ok(!item.core?.includes(name), key);
        assert.ok(!item.optionalSkills?.includes(name), key);
        if (!listed) continue;
        for (const mode of ['team', 'main'] as const) {
          const agent = roleAgent(preset, role, item, mode);
          assert.ok(agent.skills.includes(name), key);
          assert.ok(!agent.systemPrompt.includes(`Core skill ${name}:`), key);
        }
      }
    }
    const local = loadSkills({ cwd: temp, agentDir: getAgentDir(), skillPaths: [roleSkillsDir], includeDefaults: false }).skills;
    const skill = local.find(skill => skill.name === name);
    assert.equal(skill?.filePath, join(roleSkillsDir, name, 'SKILL.md'));
    assert.equal(skill.disableModelInvocation, false);
  });
}

// Runs a Python expression with the script's functions available as `p` and returns its JSON.
function py(expr: string) {
  const code = `import sys, json\nsys.path.insert(0, ${JSON.stringify(scriptDir)})\nimport probe_video as p\nfrom fractions import Fraction\nprint(json.dumps(${expr}, default=str))`;
  const done = run('python3', ['-c', code]);
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

test('frame tables use integer timestamps and refuse frames without one', needPython, () => {
  assert.deepEqual(py(`p.frame_table({'frames': [{'pts': 0, 'duration': 1001}, {'pkt_pts': 1001, 'pkt_duration': 1001}, {'best_effort_timestamp': '2002'}]})`),
    [[0, 1001], [1001, 1001], [2002, null]]);
  const done = run('python3', ['-c', `import sys\nsys.path.insert(0, ${JSON.stringify(scriptDir)})\nimport probe_video as p\np.frame_table({'frames': [{'pts': 'N/A'}]})`]);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /no integer timestamp/);
});

test('shot boundaries, lengths and times come from frame numbers and rational timestamps', needPython, () => {
  const shots = py(`(lambda tb, table: p.build_shots(table, [37, 90], [0.0] * 37 + [0.9] + [0.0] * 52 + [0.8] + [0.0] * 19, tb, Fraction(30000, 1001)))(` +
    `Fraction(1, 30000), [(n * 1001, 1001) for n in range(110)])`);
  assert.deepEqual(shots.map((s: { id: string }) => s.id), ['SH010', 'SH020', 'SH030']);
  assert.deepEqual(shots.map((s: { start_frame: number; end_frame: number; frames: number }) => [s.start_frame, s.end_frame, s.frames]), [[0, 36, 37], [37, 89, 53], [90, 109, 20]]);
  assert.equal(shots[1].start_time, '37037/30000');
  assert.equal(shots[0].end_time, shots[1].start_time);
  assert.equal(shots[0].end_time_kind, 'M');
  assert.equal(shots[2].end_time, '11011/3000');
  assert.equal(shots[2].end_time_kind, 'C');
  assert.deepEqual(py('p.representative_frames({"start_frame": 37, "end_frame": 89})'), [37, 63, 89]);
  assert.deepEqual(py('p.representative_frames({"start_frame": 5, "end_frame": 6})'), [5, 6]);
  assert.deepEqual(py('p.representative_frames({"start_frame": 5, "end_frame": 5})'), [5]);
  // Seconds printed with six significant digits (older ffmpeg) miss the frame when multiplied by the rate.
  const wrong = py('round(float("%.6g" % (400000 * 1001 / 30000)) * 30000 / 1001)');
  assert.notEqual(wrong, 400000);
  assert.equal(py(`(400000 * 1001 * Fraction(1, 30000)) * Fraction(30000, 1001)`), '400000');
});

test('variable frame rate is told apart from timestamp rounding', needPython, () => {
  assert.equal(py(`p.is_vfr([n * 1001 for n in range(100)], Fraction(1, 30000), Fraction(30000, 1001))`), false);
  assert.equal(py(`p.is_vfr([0, 33, 67, 100, 133, 167], Fraction(1, 1000), Fraction(30))`), false);
  assert.equal(py(`p.is_vfr([0, 1001, 2002, 5005], Fraction(1, 30000), Fraction(30000, 1001))`), true);
});

test('no basis for variable frame rate is reported as unknown, not as no', needPython, () => {
  assert.equal(py('p.is_vfr([0, 1001, 2002], Fraction(1, 30000), None)'), null);
  assert.equal(py('p.is_vfr([0], Fraction(1, 30000), Fraction(30000, 1001))'), null);
  const md = py(`p.render_video_md({'name': 'a.mp4', 'format': 'x', 'duration_s': '1', 'params': {'scene': 0.3, 'silence_db': -35.0, 'silence_min': 0.45},
    'video': {'index': 0, 'codec': 'h264', 'width': 1, 'height': 1, 'r_frame_rate': '0/0', 'avg_frame_rate': '0/0', 'time_base': '1/1000', 'frame_count': 3, 'vfr': None}}, [], None, [])`);
  assert.match(md, /variable frame rate: unknown \[\?\]/);
});

test('silence frame ranges stay on the video timeline and never invent frames', needPython, () => {
  // A video whose first frame is at 1.5 s: frames start at 1.5 + n/30 for n in 0..59.
  const times = `[Fraction(3, 2) + Fraction(n, 30) for n in range(60)]`;
  const frames = (silences: string) => py(`[[r['start_frame'], r['end_frame']] for r in p.silence_frames(${silences}, ${times})]`);
  // 2.5-3.0 s on that timeline is frames 30-44; the same numbers read as relative time (1.0-1.5 s) would be frames 0-14.
  assert.deepEqual(frames('[(2.5, 3.0)]'), [[30, 44]]);
  assert.deepEqual(frames('[(0.2, 1.2)]'), [[null, null]]); // ends before the video starts: not frame 0
  assert.deepEqual(frames('[(3.6, 5.0)]'), [[null, null]]); // starts after the last frame: not a missing frame number
  assert.deepEqual(frames('[(1.0, 1.7)]'), [[0, 5]]); // overlaps the start: only real frames
  assert.deepEqual(frames('[(3.45, 9.0)]'), [[59, 59]]);
  assert.deepEqual(frames('[(2.001, 2.002)]'), [[null, null]]); // between two frame starts
});

test('cut candidates exclude frame 0, audio parsing keeps inf as null, and table cells are escaped', needPython, () => {
  assert.deepEqual(py('p.detect_cuts([0.0, 0.9, 0.3, 0.31], 0.3)'), [1, 3]);
  assert.deepEqual(py(`p.parse_scene_scores('frame:0 pts:0\\nlavfi.scene_score=0.000000\\nframe:1\\nlavfi.scene_score=0.5')`), [0, 0.5]);
  const log = 'silence_start: 1.5\nsilence_end: 2.5 | silence_duration: 1\nsilence_start: 9\nSummary:\n  I:         -inf LUFS\n  LRA:         0.0 LU\n  Peak:      -10.1 dBFS\n';
  const audio = py(`p.parse_audio(${JSON.stringify(log)}, 10.0)`);
  assert.deepEqual(audio, { integrated_lufs: null, lra_lu: 0, true_peak_dbfs: -10.1, silences: [[1.5, 2.5], [9, 10]] });
  assert.equal(py(`p.md_cell('a|b\`c\\nd')`), "a\\|b'c d");
});

// A 110-frame video at 30000/1001: black 37, white 53 and gray 20 frames, with a 1 s silence from 1.0 s.
function synthetic(dir: string, name: string, audio: 'tone' | 'silent' | 'none') {
  const file = join(dir, name);
  const args = ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30000/1001', '-f', 'lavfi', '-i', 'color=c=white:s=160x90:r=30000/1001', '-f', 'lavfi', '-i', 'color=c=gray:s=160x90:r=30000/1001'];
  const graph = ['[0:v]trim=end_frame=37,setpts=PTS-STARTPTS[a]', '[1:v]trim=end_frame=53,setpts=PTS-STARTPTS[b]', '[2:v]trim=end_frame=20,setpts=PTS-STARTPTS[c]', '[a][b][c]concat=n=3:v=1:a=0[v]'];
  const maps = ['-map', '[v]'];
  if (audio !== 'none') {
    const expr = audio === 'tone' ? 'if(between(t,1,2),0,0.3*sin(2*PI*440*t))' : '0';
    args.push('-f', 'lavfi', '-i', `aevalsrc='${expr}':s=48000:d=3.67`);
    maps.push('-map', '3:a');
  }
  const done = run('ffmpeg', [...args, '-filter_complex', graph.join(';'), ...maps, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(audio === 'none' ? [] : ['-c:a', 'aac']), file]);
  assert.equal(done.status, 0, done.stderr);
  return file;
}

function luma(file: string) {
  const done = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-vf', 'scale=16:16', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { encoding: 'buffer' });
  assert.equal(done.status, 0);
  return done.stdout.reduce((sum, v) => sum + v, 0) / done.stdout.length;
}

test('probe finds the cuts of a synthetic video and extracts the right frames', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'probe-'));
  const source = synthetic(dir, 'cuts.mp4', 'tone');
  const out = join(dir, 'out', 'cuts');
  const done = run('python3', [probeScript, 'probe', source, '--out', out]);
  assert.equal(done.status, 0, done.stderr);
  const data = JSON.parse(readFileSync(join(out, 'shots.json'), 'utf8'));
  assert.equal(data.video.frame_count, 110);
  assert.equal(data.video.vfr, false);
  assert.equal(data.video.r_frame_rate, '30000/1001');
  assert.deepEqual(data.shots.map((s: { start_frame: number; end_frame: number }) => [s.start_frame, s.end_frame]), [[0, 36], [37, 89], [90, 109]]);
  assert.equal(data.shots[1].start_time, '37037/30000');
  assert.ok(Math.abs(data.shots[1].start_time_s - 37 * 1001 / 30000) < 1e-9);
  const names = readdirSync(join(out, 'frames')).sort();
  assert.deepEqual(names, ['f000000.jpg', 'f000018.jpg', 'f000036.jpg', 'f000037.jpg', 'f000063.jpg', 'f000089.jpg', 'f000090.jpg', 'f000099.jpg', 'f000109.jpg']);
  // The last frame of shot 1 is black, the first frame of shot 2 is white, then gray.
  assert.ok(luma(join(out, 'frames', 'f000036.jpg')) < 30);
  assert.ok(luma(join(out, 'frames', 'f000037.jpg')) > 225);
  assert.ok(luma(join(out, 'frames', 'f000089.jpg')) > 225);
  const gray = luma(join(out, 'frames', 'f000090.jpg'));
  assert.ok(gray > 100 && gray < 160, String(gray));
  // Audio: one detected silence of about a second, converted to a computed frame range.
  assert.equal(data.audio.silences.length, 1);
  assert.ok(Math.abs(data.audio.silences[0].start_s - 1) < 0.05 && Math.abs(data.audio.silences[0].end_s - 2) < 0.05);
  assert.ok(data.audio.silences[0].start_frame >= 29 && data.audio.silences[0].start_frame <= 31);
  assert.equal(typeof data.audio.integrated_lufs, 'number');
  const md = readFileSync(join(out, 'VIDEO.md'), 'utf8');
  assert.match(md, /\| SH020 \| 37-89 \| 53 \|/);
  assert.match(md, /TODO\[J\]/);
  assert.match(md, /Only video-editor edits this file/);
  // The storyboard embeds each shot's start, middle and last frame by relative path, in shot order.
  const storyboard = md.split('## Storyboard')[1].split('## Shots')[0];
  const embeds = [...storyboard.matchAll(/!\[(SH\d+) (start|mid|end) frame (\d+)\]\((frames\/f\d{6}\.jpg)\)/g)];
  assert.deepEqual(embeds.map(m => `${m[1]} ${m[2]} ${m[3]}`), ['SH010 start 0', 'SH010 mid 18', 'SH010 end 36', 'SH020 start 37', 'SH020 mid 63', 'SH020 end 89', 'SH030 start 90', 'SH030 mid 99', 'SH030 end 109']);
  for (const m of embeds) assert.ok(existsSync(join(out, m[4])), m[4]);
  assert.equal(embeds[1][4], 'frames/f000018.jpg');
  assert.ok(existsSync(join(out, 'probe.json')));
});

test('probe puts silences on the video timeline when the container does not start at 0', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'offset-'));
  const source = synthetic(dir, 'cuts.mp4', 'tone');
  const ts = join(dir, 'cuts.ts');
  const remux = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', source, '-c', 'copy', '-f', 'mpegts', ts]);
  assert.equal(remux.status, 0, remux.stderr);
  const start = Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', ts]).stdout);
  assert.ok(start > 1, `MPEG-TS should not start at 0 (got ${start})`);
  assert.equal(run('python3', [probeScript, 'probe', ts, '--out', join(dir, 'ts')]).status, 0);
  const data = JSON.parse(readFileSync(join(dir, 'ts', 'shots.json'), 'utf8'));
  assert.ok(data.shots[0].start_time_s > 1);
  const [silence] = data.audio.silences;
  assert.equal(data.audio.silences.length, 1);
  // The tone is silent for 1.0-2.0 s of media time: frames 30-59 (+-2 for the audio/video start difference).
  assert.ok(Math.abs(silence.start_frame - 30) <= 2 && Math.abs(silence.end_frame - 59) <= 2, JSON.stringify(silence));
  assert.ok(silence.start_s > data.shots[0].start_time_s + 0.9, JSON.stringify([silence, data.shots[0].start_time_s]));
});

test('probe gives no frame range to a silence that only the audio reaches', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'beyond-'));
  const source = join(dir, 'short-video.mp4');
  const made = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=30000/1001,trim=end_frame=36',
    '-f', 'lavfi', '-i', "aevalsrc='if(between(t,1.5,3),0,0.3*sin(2*PI*440*t))':s=48000:d=3", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source]);
  assert.equal(made.status, 0, made.stderr);
  const done = run('python3', [probeScript, 'probe', source, '--out', join(dir, 'out')]);
  assert.equal(done.status, 0, done.stderr);
  const data = JSON.parse(readFileSync(join(dir, 'out', 'shots.json'), 'utf8'));
  const silence = data.audio.silences.at(-1);
  assert.ok(silence.start_s > 1.4 && silence.end_s > 2.9, JSON.stringify(silence));
  assert.deepEqual([silence.start_frame, silence.end_frame], [null, null]);
  assert.match(readFileSync(join(dir, 'out', 'VIDEO.md'), 'utf8'), /no video frame starts inside it \[C\]/);
});

test('probe records a missing and an all-silent audio track', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'audio-'));
  const none = run('python3', [probeScript, 'probe', synthetic(dir, 'none.mp4', 'none'), '--out', join(dir, 'none')]);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 'none', 'shots.json'), 'utf8')).audio, null);
  assert.match(readFileSync(join(dir, 'none', 'VIDEO.md'), 'utf8'), /No audio stream \[M\]/);
  const silent = run('python3', [probeScript, 'probe', synthetic(dir, 'silent.mp4', 'silent'), '--out', join(dir, 'silent')]);
  assert.equal(silent.status, 0, silent.stderr);
  const audio = JSON.parse(readFileSync(join(dir, 'silent', 'shots.json'), 'utf8')).audio;
  assert.ok(audio.integrated_lufs === null || audio.integrated_lufs <= -60, String(audio.integrated_lufs));
  assert.equal(audio.silences.length, 1);
  assert.equal(audio.silences[0].start_frame, 0);
  assert.equal(audio.silences[0].end_frame, 109);
});

test('probe never writes into an existing folder and rejects unsafe input before creating anything', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'safe-'));
  const source = synthetic(dir, 'cuts.mp4', 'none');
  const out = join(dir, 'result');
  assert.equal(run('python3', [probeScript, 'probe', source, '--out', out]).status, 0);
  writeFileSync(join(out, 'VIDEO.md'), 'edited by video-editor\n');
  writeFileSync(join(out, 'frames', 'f999999.jpg'), 'old');
  const again = run('python3', [probeScript, 'probe', source, '--out', out]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  assert.equal(readFileSync(join(out, 'VIDEO.md'), 'utf8'), 'edited by video-editor\n');
  assert.equal(readFileSync(join(out, 'frames', 'f999999.jpg'), 'utf8'), 'old');
  const empty = join(dir, 'empty');
  run('mkdir', [empty]);
  assert.equal(run('python3', [probeScript, 'probe', source, '--out', empty]).status, 1);
  for (const [index, [args, message]] of ([
    [['probe', 'https://example.com/a.mp4'], /only local files/],
    [['probe', join(dir, 'missing.mp4')], /not a regular file/],
    [['probe', dir], /not a regular file/],
    [['probe', source, '--scene', 'nan'], /--scene must be a number/],
    [['probe', source, '--scene', '2'], /--scene must be a number/],
    [['probe', source, '--silence-min', '0'], /--silence-min must be above 0/],
    [['strip', source, '--frames', '5-4'], /--frames must look like/],
    [['strip', source, '--frames', '0-3', '--step', '0'], /--frames must look like|--step/],
    [['strip', source, '--frames', '100-110'], /beyond the last frame 109/],
  ] as const).entries()) {
    const fresh = join(dir, `fresh-${index}`);
    const done = run('python3', [probeScript, ...args, '--out', fresh]);
    assert.equal(done.status, 1, `${args.join(' ')}: ${done.stderr}`);
    assert.match(done.stderr, message);
    assert.ok(!existsSync(fresh), args.join(' '));
  }
  const concat = join(dir, 'list.ffconcat');
  writeFileSync(concat, `ffconcat version 1.0\nfile '${source}'\n`);
  const refused = run('python3', [probeScript, 'probe', concat, '--out', join(dir, 'concat-out')]);
  assert.equal(refused.status, 1);
  assert.ok(!existsSync(join(dir, 'concat-out')));
});

test('strip writes numbered frames and a sheet whose cells map to frames and times', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'strip-'));
  const source = synthetic(dir, 'cuts.mp4', 'none');
  const out = join(dir, 'strip');
  const done = run('python3', [probeScript, 'strip', source, '--frames', '30-50', '--step', '5', '--out', out]);
  assert.equal(done.status, 0, done.stderr);
  const data = JSON.parse(readFileSync(join(out, 'strip.json'), 'utf8'));
  const expected = [30, 35, 40, 45, 50];
  assert.equal(expected.length, (50 - 30) / 5 + 1);
  assert.deepEqual(data.cells.map((c: { frame: number }) => c.frame), expected);
  assert.deepEqual(readdirSync(join(out, 'frames')).sort(), expected.map(n => `f${String(n).padStart(6, '0')}.jpg`));
  assert.ok(existsSync(join(out, data.sheet)));
  assert.equal(data.cells[2].time, '1001/750'); // 40 * 1001 / 30000
  assert.ok(luma(join(out, 'frames', 'f000035.jpg')) < 30);
  assert.ok(luma(join(out, 'frames', 'f000040.jpg')) > 225);
  // A range whose last frame is not on the step stops before it; the last frame itself is reachable.
  const last = run('python3', [probeScript, 'strip', source, '--frames', '104-109', '--step', '5', '--out', join(dir, 'strip-last')]);
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(readdirSync(join(dir, 'strip-last', 'frames')).sort(), ['f000104.jpg', 'f000109.jpg']);
});

test('frame numbers map to the right content in a variable frame rate video', needFfmpeg, () => {
  const dir = mkdtempSync(join(temp, 'vfr-'));
  const file = join(dir, 'vfr.mp4');
  // Frame n has luma 8n; frames 0-9 are 1/30 s apart, the rest 1/10 s apart.
  const made = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30,trim=end_frame=30',
    '-vf', "geq=lum='16+8*N':cb=128:cr=128,setpts='if(lt(N,10),N/30,10/30+(N-10)/10)/TB'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000', file]);
  if (made.status !== 0) {
    const old = run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30,trim=end_frame=30',
      '-vf', "geq=lum='16+8*N':cb=128:cr=128,setpts='if(lt(N,10),N/30,10/30+(N-10)/10)/TB'", '-vsync', '0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000', file]);
    assert.equal(old.status, 0, old.stderr);
  }
  const probed = run('python3', [probeScript, 'probe', file, '--out', join(dir, 'probe')]);
  assert.equal(probed.status, 0, probed.stderr);
  const facts = JSON.parse(readFileSync(join(dir, 'probe', 'shots.json'), 'utf8'));
  assert.equal(facts.video.vfr, true);
  assert.equal(facts.video.frame_count, 30);
  assert.match(readFileSync(join(dir, 'probe', 'VIDEO.md'), 'utf8'), /variable frame rate: yes/);
  const out = join(dir, 'strip');
  assert.equal(run('python3', [probeScript, 'strip', file, '--frames', '8-14', '--step', '2', '--out', out]).status, 0);
  const cells = JSON.parse(readFileSync(join(out, 'strip.json'), 'utf8')).cells;
  assert.deepEqual(cells.map((c: { frame: number }) => c.frame), [8, 10, 12, 14]);
  // 10/30 s for frame 10, then 1/10 s apart: frame 12 sits at 0.5333 s, not at 12/30 s.
  const [num, den] = String(cells[2].time).split('/').map(Number);
  assert.ok(Math.abs(num / (den ?? 1) - (10 / 30 + 2 / 10)) < 1e-4, cells[2].time);
  const lumas = [8, 10, 12, 14].map(n => luma(join(out, 'frames', `f${String(n).padStart(6, '0')}.jpg`)));
  assert.ok(lumas.every((v, i) => i === 0 || v > lumas[i - 1] + 8), lumas.join(','));
});

test('the code video example renders deterministic frames and verifies them', needFfmpeg, () => {
  const out = join(mkdtempSync(join(temp, 'example-')), 'shot');
  const done = run('python3', [exampleScript, out]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /frames: 24 \(expected 24\) ok/);
  assert.equal(readdirSync(join(out, 'frames')).length, 24);
  const before = readFileSync(join(out, 'frames', 'frame_000000.png'));
  assert.notEqual(run('python3', [exampleScript, out]).status, 0);
  assert.deepEqual(readFileSync(join(out, 'frames', 'frame_000000.png')), before);
});
