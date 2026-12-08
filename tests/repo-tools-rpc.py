#!/usr/bin/env python3
"""Load pi-team into a real pi RPC process with a synthetic model and call the repository tools and team_ops once.

Everything lives in a temporary HOME and agent directory; the checkout under test is a throwaway git repository.
The first call may build the Rust program, so the timeout is generous."""
import argparse, asyncio, json, os, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CLI = ROOT / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'


async def run(cli):
    with tempfile.TemporaryDirectory(prefix='pi-team-repo-tools-rpc-') as sandbox:
        base = Path(sandbox)
        home, agent, sessions, repo = (base / name for name in ('home', 'agent', 'sessions', 'repo'))
        for directory in (home, agent, sessions, repo):
            directory.mkdir(mode=0o700)
        git_env = {**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@e.org', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@e.org'}
        for args in (['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'Synthetic first commit']):
            if args[0] == 'add':
                (repo / 'a.txt').write_text('alpha\n')
            subprocess.run(['git', *args], cwd=repo, env=git_env, check=True)
        (agent / 'teams/stats').mkdir(parents=True)
        (agent / 'settings.json').write_text(json.dumps({'cacheWarming': 'off', 'retry': {'enabled': False}}))
        (agent / 'embedding.json').write_text('{"mode":"off"}')
        env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'CARGO_HOME', 'RUSTUP_HOME') if k in os.environ}
        # The isolated HOME hides the rustup toolchain; point cargo at the real one when it lives in the real HOME.
        real = Path(os.path.expanduser('~'))
        env.setdefault('CARGO_HOME', str(real / '.cargo'))
        env.setdefault('RUSTUP_HOME', str(real / '.rustup'))
        env['PATH'] = f"{env['CARGO_HOME']}/bin:{env.get('PATH', '')}"
        env.update(HOME=str(home), USERPROFILE=str(home), PI_CODING_AGENT_DIR=str(agent))
        proc = await asyncio.create_subprocess_exec('node', str(cli), '--session-dir', str(sessions), '--mode', 'rpc', '--model', 'repo-tools-fixture/mock',
            '--thinking', 'off', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
            '--no-builtin-tools', '-e', str(ROOT / 'tests/repo-tools-rpc-fixture.ts'), '-e', str(ROOT / 'repo-tools/extension.ts'), '-e', str(ROOT / 'index.ts'),
            cwd=repo, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=2**20)
        errors = asyncio.create_task(proc.stderr.read())
        results = {}

        async def ask(text):
            proc.stdin.write((json.dumps({'id': '1', 'type': 'prompt', 'message': text}) + '\n').encode())
            await proc.stdin.drain()
            async with asyncio.timeout(900):
                while line := await proc.stdout.readline():
                    event = json.loads(line)
                    if event['type'] == 'response' and not event.get('success'):
                        raise RuntimeError(event)
                    if event['type'] == 'tool_execution_end':
                        results[event['toolName']] = event
                    if event['type'] == 'agent_end':
                        return
                raise RuntimeError('RPC process exited: ' + (await errors).decode())

        try:
            await ask('call repo_log {"max":1}')
            await ask('call team_ops {"command":"stats"}')
            await ask('call repo_search {"pattern":"alpha"}')
        finally:
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 10)
            except TimeoutError:
                proc.kill()
        for name, needle in (('repo_log', 'Synthetic first commit'), ('team_ops', 'no run records'), ('repo_search', 'a.txt:1:alpha')):
            event = results.get(name)
            assert event, f'{name} was not called'
            text = ''.join(part.get('text', '') for part in event['result']['content'])
            assert not event.get('isError'), f'{name} failed: {text}'
            assert needle in text, f'{name} output lacks {needle!r}: {text}'
            print(f'{name}: PASS ({text.splitlines()[0][:100]})')


parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
parser.add_argument('--cli', default=str(DEFAULT_CLI))
try:
    asyncio.run(run(parser.parse_args().cli))
except AssertionError as error:
    print(f'FAIL: {error}', file=sys.stderr)
    sys.exit(1)
