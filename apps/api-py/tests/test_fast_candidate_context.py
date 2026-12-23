import pytest
from pydantic import ValidationError
from conftest import TestingSessionLocal

from app.routers import chat
from app.routers.chat import InterviewPayload
from app.services import provider_adapter
from app.services.question_intent import classify_interview_question_intent
from app.services.fast_candidate_context import (
    build_candidate_context,
    build_recent_turns_context,
    needs_personal_context,
)


@pytest.mark.parametrize('question', [
    'Какой проект вы разрабатывали?',
    'Расскажите о последнем проекте',
    'Расскажи про последний проект',
    'Над каким проектом ты работал?',
    'What project did you develop?',
])
def test_personal_project_request_includes_selected_candidate_facts(
    question, client, signed_account, monkeypatch,
):
    # A missed personal intent must not silently drop the selected resume.
    requests = []

    async def stream(messages, *_args, **_kwargs):
        requests.append(messages)
        yield 'Synthetic answer'

    monkeypatch.setattr(provider_adapter, 'stream_chat', stream)
    # Streaming opens an independent session beyond the HTTP get_db override.
    monkeypatch.setattr(chat, 'SessionLocal', TestingSessionLocal)
    response = client.post('/chat/interview/stream', json={
        'question': question, 'fast_answer': True,
        'candidate_context': 'Fictional candidate: developed Orion, a library lending API.',
    })
    assert response.status_code == 200, response.text
    assert len(requests) == 1
    assert 'developed Orion, a library lending API' in requests[0][-1]['content']
    assert classify_interview_question_intent(question)['question_intent'] == 'experience'


@pytest.mark.parametrize('question,intent', [
    ('Что такое проект в Docker Compose?', 'technical_definition'),
    ('What is a software project?', 'technical_definition'),
    ('Расскажи про последний проект. Напиши функцию add(a, b).', 'technical_task'),
    ('What project did you develop? Write a function add(a, b).', 'technical_task'),
])
def test_project_word_preserves_technical_intent(question, intent):
    strategy = classify_interview_question_intent(question)
    assert strategy['question_intent'] == intent
    assert not needs_personal_context(question, strategy['question_intent'], [])


def test_independent_source_budgets_keep_projects_with_long_resume():
    context = build_candidate_context('R' * 4000, 'Synthetic project Orion', 'Manual profile')
    assert 'R' * 3200 in context
    assert 'R' * 3201 not in context
    assert 'SELECTED RESUME' in context
    assert 'PROJECT / PROFILE FACTS' in context
    assert 'Synthetic project Orion' in context
    assert 'Manual profile' in context


def test_followup_uses_prior_project_but_unrelated_theory_does_not():
    turns = [{'question': 'Tell me about your last project', 'answer': 'I invented a giant team'}]
    assert needs_personal_context('What did you do there?', 'general', turns)
    assert not needs_personal_context('What is TCP?', 'general', turns)
    context = build_recent_turns_context(turns)
    assert 'not confirmed experience' in context
    assert 'I invented a giant team' in context


@pytest.mark.parametrize('question', [
    'А какие техники тест-дизайна ты там применял?',
    'А почему там выбрали это?',
])
def test_last_project_followup_keeps_facts(question):
    turns = [{'question': 'Расскажи про последний проект', 'answer': 'Synthetic answer'}]
    assert needs_personal_context(question, 'general', turns)
    assert not needs_personal_context('Что такое TCP?', 'general', turns)


@pytest.mark.parametrize('turns', [
    [{'question': 'q', 'answer': 'a'}] * 3,
    [{'question': 'q' * 801, 'answer': 'a'}],
    [{'question': 'q', 'answer': 'a' * 1801}],
])
def test_request_rejects_oversized_history(turns):
    with pytest.raises(ValidationError):
        InterviewPayload(question='next', recent_turns=turns)
