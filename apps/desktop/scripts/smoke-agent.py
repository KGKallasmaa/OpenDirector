"""Run one default assistant turn using the installed runtime and a fake provider."""
import json
import re
from pathlib import Path
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.chat_completions import ChatCompletions
from opendirector_api.main import create_app


workspace = Path.cwd() / 'workspace'
prompt = 'Hello from desktop smoke'
reply = f'Hello {uuid4()}'
requests = []


def provider(request):
    body = json.loads(request.content)
    requests.append(body)
    frame = {'id': 'smoke', 'object': 'chat.completion.chunk', 'created': 1, 'model': body['model']}
    chunks = [{**frame, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': reason}]}
              for delta, reason in [({'role': 'assistant', 'content': reply}, None), ({}, 'stop')]]
    stream = ''.join(f'data: {json.dumps(chunk)}\n\n' for chunk in chunks) + 'data: [DONE]\n\n'
    return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=stream)


store = LocalProjects(workspace)
config = ModelConfigs(workspace).save('agent', 'http://smoke.invalid/v1', 'smoke-model', 'smoke-only')
app = create_app(store, chat_provider=ChatCompletions(httpx.MockTransport(provider)))
headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}
with TestClient(app, headers=headers) as client:
    pid = str(uuid4())
    path = f'/api/creation/projects/{pid}'
    client.post(path + '/commands', json={
        'type': 'project.create', 'projectId': pid, 'commandId': str(uuid4()),
        'payload': {'name': 'Agent smoke'},
    }).raise_for_status()
    client.post(path + '/open').raise_for_status()
    turn = {'id': str(uuid4()), 'runtime': 'default', 'modelId': config['id'], 'text': prompt}
    response = client.post(path + '/assistant/turns', json=turn).raise_for_status()
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
    assert events and events[-1]['type'] == 'end', 'Missing assistant end event'
    if events[-1]['error'] is not None:
        for trace in workspace.rglob(turn['id'] + '.pi.jsonl'):
            for line in trace.read_text(encoding='utf-8').splitlines():
                diagnostic = json.loads(line).get('native', {}).get('stderr', '')
                missing = re.search(r"Cannot find (?:module|package) '([@a-zA-Z0-9_./-]+)'", diagnostic)
                if missing:
                    raise AssertionError(f'Missing bundled agent dependency: {missing[1]}')
        raise AssertionError(events[-1]['error'])
    assert len(requests) == 1, f'Expected one model request, got {len(requests)}'
    assert requests[0]['model'] == 'smoke-model' and prompt in json.dumps(requests[0]['messages'])
    assert ''.join(e['text'] for e in events if e['type'] == 'delta') == reply
    saved = client.get(path + '/assistant').raise_for_status().json()['messages']
    assert [message['text'] for message in saved] == [prompt, reply]
    assert saved[-1]['traceEngine'] == 'pi'
print(f'Packaged agent passed: engine=pi requests={len(requests)} reply={reply!r} saved={len(saved)}')
