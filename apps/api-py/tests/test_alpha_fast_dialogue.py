import sys

import pytest
from conftest import TestingSessionLocal
from app.routers import chat
from app.services import provider_adapter


@pytest.mark.parametrize('question', ['А почему?', 'Вернёмся к первому проекту'])
@pytest.mark.parametrize('channel', ['alpha', 'stable'])
def test_alpha_route_keeps_dialogue(question, channel, client, signed_account, monkeypatch):
    monkeypatch.setenv('SKILLCUE_BUILD_CHANNEL', channel)
    monkeypatch.setattr(sys, 'platform', 'win32')
    monkeypatch.setattr(chat, 'SessionLocal', TestingSessionLocal)
    requests = []

    async def stream(messages, provider, model, **options):
        requests.append(dict(messages=messages, model=model, options=options))
        yield 'Synthetic answer'

    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    response = client.post('/chat/interview/stream', json={
        'question': question, 'fast_answer': True, 'answer_language': 'en',
        'candidate_context': 'Orion: library API. Vega: shipping service.',
        'recent_turns': [
            {'question': 'Первый проект?', 'answer': 'Orion library API'},
            {'question': 'Второй проект?', 'answer': 'Vega shipping service'},
            {'question': 'Почему выбрали очередь?', 'answer': 'To decouple delivery'},
        ],
    })
    assert response.status_code == 200, response.text
    assert len(requests) == 1
    request = requests[0]
    assert request['model'] == 'deepseek/deepseek-v4.1-flash-1017'
    messages = request['messages']
    assert [message['role'] for message in messages] == [
        'system', 'user', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user',
    ]
    assert 'CONFIRMED CANDIDATE CONTEXT' in messages[1]['content']
    assert 'Orion: library API. Vega: shipping service.' in messages[1]['content']
    assert messages[2] == {'role': 'user', 'content': 'Первый проект?'}
    assert messages[3] == {'role': 'assistant', 'content': 'Orion library API'}
    assert messages[-2] == {'role': 'assistant', 'content': 'To decouple delivery'}
    prompt = messages[-1]['content']
    assert 'QUESTION: ' + question in prompt
    assert 'SELECTED RESUME' not in prompt
    assert 'RECENT CONVERSATION' not in prompt
    for text in ('Orion', 'Vega', 'To decouple delivery'):
        assert text in '\n'.join(message['content'] for message in messages)
    for text in (question,):
        assert text in prompt
    assert request['options']['live_fast'] is True
    assert request['options']['route_fast'] is True
    assert 'English' in prompt


@pytest.mark.parametrize('channel,platform,override,expected', [
    ('stable', 'win32', None, 'deepseek/deepseek-v4.1-flash-1017'),
    ('stable', 'win32', 'custom/model', 'custom/model'),
    ('', 'win32', None, 'qwen/qwen3.5-flash-02-23'),
    ('stable', 'darwin', None, 'deepseek/deepseek-v4.1-flash-1017'),
    ('dev', 'win32', None, 'qwen/qwen3.5-flash-02-23'),
    ('dev', 'darwin', None, 'qwen/qwen3.5-flash-02-23'),
    ('alpha', 'darwin', None, 'deepseek/deepseek-v4.1-flash-1017'),
    ('alpha', 'win32', 'custom/model', 'custom/model'),
    ('alpha', 'win32', None, 'deepseek/deepseek-v4.1-flash-1017'),
])
def test_route_model_policy(channel, platform, override, expected, client, signed_account, monkeypatch):
    monkeypatch.setenv('SKILLCUE_BUILD_CHANNEL', channel)
    monkeypatch.setattr(sys, 'platform', platform)
    monkeypatch.setattr(chat, 'SessionLocal', TestingSessionLocal)
    requests = []

    async def stream(messages, provider, model, **options):
        requests.append(model)
        yield 'Synthetic answer'

    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    response = client.post('/chat/interview/stream', json={
        'question': 'Что такое очередь?', 'model_override': override,
    })
    assert response.status_code == 200
    assert requests == [expected]


@pytest.mark.parametrize('channel,platform,count,status', [
    ('alpha', 'win32', 10, 200),
    ('alpha', 'win32', 11, 422),
    ('stable', 'win32', 10, 200),
    ('stable', 'win32', 11, 422),
    ('', 'win32', 3, 422),
    ('stable', 'darwin', 10, 200),
    ('stable', 'darwin', 11, 422),
    ('dev', 'win32', 3, 422),
    ('dev', 'darwin', 3, 422),
    ('alpha', 'darwin', 10, 200),
])
def test_history_boundary(channel, platform, count, status, client, signed_account, monkeypatch):
    monkeypatch.setenv('SKILLCUE_BUILD_CHANNEL', channel)
    monkeypatch.setattr(sys, 'platform', platform)
    monkeypatch.setattr(chat, 'SessionLocal', TestingSessionLocal)

    async def stream(*args, **kwargs):
        yield 'Synthetic answer'

    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    response = client.post('/chat/interview/stream', json={
        'question': 'А почему?',
        'recent_turns': [{'question': 'q', 'answer': 'a'}] * count,
    })
    assert response.status_code == status, response.text
