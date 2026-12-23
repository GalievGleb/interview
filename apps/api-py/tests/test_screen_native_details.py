import base64

import pytest
from pydantic import ValidationError
from test_screen_task_pipeline import _analysis_draft, _observation

from app.core.errors import AppError
from app.routers.chat import ScreenAssistPayload
from app.services import provider_adapter
from app.services.screen_task_pipeline import _extract_observation, run_screen_task_pipeline

DETAIL = 'data:image/jpeg;base64,' + base64.b64encode(b'\xff\xd8\xff\xe0test\xff\xd9').decode()

@pytest.mark.parametrize('channel,platform,typed', [
    ('stable', 'win32', True), ('alpha', 'win32', True),
    ('stable', 'darwin', False), ('dev', 'win32', False), ('', 'win32', False),
])
@pytest.mark.parametrize('explicit', [False, True])
def test_channel_screen_route_preserves_typed_details_and_model_policy(
    client, monkeypatch, signed_account, channel, platform, typed, explicit,
):
    from app.routers import chat
    from app.services import model_router
    monkeypatch.setenv('SKILLCUE_BUILD_CHANNEL', channel)
    monkeypatch.setattr(model_router.sys, 'platform', platform)
    monkeypatch.setattr(chat, '_resolve_chat', lambda *args, **kwargs: (
        'openrouter', 'custom/model' if explicit else 'old/auto', 'override' if explicit else 'auto'))
    calls = []
    async def structured(**kwargs):
        calls.append(('typed', kwargs['provider'], kwargs['model'], kwargs['payload'].current_detail_images))
        yield 'data: {"type":"done"}\n\n'
    async def legacy(*args, **kwargs):
        calls.append(('legacy', args[1], args[2], []))
        yield 'legacy'
    monkeypatch.setattr(chat, '_structured_screen_event_stream', structured)
    monkeypatch.setattr(provider_adapter, 'stream_chat', legacy)
    response = client.post('/chat/screen/stream', json={
        'image': 'overview', 'current_detail_images': [DETAIL], 'structuredScreen': True,
        **({'modelOverride': 'custom/model'} if explicit else {}),
    })
    assert response.status_code == 200
    assert calls == [('typed' if typed else 'legacy', 'openrouter',
        'custom/model' if explicit else ('deepseek/deepseek-v4.1-flash' if typed else model_router.SCREEN_DEFAULT_MODEL),
        [DETAIL] if typed else [])]

def test_detail_payload_retains_current_evidence_and_accepts_old_clients():
    payload = ScreenAssistPayload(image='overview', current_detail_images=[DETAIL])
    assert getattr(payload, 'current_detail_images', None) == [DETAIL]
    assert ScreenAssistPayload(image='overview').current_detail_images == []

@pytest.mark.parametrize('details', [
    [DETAIL] * 13, ['data:image/png;base64,YWJj'],
    ['data:image/jpeg;base64,!!!!'], ['data:image/jpeg;base64,YWJj'],
    [DETAIL + 'A' * 800000],
    ['data:image/jpeg;base64,' + base64.b64encode(b'\xff\xd8\xff' + b'a' * 310000 + b'\xff\xd9').decode()] * 2,
])
def test_rejects_malformed_or_over_budget_details_before_provider(details):
    with pytest.raises(ValidationError):
        ScreenAssistPayload(image='overview', current_detail_images=details)

@pytest.mark.asyncio
async def test_schema_retry_retains_overview_and_same_frame_details():
    calls = []
    async def complete(messages, *args, **kwargs):
        calls.append(messages[1]['content'])
        if len(calls) == 1:
            return '{}'
        return _observation(task_kind='analysis', visible_text='Visible task',
                            claim='Visible task', evidence='Visible task')
    await _extract_observation(image='overview', detail_images=[DETAIL], state=None,
        latest_correction='', context='', provider='test', model='test', reasoning=None,
        complete=complete)
    assert len(calls) == 2
    for content in calls:
        assert [part['image_url']['url'] for part in content if part['type'] == 'image_url'] == ['overview', DETAIL]
        assert 'SAME' in ' '.join(part['text'] for part in content if part['type'] == 'text')

