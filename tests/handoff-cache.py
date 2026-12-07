#!/usr/bin/env python3
"""Opt-in billable smoke test: one synthetic seed and one real Anthropic replay."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import shutil
import tempfile
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]


async def run(cli, source):
    with tempfile.TemporaryDirectory(prefix='pi-team-live-cache-') as tmp:
        base = Path(tmp)
        agent = base / 'agent'
        agent.mkdir(mode=0o700)
        env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN') if k in os.environ}
        if not (env.get('ANTHROPIC_API_KEY') or env.get('ANTHROPIC_OAUTH_TOKEN')):
            # Pi may lock or refresh auth even through a symlink. Keep only a private copy of the provider credential.
            auth = json.loads((source / 'auth.json').read_text())['anthropic']
            (agent / 'auth.json').write_text(json.dumps({'anthropic': auth}))
            (agent / 'auth.json').chmod(0o600)
        if (source / 'models-store.json').is_file():
            shutil.copyfile(source / 'models-store.json', agent / 'models-store.json')
            (agent / 'models-store.json').chmod(0o600)
        env.update(HOME=tmp, USERPROFILE=tmp, PI_CODING_AGENT_DIR=str(agent), PI_CACHE_RETENTION='short')
        (agent / 'settings.json').write_text(json.dumps({'cacheWarming': 'off', 'retry': {'enabled': False}, 'compaction': {'enabled': False}}))
        version = await asyncio.create_subprocess_exec('node', str(cli), '--version', cwd=tmp, env=env, stdout=asyncio.subprocess.PIPE)
        stdout, _ = await version.communicate()
        assert version.returncode == 0
        print(f'Pi {stdout.decode().strip()}, anthropic/claude-haiku-5-5, short tier', flush=True)
        proc = await asyncio.create_subprocess_exec('node', str(cli), '--mode', 'rpc', '--session-dir', str(base / 'sessions'),
            '--model', 'anthropic/claude-haiku-5-5', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
            '--no-themes', '--no-context-files', '--no-tools', '--thinking', 'off', '--system-prompt', 'Reply briefly.',
            '-e', str(ROOT / 'tests/handoff-cache-fixture.ts'), cwd=tmp, env=env, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=2**20)
        try:
            token = uuid4().hex
            seed = 'Reply OK. Ignore this synthetic prefix: ' + ' '.join(f'{token}-{i}' for i in range(420))
            proc.stdin.write((json.dumps({'id': 'seed', 'type': 'prompt', 'message': seed}) + '\n').encode())
            await proc.stdin.drain()
            async with asyncio.timeout(15):
                while line := await proc.stdout.readline():
                    event = json.loads(line)
                    if event.get('type') == 'response' and event.get('id') == 'seed' and not event.get('success'):
                        raise RuntimeError('Pi rejected the seed (details omitted to avoid logging credentials).')
                    if event.get('type') == 'agent_end':
                        break
            async with asyncio.timeout(14):
                reported_seed = False
                while True:
                    entries = [json.loads(line) for path in (base / 'sessions').rglob('*.jsonl') for line in path.read_text().splitlines()]
                    assistants = [e['message'] for e in entries if e.get('type') == 'message' and e.get('message', {}).get('role') == 'assistant']
                    if assistants and not reported_seed:
                        first = assistants[0]['usage']
                        print(f"seed: stop={assistants[0]['stopReason']} read={first['cacheRead']} write={first['cacheWrite']}", flush=True)
                        assert assistants[0]['stopReason'] == 'stop' and first['cacheWrite'] > 4000, 'Seed did not write a usable prefix'
                        reported_seed = True
                    warm = next((e['usage'] for e in entries if e.get('kind') == 'cache_warm_ext'), None)
                    if warm:
                        print(f"cache_warm_ext: read={warm['cacheRead']} write={warm['cacheWrite']} cost={warm['cost']['total']:.9f}", flush=True)
                        assert warm['cacheRead'] >= .9 * first['cacheWrite'] and warm['cacheWrite'] == 0
                        break
                    await asyncio.sleep(.1)
        finally:
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 3)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cli', required=True, type=lambda p: Path(p).resolve())
    parser.add_argument('--auth-dir', required=True, type=lambda p: Path(p).resolve())
    args = parser.parse_args()
    asyncio.run(run(args.cli, args.auth_dir))
