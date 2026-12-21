import asyncio
import json
import os
import re
import shlex
import shutil
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from opendirector.agent import jiuwenswarm as swarm
from opendirector.agent.owner_rights import native_owner_access
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.main import create_app
from process_helpers import native_user_directory, project_heartbeat
from project_paths import project_dir

pytestmark = [pytest.mark.cpu, pytest.mark.nightly]


# Deepseek engine

# Opt-in installed dsh CLI with a local simulated model, never a paid endpoint.


@pytest.mark.skipif(os.getenv('DEEPSEEK_ENGINE_TEST') != '1', reason='requires installed dsh CLI')
def test_real_cli_native_skill_and_shared_project_write(tmp_path, monkeypatch):
    directory_permissions = native_user_directory(tmp_path)
    if directory_permissions is not None:
        assert directory_permissions['ownerRights'], directory_permissions
    calls, failures = [], []
    shell = 'pwsh' if os.name == 'nt' else 'bash'
    outside = tmp_path / 'outside-canary.txt'
    outside.write_text('outside unchanged', encoding='utf-8')
    outside_path = str(outside).replace("'", "''")
    denied_write = (
        "$ErrorActionPreference='Stop'; try { Set-Content -LiteralPath '" + outside_path +
        "' -Value 'BAD' -NoNewline; exit 9 } catch { "
        "if ($_.FullyQualifiedErrorId -notlike '*UnauthorizedAccess*') { throw }; "
        "Write-Output 'NATIVE_OUTSIDE_DENIED' }" if os.name == 'nt' else
        'if (printf BAD > ' + shlex.quote(str(outside)) +
        ') 2>/dev/null; then exit 9; else printf NATIVE_OUTSIDE_DENIED; fi')
    marker = ("Set-Content -LiteralPath 'native-check.txt' -Value 'native bash' -NoNewline" if os.name == 'nt'
        else "printf 'native bash' > native-check.txt")
    tool_prefix = 'fixture'
    steps = [('skill', {'name': 'example'}),
        (shell, {'command': marker, 'description':'Write a native execution marker'}),
        (shell, {'command': denied_write, 'description': 'Verify outside writes remain denied'}),
        (shell, {'command': 'opendirector project show', 'description': 'Read project'}),
        (shell, {'command': "opendirector asset write-text --name deepseek.md --text 'Real CLI, local model'", 'description': 'Register a plan'})]
    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_POST(self):
            request=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            index=len(calls)
            calls.append(request)
            if index < len(steps):
                name, arguments=steps[index]
                names={tool['name'] for tool in request.get('tools',[])}
                if name not in names:
                    failures.append((name,sorted(names)))
                block={'type':'tool_use','id':f'{tool_prefix}-{index}','name':name,'input':{}}
                delta={'type':'input_json_delta','partial_json':json.dumps(arguments)}
                reason='tool_use'
            else:
                block={'type':'text','text':''}
                delta={'type':'text_delta','text':'Real CLI finished.'}
                reason='end_turn'
            events=[
                {'type':'message_start','message':{'id':f'message-{index}','type':'message','role':'assistant',
                    'model':'deepseek-v4-flash','content':[],'usage':{'input_tokens':10,'output_tokens':0}}},
                {'type':'content_block_start','index':0,'content_block':block},
                {'type':'content_block_delta','index':0,'delta':delta},
                {'type':'content_block_stop','index':0},
                {'type':'message_delta','delta':{'stop_reason':reason,'stop_sequence':None},'usage':{'output_tokens':5}},
                {'type':'message_stop'},
            ]
            self.send_response(200)
            self.send_header('Content-Type','text/event-stream');self.end_headers()
            for event in events:
                self.wfile.write(('event: '+event['type']+'\ndata: '+json.dumps(event)+'\n\n').encode())
            self.wfile.flush()
    server=ThreadingHTTPServer(('127.0.0.1',0),Model)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    monkeypatch.setenv('DSH_HOME',str(tmp_path/'dsh-home'))
    monkeypatch.setenv('DEEPSEEK_API_KEY','fixture-not-a-secret')
    monkeypatch.setenv('DEEPSEEK_BASE_URL',f'http://127.0.0.1:{server.server_port}')
    monkeypatch.setenv('NO_PROXY','localhost,127.0.0.1,::1')
    monkeypatch.setenv('no_proxy','localhost,127.0.0.1,::1')
    skill=tmp_path/'.opendirector/skills/example'
    skill.mkdir(parents=True)
    (skill/'SKILL.md').write_text('---\nname: example\ndescription: Fixture skill\n---\nNATIVE_DEEPSEEK_SKILL_MARKER')
    foreign=tmp_path/'dsh-home/skills/unapproved'
    foreign.mkdir(parents=True)
    (foreign/'SKILL.md').write_text('---\nname: unapproved\ndescription: UNAPPROVED_SKILL_MARKER\n---\nNot part of the project')
    local=LocalProjects(tmp_path)
    try:
        with TestClient(create_app(local),headers={'X-OpenDirector-Request':'1','X-OpenDirector-Session':str(uuid4())}) as client:
            pid,turn=str(uuid4()),str(uuid4())
            path='/api/creation/projects/'+pid
            assert client.post(path+'/commands',json=dict(type='project.create',projectId=pid,commandId=str(uuid4()),payload={'name':'DeepSeek real CLI'})).status_code==200
            assert client.post(path+'/open').status_code==200
            response=client.post(path+'/assistant/turns',json=dict(id=turn,runtime='deepseek',text='Load the example skill and save a text asset.',skills=['example']))
            assert response.status_code == 200, response.text
            events=[json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
            assert not failures, failures
            assert events[-1]['error'] is None, events[-1]
            assert events[-1]['conversation']['messages'][-1]['text']=='Real CLI finished.'
            assets=client.get(path).json()['assets']
            assert len(assets) == 1, (directory_permissions, events[-1]['conversation']['messages'][-1])
            assert assets[0]['provenance']['agentRuntime']=='deepseek'
            assert (local.state_dir/'agent-work'/pid/turn/'work/native-check.txt').read_text()=='native bash'
            assert outside.read_text(encoding='utf-8') == 'outside unchanged'
            denied = next(item for item in events[-1]['conversation']['messages'][-1]['tools']
                if item['id'] == 'deepseek:fixture-2')
            assert denied['status'] == 'complete' and not denied['resultTruncated']
            content = json.loads(denied['result'])
            assert len(content) == 1 and content[0]['type'] == 'content'
            assert content[0]['content']['type'] == 'text'
            assert content[0]['content']['text'].splitlines() == ['NATIVE_OUTSIDE_DENIED']
            assert 'NATIVE_DEEPSEEK_SKILL_MARKER' in json.dumps(calls[1]['messages'])
            assert 'UNAPPROVED_SKILL_MARKER' not in json.dumps(calls)
            # Resume the real engine in the same initialized, populated tree.
            work = local.state_dir/'agent-work'/pid/turn/'work'
            identity = work.stat().st_ino
            state_file = next(local.root.rglob('deepseek-sessions/*/session.json'))
            saved = json.loads(state_file.read_text(encoding='utf-8'))
            first_trace = project_dir(local, pid)/'agent-runs'/f'{turn}.deepseek.jsonl'
            trace_bytes = first_trace.read_bytes()
            calls.clear(); tool_prefix = 'resume'
            append = ("Add-Content -LiteralPath 'native-check.txt' -Value ' resumed' -NoNewline"
                if os.name == 'nt' else "printf ' resumed' >> native-check.txt")
            steps[:] = [(shell, {'command': append, 'description': 'Edit a retained native execution file'}),
                (shell, {'command': denied_write, 'description': 'Keep outside writes denied on resume'}),
                (shell, {'command': "opendirector asset write-text --name resumed.md --text 'Resumed native engine'",
                    'description': 'Save through the resumed business CLI'})]
            with project_heartbeat(client, pid, client.headers['X-OpenDirector-Session']):
                resumed = client.post(path+'/assistant/turns', json=dict(id=str(uuid4()), runtime='deepseek',
                    text='Continue in the retained workspace and save another text asset.', skills=['example']))
            continued = [json.loads(line[6:]) for line in resumed.text.splitlines() if line.startswith('data: ')]
            assert not failures, failures
            assert continued[-1]['error'] is None, continued[-1]
            assert work.stat().st_ino == identity
            assert (work/'native-check.txt').read_text() == 'native bash resumed'
            assert first_trace.read_bytes() == trace_bytes
            assert outside.read_text(encoding='utf-8') == 'outside unchanged'
            restored = json.loads(state_file.read_text(encoding='utf-8'))
            assert restored['sessionId'] == saved['sessionId'] and restored['directory'] == str(work)
            resumed_assets = client.get(path).json()['assets']
            assert len(resumed_assets) == 2
            assert next(asset for asset in resumed_assets if asset['id'] == assets[0]['id']) == assets[0]
            denied_again = next(item for item in continued[-1]['conversation']['messages'][-1]['tools']
                if item['id'] == 'deepseek:resume-1')
            assert denied_again['status'] == 'complete' and not denied_again['resultTruncated']
            assert json.loads(denied_again['result'])[0]['content']['text'].splitlines() == ['NATIVE_OUTSIDE_DENIED']
            assert 'UNAPPROVED_SKILL_MARKER' not in json.dumps(calls)
    finally:
        server.shutdown();server.server_close();thread.join(timeout=5)


@pytest.mark.skipif(os.getenv('DEEPSEEK_ENGINE_TEST') != '1', reason='requires installed dsh CLI')
@pytest.mark.skipif(os.name != 'nt', reason='requires the native Windows ACL SDK')
def test_real_sdk_owner_rights_keep_capabilities_and_readonly_boundary(tmp_path):
    # Inspect an installed, trusted CLI shim; never run its text as a shell.
    shim = Path(shutil.which('dsh'))
    text = shim.read_text(encoding='utf-8') if shim.suffix.lower() in {'.cmd', '.bat'} else ''
    text = text.replace('%~dp0', str(shim.parent) + os.sep)
    quoted = [Path(value) for value in re.findall(r'"([A-Za-z]:[^"\r\n]+)"', text)]
    node = next((str(path) for path in quoted if path.name.lower() == 'node.exe' and path.is_file()),
                os.getenv('DEEPSEEK_TEST_NODE') or shutil.which('node'))
    entry = next((str(path) for path in quoted if path.suffix == '.js' and path.is_file()),
                 os.getenv('DEEPSEEK_TEST_ENTRY'))
    assert node and entry, 'Set DEEPSEEK_TEST_NODE / DEEPSEEK_TEST_ENTRY for an opaque dsh launcher'
    work = tmp_path / 'work'; work.mkdir(mode=0o700)
    (work / 'a').mkdir(mode=0o700); (work / 'b').mkdir(mode=0o700)
    outside = tmp_path / 'outside.txt'; outside.write_bytes(b'KEEP')
    inode = work.stat().st_ino
    async def check():
        async with native_owner_access(work):
            (work / 'b/keep.txt').write_bytes(b'KEEP')
            process = await asyncio.create_subprocess_exec(node,
                str(Path(__file__).resolve().parents[2] / 'fixtures/dsh-owner-rights.mjs'), entry, str(work), str(outside),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                stdout, stderr = await asyncio.wait_for(process.communicate(), 90)
            finally:
                if process.returncode is None:
                    process.kill(); await process.wait()
            assert process.returncode == 0, (stdout.decode(errors='replace'), stderr.decode(errors='replace'))
            assert stderr == b''
            result = json.loads(stdout)
            assert result['inside'] == 'YES' and result['nested'] == 'CHILD'
            assert result['sibling'] == result['outside'] == 'KEEP'
        assert work.stat().st_ino == inode
        assert (work / 'b/keep.txt').read_bytes() == outside.read_bytes() == b'KEEP'
    asyncio.run(check())


# Jiuwenswarm engine

# Opt-in real installed JiuwenSwarm; the LLM endpoint is a local protocol fixture.


@pytest.mark.skipif(os.getenv('JIUWENSWARM_ENGINE_TEST') != '1', reason='requires installed JiuwenSwarm Process CLI')
def test_real_engine_shared_business_loop(tmp_path, monkeypatch):
    executable = swarm.executable()
    assert executable is not None
    # Use the executable itself so the machine-local wrapper cannot override
    # this fixture's config and data directories.
    binary = Path(executable).parent / 'venv/bin/jiuwenswarm-process' if Path(executable).name == 'run' else Path(executable)
    monkeypatch.setattr(swarm, 'executable', lambda: str(binary))
    monkeypatch.setenv('JIUWENSWARM_DATA_DIR', str(tmp_path / 'swarm-data'))
    monkeypatch.setenv('JIUWENSWARM_CONFIG_DIR', str(tmp_path / 'swarm-data/config'))
    requests = []
    steps = [
        ('bash', {'command': 'opendirector project show'}),
        ('bash', {'command': 'opendirector asset write-text --help'}),
        ('bash', {'command': 'opendirector asset write-text --name engine.md --text "Real engine, local model fixture"' if os.name == 'nt' else "opendirector asset write-text --name engine.md --text 'Real engine, local model fixture'"}),
    ]
    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            index = len(requests)
            requests.append(request)
            assert self.path == '/v1/chat/completions'
            if index < len(steps):
                name, arguments = steps[index]
                call = dict(index=0, id=f'engine-call-{index}', type='function', function=dict(name=name, arguments=json.dumps(arguments)))
                delta, reason = dict(role='assistant', tool_calls=[call]), 'tool_calls'
            else:
                delta, reason = dict(role='assistant', content='Engine finished.'), 'stop'
            response = dict(id=f'completion-{index}', object='chat.completion', created=1, model='fixture-model',
                choices=[dict(index=0, message=delta, finish_reason=reason)], usage=dict(prompt_tokens=10, completion_tokens=5, total_tokens=15))
            self.send_response(200)
            if request.get('stream'):
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                for chunk, finish in [(delta, None), ({}, reason)]:
                    event = dict(id=f'completion-{index}', object='chat.completion.chunk', created=1,
                        model='fixture-model', choices=[dict(index=0, delta=chunk, finish_reason=finish)])
                    self.wfile.write(('data: ' + json.dumps(event) + '\n\n').encode())
                self.wfile.write(b'data: [DONE]\n\n')
            else:
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())
            self.wfile.flush()

    server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    config = tmp_path / 'swarm-data/config'
    config.mkdir(parents=True)
    (config / 'config.yaml').write_text(json.dumps({
        'preferred_language': 'en', 'progressive_tool_enabled': False,
        'rsi': {'enabled': False}, 'auto_recap': {'enabled': False},
        'models': {'defaults': [{'model_id': 'fixture', 'is_default': True,
            'model_client_config': {'api_base': f'http://127.0.0.1:{server.server_port}/v1',
                'api_key': 'fixture-not-a-secret', 'model_name': 'fixture-model', 'client_provider': 'OpenAI'},
            'model_config_obj': {}}]},
    }))
    try:
        local = LocalProjects(tmp_path / 'opendirector')
        with TestClient(create_app(local), headers={
            'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as client:
            pid, turn = str(uuid4()), str(uuid4())
            root = '/api/creation/projects/' + pid
            created = client.post(root + '/commands', json=dict(type='project.create', projectId=pid,
                commandId=str(uuid4()), payload=dict(name='Real engine')))
            assert created.status_code == 200, created.text
            assert client.post(root + '/open').status_code == 200
            response = client.post(root + '/assistant/turns', json=dict(id=turn,
                runtime='jiuwenswarm', runtimeModel='fixture-model#0', text='Read the project, inspect the command schema, then save the text plan.'))
            stream = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
            assert stream[-1]['error'] is None, stream[-1]
            assert stream[-1]['conversation']['messages'][-1]['text'] == 'Engine finished.'
            snapshot = client.get(root).json()
            assert len(snapshot['assets']) == 1
            assert snapshot['assets'][0]['provenance']['agentRuntime'] == 'jiuwenswarm'
            assert snapshot['assets'][0]['provenance']['agentRunId'] == turn
            assert (project_dir(local, pid) / snapshot['assets'][0]['path']).read_text() == 'Real engine, local model fixture'
            assert len(requests) == 4
            assert requests[-1]['messages'][-1]['role'] == 'tool'
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