@pytest.mark.asyncio
async def test_current_details_refresh_known_overview_only_and_never_enter_answer_or_state():
    images = ('data:image/jpeg;base64,cHJpb3I=', 'data:image/jpeg;base64,Y3VycmVudA==')
    calls = []
    async def complete(messages, *args, **kwargs):
        content = messages[1]['content']
        urls = [part['image_url']['url'] for part in content if part['type'] == 'image_url'] if isinstance(content, list) else []
        calls.append((kwargs['screen_workload_phase'], urls))
        if kwargs['screen_workload_phase'] == 'observation':
            return _observation(task_kind='find_defect', visible_text='Visible network defect',
                claim='Network error is unhandled', evidence='Visible call has no handler')
        return _analysis_draft(images, 'Network error remains unhandled.', 'Current call has no handler.')
    options = {'previous_images': (images[0],), 'current_image': images[1], 'latest_correction': '',
        'context': '', 'prior_solution_summary': None, 'provider': 'test', 'model': 'test',
        'max_tokens': 4200, 'reasoning': None, 'complete': complete}
    initial = await run_screen_task_pipeline(**options, task_action='new', task_state=None, now_ms=1000)
    calls.clear()
    refreshed = await run_screen_task_pipeline(**options, task_action='continue',
        task_state=initial.serialized_task_state, now_ms=2000, current_detail_images=[DETAIL])
    assert calls == [('observation', [images[1], DETAIL]), ('answer', [])]
    assert DETAIL not in refreshed.serialized_task_state
    calls.clear()
    await run_screen_task_pipeline(**options, task_action='new', task_state=None,
        now_ms=3000, current_detail_images=[DETAIL])
    assert calls == [('observation', [images[0]]), ('observation', [images[1], DETAIL]), ('answer', [])]

def test_legacy_route_labels_details_after_current_overview(client, monkeypatch):
    captured = []
    async def stream(messages, *args, **kwargs):
        captured.extend(messages[-1]['content'])
        yield 'answer'
    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    response = client.post('/chat/screen/stream', json={
        'image': 'overview', 'previous_images': ['old'], 'current_detail_images': [DETAIL],
    })
    assert response.status_code == 200
    assert [part['image_url']['url'] for part in captured if part['type'] == 'image_url'] == [
        'data:image/jpeg;base64,old', 'data:image/jpeg;base64,overview', DETAIL,
    ]
    label = next(part['text'] for part in captured if part['type'] == 'text' and 'CURRENT FRAME OVERVIEW' in part['text'])
    assert 'SAME' in label

def test_http_invalid_details_are_rejected_before_provider(client, monkeypatch):
    calls = []
    async def stream(*args, **kwargs):
        calls.append(args)
        yield 'must never happen'
    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    response = client.post('/chat/screen/stream', json={
        'image': 'overview', 'current_detail_images': ['data:image/jpeg;base64,!!!!'],
    })
    assert response.status_code == 422
    assert calls == []

def test_provider_codec_failure_does_not_publish_typed_evidence(client, monkeypatch, signed_account):
    monkeypatch.setenv('SKILLCUE_BUILD_CHANNEL', 'alpha')
    async def complete(*args, **kwargs):
        raise AppError('Corrupt JPEG', 400, 'invalid_image')
    monkeypatch.setattr(provider_adapter, 'complete', complete)
    response = client.post('/chat/screen/stream', json={
        'image': 'overview', 'current_detail_images': [DETAIL], 'structuredScreen': True,
    })
    assert response.status_code == 200
    assert '"type": "error"' in response.text
    assert '"type": "done"' not in response.text
    assert 'task_state' not in response.text
