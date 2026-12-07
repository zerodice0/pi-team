#!/usr/bin/env python3
"""Exercise real pi RPC lifecycle with a local synthetic provider and fresh state per case."""
import argparse
import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
CASES = ('settled', 'midrun', 'running', 'supervisor', 'notice', 'fallback', 'veto', 'autolearn', 'main', 'lead', 'decision', 'duplicate')
SWITCHES = {'settled', 'midrun', 'autolearn', 'lead'}


async def trial(case):
    with tempfile.TemporaryDirectory(prefix=f'pi-team-rpc-{case}-') as sandbox:
        base = Path(sandbox)
        home, agent, sessions = [base / name for name in ('home', 'agent', 'sessions')]
        for directory in (home, agent, sessions):
            directory.mkdir(mode=0o700)
        env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL', 'TMPDIR') if k in os.environ}
        env.update(HOME=str(home), USERPROFILE=str(home), PI_CODING_AGENT_DIR=str(agent), HANDOFF_RPC_CASE=case,
                   PI_AUTO_HANDOFF_THRESHOLD='5', PI_AUTO_HANDOFF_MAIN_SWITCH='1' if case == 'main' else '0')
        compaction = {'enabled': case not in SWITCHES and case != 'duplicate', 'keepRecentTokens': 150}
        if case == 'fallback':
            compaction['reserveTokens'] = 89_000
        (agent / 'settings.json').write_text(json.dumps({'cacheWarming': 'off', 'retry': {'enabled': False}, 'compaction': compaction}))
        if case in {'lead', 'decision'}:
            team = agent / 'teams/smoke'
            team.mkdir(parents=True)
            (team / 'team.json').write_text(json.dumps({'id': 'smoke', 'preset': 'claude', 'repo': str(base), 'worktree': str(base),
                'branch': 'rpc-test', 'base': 'main', 'baseCommit': '', 'goal': 'Synthetic fixture.', 'createdAt': int(time.time()*1000)}))
            stub = agent / 'npm/node_modules/pi-subagents'
            stub.mkdir(parents=True)
            (stub / 'package.json').write_text('{"type":"module","exports":{"./required-child-extensions":"./fixture.js"}}')
            (stub / 'fixture.js').write_text('export const registerRequiredChildExtensions = () => ({dispose(){}});')
            env.update(PI_TEAM_ROLE='lead', PI_TEAM_ID='smoke', PI_TEAM_LEAD_COMPACT_TOKENS='5000')
        (agent / 'embedding.json').write_text('{"mode":"off"}')
        if case == 'decision':
            owners = agent / 'teams/decision-pages/owners'
            owners.mkdir(parents=True)
            (owners / f"{sha256(b'lead:smoke').hexdigest()}.json").write_text('"0123456789abcdef0123456789abcdef"')
        proc = await asyncio.create_subprocess_exec('node', str(CLI), '--session-dir', str(sessions),
            '--mode', 'rpc', '--model', 'handoff-fixture/mock', '--thinking', 'off', '--no-approve', '--no-extensions', '--no-mcp',
            '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools',
            '-e', str(ROOT / 'tests/handoff-rpc-fixture.ts'), '-e', str(ROOT / 'index.ts'), cwd=base, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=2**20)
        notices = []
        errors = asyncio.create_task(proc.stderr.read())
        serial = 0

        async def send(command, **params):
            nonlocal serial
            serial += 1
            proc.stdin.write((json.dumps({'id': str(serial), 'type': command, **params}) + '\n').encode())
            await proc.stdin.drain()
            return str(serial)

        async def until(predicate):
            async with asyncio.timeout(12):
                while line := await proc.stdout.readline():
                    e = json.loads(line)
                    if e['type'] == 'response' and not e.get('success'):
                        raise RuntimeError(e)
                    if e['type'] == 'extension_ui_request' and e.get('message'):
                        notices.append(e['message'])
                    if predicate(e):
                        return e
                raise RuntimeError('RPC process exited')

        async def request(command):
            ident = await send(command)
            return (await until(lambda e: e['type'] == 'response' and e.get('id') == ident))['data']

        async def prompt(text):
            await send('prompt', message=text)
            await until(lambda e: e['type'] == 'agent_end')

        try:
            previous = (await request('get_state'))['sessionFile']
            await prompt('Remember blue-sparrow. Ignore: ' + ' bird' * 600)
            await prompt(('use-fixture-tool ' if case in {'midrun', 'fallback'} else '') + 'Reply OK. Ignore: ' + ' sea' * 600)
            deadline = time.monotonic() + 6
            while True:
                state = await request('get_state')
                if case in SWITCHES and state['sessionFile'] != previous and not state['isStreaming']:
                    break
                compact = list((agent / 'handoffs').glob('*-compact.md'))
                if compact and not state['isStreaming']:
                    break
                if case == 'duplicate' and any('another /handoff' in n for n in notices):
                    break
                if time.monotonic() > deadline:
                    raise AssertionError((case, state, notices))
                await asyncio.sleep(.05)
            old = [json.loads(line) for line in Path(previous).read_text().splitlines()]
            doc_turns = sum(e.get('customType') == 'pi-handoff-document-request' for e in old)
            if case in SWITCHES:
                assert state['sessionFile'] != previous and not state.get('pendingMessageCount', 0), state
                assert doc_turns == 1 and not any(e['type'] == 'compaction' for e in old), old
                if case == 'autolearn':
                    kinds = [e.get('customType') for e in old]
                    assert kinds.index('fixture-lesson') < kinds.index('pi-handoff-document-request'), kinds
                record = next(e for e in (await request('get_messages'))['messages'] if e.get('customType') == 'pi-handoff')
                document = Path(record['details']['document'])
                assert document.parent == agent / 'handoffs' and 'blue-sparrow' in document.read_text()
                if case == 'lead':
                    lead = json.loads((agent / 'teams/smoke/lead.json').read_text())
                    assert (lead['sessionId'], lead['sessionFile']) == (state['sessionId'], state['sessionFile']), lead
                await prompt('Keep the new branch.')
                assert json.loads(Path(state['sessionFile']).read_text().splitlines()[0])['parentSession'] == previous
            else:
                assert state['sessionFile'] == previous and doc_turns == int(case == 'veto'), (state, notices)
                assert any(e['type'] == 'compaction' for e in old) == (case != 'duplicate'), (case, notices)
                if case == 'main':
                    assert any(p.name.startswith('m-') for p in (agent / 'teams').iterdir()), notices
        finally:
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 3)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
            trace = (await errors).decode()
            if trace:
                print(trace, end='')
            for notice in notices:
                print(f'ui: {notice}')
        assert proc.returncode == 0, proc.returncode
        if case == 'midrun':
            assert trace.index('tool_turn idle=false') < trace.index('document') < trace.index('before_switch'), trace
        if case not in SWITCHES | {'veto'}:
            assert 'before_switch' not in trace, trace
        print(f'{case}: PASS', flush=True)


async def main(cases):
    for case in cases:
        await trial(case)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cases', nargs='*', choices=CASES)
    args = parser.parse_args()
    asyncio.run(main(args.cases or CASES))
