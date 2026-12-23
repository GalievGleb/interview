"""Concrete overlay tasks keep complete code while theory stays say-aloud."""

import asyncio
import json

import httpx
import pytest

from app.prompts.interview_fast import FAST_CORE_SYSTEM_PROMPT, build_fast_core_user_prompt
from app.routers import chat
from app.routers.chat import SCREEN_ASSIST_PROMPT, _answer_language_block, _finalize_live_spoken
from app.services import domain_answer_hints, provider_adapter
from app.services.domain_answer_hints import (
    resolve_domain_answer_hints,
    resolve_fast_domain_answer_hints,
    resolve_required_output_contract,
)


def test_fast_core_prompt_is_small_and_question_only():
    prompt = build_fast_core_user_prompt(
        "Что такое генератор?",
        "technical_definition",
        "\nOUTPUT LANGUAGE: Russian",
    )
    combined = FAST_CORE_SYSTEM_PROMPT + prompt
    assert "Что такое генератор?" in prompt
    assert len(combined) < 1800
    for forbidden in ("DOMAIN-SPECIFIC", "KNOWLEDGE PACK", "CANDIDATE PROFILE", "RESUME"):
        assert forbidden not in combined


def test_fast_core_prompt_requests_natural_connected_speech_not_a_memorized_template():
    prompt = build_fast_core_user_prompt(
        "Чем list отличается от tuple?",
        "technical_comparison",
        "\nOUTPUT LANGUAGE: Russian",
    )
    combined = FAST_CORE_SYSTEM_PROMPT + prompt

    assert "connected spoken sentences" in combined
    assert "Do not mechanically repeat one answer template" in combined
    assert "ordinary definition or comparison" in combined
    assert "Natural does not mean adding filler words" in combined
    assert "answer that classification explicitly" in combined


def test_fast_core_uses_a_general_accuracy_contract_instead_of_topic_cheats():
    system_prompt = FAST_CORE_SYSTEM_PROMPT

    assert "solve the question independently" in system_prompt
    assert "cover every named item" in system_prompt
    assert "guaranteed from conditional" in system_prompt
    assert "contradiction pass" in system_prompt
    assert "final state after one vs repeated identical operations" in system_prompt
    assert "separate guaranteed semantics from common implementation behavior" in system_prompt
    assert "Do not copy an incorrect premise from the question" in system_prompt
    assert "Do not invent a measured result or an arbitrary configuration" in system_prompt
    for topic_cheat in ("PATCH", "DELETE", "xdist", "staticmethod", "classmethod"):
        assert topic_cheat not in system_prompt


def test_fast_core_theory_cap_is_70_words():
    answer = " ".join(f"слово{i}." for i in range(120))
    finalized = _finalize_live_spoken(answer, "technical_definition", spoken_cap=70)
    assert len(finalized.split()) <= 70


def test_fast_implementation_prompt_requires_a_spoken_plan_and_terse_line_comments():
    prompt = build_fast_core_user_prompt(
        "Напиши декоратор, который замеряет время функции с args и kwargs.",
        "technical_task",
    )
    combined = FAST_CORE_SYSTEM_PROMPT + prompt
    assert "one short spoken plan before the code" in combined
    assert "brief inline comment on every meaningful code line" in combined
    assert "imports, decorators, def lines, branches, calls, and returns" in prompt


def test_russian_output_language_also_applies_to_inline_code_comments():
    language_block = _answer_language_block("ru")
    assert "natural-language code comments" in language_block
    assert "same output language" in language_block


TIMED_QUESTION_RU = (
    "Напиши декоратор timed(func), который измеряет время выполнения функции через "
    "time.perf_counter, сохраняет имя и docstring через functools.wraps, принимает любые "
    "args/kwargs и возвращает результат функции. Время нужно вывести даже при исключении, "
    "используя finally. Добавь полный пример: функцию add(a, b) под @timed и вызов add(2, 3). "
    "Дай готовый Python-код, а не обещание написать его. После каждой логической строки "
    "кода нужен отдельный русский комментарий."
)
TIMED_QUESTION_EN = (
    "Write code for the Python decorator timed(func), measure execution with time.perf_counter, "
    "preserve name and docstring with functools.wraps, accept args/kwargs and return the "
    "function result. Print elapsed time even on exceptions using finally. Include "
    "add(a, b) under @timed and the call add(2, 3). Return complete code. After every "
    "meaningful code line put a separate Russian comment on the following line."
)
TIMED_CODE = """```python
import time
from functools import wraps
def timed(func):
    @wraps(func)
    def wrapper(*args, **kwargs):
        started = time.perf_counter()
        try:
            return func(*args, **kwargs)
        finally:
            print(time.perf_counter() - started)
    return wrapper
@timed
def add(a, b):
    return a + b
add(2, 3)
```"""


def _capture_fast_stream(monkeypatch, question, *, answer=TIMED_CODE, fail=False):
    calls = []

    async def stream(messages, *args, **kwargs):
        calls.append((messages, kwargs))
        yield answer
        if fail:
            raise RuntimeError("offline transport failure")

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)

    async def collect():
        return [json.loads(line[6:]) async for line in chat._interview_event_stream(
            provider="openrouter", model="offline-fixture-model", source="fixture",
            payload=chat.InterviewPayload(
                question=question, fast_answer=True, model="offline-fixture-model",
                answer_language="ru", delivery_contract_version=1,
            ),
            resume="", vacancy="", db=None,
        )]

    return calls, asyncio.run(collect())


@pytest.mark.parametrize("question", [TIMED_QUESTION_RU, TIMED_QUESTION_EN])
def test_fast_stream_keeps_named_code_question_authoritative(monkeypatch, question):
    calls, events = _capture_fast_stream(monkeypatch, question)
    assert len(calls) == 1
    prompt = calls[0][0][-1]["content"]
    authoritative = prompt.split("QUESTION: ", 1)[1].split("\n\nOUTPUT LANGUAGE:", 1)[0]
    assert authoritative == question
    for requirement in (
        "timed(func)", "time.perf_counter", "functools.wraps", "args/kwargs",
        "finally", "add(a, b)", "@timed", "add(2, 3)",
    ):
        assert requirement in authoritative
    assert events[0] == {
        "type": "delivery_contract", "version": 1, "required": "code", "allow_partial": False,
    }
    assert [event["type"] for event in events] == ["delivery_contract", "chunk", "done"]
    assert events[-1]["spoken"] == TIMED_CODE
    assert calls[0][1]["require_complete"] is True
    assert calls[0][1]["max_tokens"] == 3200


@pytest.mark.parametrize("question", [
    TIMED_QUESTION_RU,
    TIMED_QUESTION_EN,
    "Write a function normalize(items). Return only code without comments or a plan.",
])
def test_explicit_question_format_overrides_fast_code_defaults(question):
    prompt = build_fast_core_user_prompt(question, "technical_task")
    guidance = prompt.split("FORMAT: ", 1)[1].split("\nQUESTION:", 1)[0]
    contract = prompt.split("CODE OUTPUT CONTRACT: ", 1)[1]
    assert "explicit formatting in QUESTION takes precedence" in guidance
    assert contract.startswith("Follow explicit formatting in QUESTION first.")
    if question.startswith("Write a function normalize"):
        assert "Do not add a spoken plan." in contract
        assert "Do not add code comments." in contract
        assert "Return only the code block; do not add prose." in contract
    else:
        assert "one short spoken plan before the code" in contract
        assert "Put a separate comment on the line immediately after every meaningful code line" in contract
        assert "Write every natural-language comment in Russian." in contract
    assert "inline comment on every meaningful code line" not in contract
    assert question in prompt


@pytest.mark.parametrize("question,aid,hint,intent", [
    ("Каки ти подадна в Питоните знаеш.", "Какие типы данных в Python ты знаешь?",
     "", "technical_list"),
    ("Сорт, точка сорт применяется?", "В чём разница между sorted() и list.sort()?",
     "sorted(iterable) returns a new list", "technical_comparison"),
    ("ОПО, который ты используешь на своей работе.",
     "ООП, который ты используешь на своей работе.", "Page Object", "practical_usage"),
])
def test_fast_stream_asr_aids_topic_without_replacing_question(
    monkeypatch, question, aid, hint, intent,
):
    calls, events = _capture_fast_stream(monkeypatch, question, answer="Краткий ответ.")
    assert len(calls) == 1
    prompt = calls[0][0][-1]["content"]
    authoritative = prompt.split("QUESTION: ", 1)[1].split("\n\nOUTPUT LANGUAGE:", 1)[0]
    assert authoritative == question
    assert "ASR TOPIC AID (auxiliary" in prompt
    assert aid in prompt
    assert hint in prompt
    assert events[0]["required"] == "text"
    assert events[-1]["type"] == "done"
    assert events[-1]["correction"]["question_intent"] == intent
    assert events[-1]["correction"]["fast_alias_used"] is True


def test_fast_named_code_transport_failure_keeps_contract_and_terminal_failure(monkeypatch):
    calls, events = _capture_fast_stream(monkeypatch, TIMED_QUESTION_RU, fail=True)
    assert len(calls) == 1
    assert [event["type"] for event in events] == [
        "delivery_contract", "chunk", "stream_failed",
    ]
    assert events[0]["required"] == "code"
    assert events[-1]["reason"] == "provider_error"


def test_report_asr_aliases_are_resolved_locally_without_an_extra_model_call():
    assert (
        domain_answer_hints.resolve_fast_question_alias("Каки ти подадна в Питоните знаеш.")
        == "Какие типы данных в Python ты знаешь?"
    )
    assert (
        domain_answer_hints.resolve_fast_question_alias("Сорт, точка сорт применяется?")
        == "В чём разница между sorted() и list.sort()?"
    )
    assert (
        domain_answer_hints.resolve_fast_question_alias(
            "Расскажи, пожалуйста, в чём разница между sort и sorted."
        )
        == "В чём разница между sorted() и list.sort()?"
    )
    ambiguous_design = "Дизайны, которые ты используешь. Я использую на своей работе."
    assert domain_answer_hints.resolve_fast_question_alias(ambiguous_design) == ambiguous_design
    explicit_test_design = (
        "Опиши, пожалуйста, технику тест-дизайна, которую ты используешь на своей работе."
    )
    assert (
        domain_answer_hints.resolve_fast_question_alias(explicit_test_design)
        == explicit_test_design
    )
    assert (
        domain_answer_hints.resolve_fast_question_alias(
            "ОПО, который ты используешь на своей работе."
        )
        == "ООП, который ты используешь на своей работе."
    )
    assert domain_answer_hints.resolve_fast_question_alias(
        "Можешь сказать, вот... Написать, можешь сказать, вот... Написать, точнее, "
        "мне функцию сейчас, декоратор, который принимает аргсы, кварксы и считает, "
        "сколько времени выполняется сама функция."
    ) == (
        "Напиши декоратор на Python, который принимает функцию с args и kwargs, "
        "замеряет время выполнения и возвращает результат."
    )


def test_spoken_sorted_alias_gets_verified_python_facts():
    hint = resolve_fast_domain_answer_hints("Сорт, точка сорт применяется?")
    assert "sorted(iterable) returns a new list" in hint
    assert "list.sort() mutates that list in place and returns None" in hint


def test_fast_sql_not_in_null_premise_gets_verified_three_valued_logic_facts():
    hint = resolve_fast_domain_answer_hints(
        "Правда ли, что NOT IN всегда безопасно исключает строки, "
        "если подзапрос может вернуть NULL?"
    )

    assert "NOT IN is not safe when the subquery can return NULL" in hint
    assert "UNKNOWN" in hint
    assert "NOT EXISTS" in hint
    assert "at least two sentences" in hint


def test_fast_cicd_hint_does_not_supply_unconfirmed_ci_vendor_names():
    hint = resolve_fast_domain_answer_hints(
        "Как ты настраивал YAML-файл? Как ты настраивал CI/CD у себя на работе?"
    )
    assert "GitLab CI" not in hint
    assert "Jenkins" not in hint


def test_russian_live_answer_removes_english_prompt_scaffolding_labels():
    answer = (
        "Decisive difference: sort меняет список на месте, sorted возвращает новый. "
        "Enforced: Docker Compose создаёт сети. Convention: имена сервисов задаются в YAML. "
        "Mechanism: конфигурация применяется декларативно."
    )
    finalized = _finalize_live_spoken(answer, "technical_definition")
    for leaked_label in ("Decisive difference", "Enforced:", "Convention:", "Mechanism:"):
        assert leaked_label not in finalized
    assert "Главное отличие:" in finalized


def test_fast_oop_usage_hint_is_grounded_in_python_ui_test_automation():
    hint = resolve_fast_domain_answer_hints("ООП, который ты используешь на своей работе.")
    for expected in ("Python", "Page Object", "локатор", "UI"):
        assert expected in hint
    assert "Singleton" not in hint
    assert "Observer" not in hint


def test_technical_task_is_not_cut_and_keeps_code_indentation():
    code_lines = [f"value_{i} = {i}  # line {i}" for i in range(60)]
    code_lines += ["def result():", "    if True:", "        return value_59"]
    answer = "```python\n" + "\n".join(code_lines) + "\n```\nКод создаёт значения по порядку."
    finalized = _finalize_live_spoken(answer, "technical_task")
    assert "value_59 = 59" in finalized
    assert "def result():\n    if True:\n        return value_59" in finalized
    assert finalized.endswith("Код создаёт значения по порядку.")


def test_theory_code_example_also_keeps_indentation_and_comments():
    answer = "Правильный вариант:\n```python\ndef f(items=None):\n    if items is None:\n        items = []  # новый список\n    return items\n```"
    finalized = _finalize_live_spoken(answer, "technical_definition")
    assert "    if items is None:" in finalized
    assert "        items = []  # новый список" in finalized


def test_theory_answer_keeps_spoken_cap():
    answer = " ".join(f"слово{i}." for i in range(130))
    finalized = _finalize_live_spoken(answer, "technical_definition")
    assert len(finalized.split()) <= 90


def test_screen_output_task_preserves_python_semantics():
    for required in (
        "НЕ переписывай",
        "весь stdout, который успел появиться ДО исключения",
        "первого необработанного исключения",
        "Сохраняй точные видимые типы и значения",
    ):
        assert required in SCREEN_ASSIST_PROMPT
    assert "s[0] = 'H'" not in SCREEN_ASSIST_PROMPT
    assert "'Female'" not in SCREEN_ASSIST_PROMPT


def test_screen_code_contract_is_copyable_and_say_aloud_in_russian():
    for required in (
        "одним fenced Markdown-блоком",
        "После КАЖДОЙ непустой содержательной строки кода",
        "короткий комментарий на русском",
        "ОТДЕЛЬНОЙ СТРОКОЙ сразу под ней",
        "Никогда не ставь пояснение справа",
        "без пустых строк между",
        "полное обновлённое решение, а не diff",
    ):
        assert required in SCREEN_ASSIST_PROMPT


def test_named_fixture_example_gets_complete_verified_order():
    hint = resolve_domain_answer_hints(
        "Как определить порядок session_fixture и fixture_1, которая зависит от fixture_3?"
    )
    sequence = (
        "session_fixture → module_fixture → autouse_fixture → fixture_3 → "
        "fixture_4 setup (up to yield) → fixture_1 → fixture_2 → test_order → "
        "fixture_4 teardown"
    )
    assert sequence in hint


def test_concrete_last_order_hint_demands_contract_specific_checks():
    hint = resolve_domain_answer_hints("Как протестировать API endpoint last_order?")
    for expected in ("200", "404", "400/422", "401", "403", "order_price", "latest"):
        assert expected in hint
    final_contract = resolve_required_output_contract("GET /client/last_order")
    assert "non-negotiable" in final_contract
    assert "include ALL" in final_contract


def _capture_live_http(monkeypatch, question, *, answer, draft=None, language="ru"):
    """Keep request shaping, event delivery and repair real; replace HTTP only."""
    requests = []

    def transport(request):
        payload = json.loads(request.content)
        requests.append(payload)
        content = draft if payload.get("stream") and draft is not None else answer
        usage = {"prompt_tokens": 40, "completion_tokens": 100, "total_tokens": 140}
        if payload.get("stream"):
            chunks = [
                {"choices": [{"delta": {"content": content}, "finish_reason": None}]},
                {"choices": [{"delta": {}, "finish_reason": "stop"}]},
                {"choices": [], "usage": usage},
            ]
            sse = "\n\n".join("data: " + json.dumps(chunk) for chunk in chunks)
            return httpx.Response(200, text=sse + "\n\ndata: [DONE]\n\n")
        return httpx.Response(200, json={
            "choices": [{"message": {"role": "assistant", "content": content},
                         "finish_reason": "stop"}], "usage": usage,
        })

    async def resolve(_provider):
        return "openrouter", "https://openrouter.ai/api/v1", "offline-key"

    monkeypatch.setattr(provider_adapter, "_resolve", resolve)

    async def collect():
        async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
            monkeypatch.setattr(provider_adapter, "get_client", lambda: client)
            return [json.loads(line[6:]) async for line in chat._interview_event_stream(
                provider="openrouter", model="deepseek/deepseek-v4.1-flash", source="fixture",
                payload=chat.InterviewPayload(
                    question=question, fast_answer=True, model="deepseek/deepseek-v4.1-flash",
                    answer_language=language, delivery_contract_version=1,
                ), resume="", vacancy="", db=None,
            )]

    return requests, asyncio.run(collect())


def _assert_selected_code_policy(message, placement, comment_language, plan):
    # Literal expectations are independent of the production selector.
    assert "honor explicit QUESTION formatting, comment placement or omission" in message
    assert "Preserve every original named requirement and dependency." in message
    assert (
        "Silently check the complete requested example, result/return flow "
        "(including returned callables where used), and exception path before final code."
    ) in message
    assert "Do not emit reasoning or self-check narration." in message
    if plan:
        assert "one short spoken plan before the code" in message
        assert "Do not add a spoken plan." not in message
    else:
        assert "Do not add a spoken plan." in message
        assert "one short spoken plan before the code" not in message
    if placement == "standalone":
        assert "Put a separate comment on the line immediately after every meaningful code line" in message
        assert "do not add inline comments or duplicate comments" in message
        assert "inline comment on every meaningful code line" not in message
        assert "Do not add code comments." not in message
    elif placement == "none":
        assert "Do not add code comments." in message
        assert "inline comment on every meaningful code line" not in message
        assert "Put a separate comment" not in message
    else:
        assert "brief inline comment on every meaningful code line" in message
        assert "When using that default layout, do not leave those lines bare" in message
        assert "Put a separate comment" not in message
    if comment_language:
        assert f"Write every natural-language comment in {comment_language}." in message


def _assert_outbound_code_format_policy(payload, question, placement, comment_language, plan):
    system, user = payload["messages"][:2]
    assert system["role"] == "system"
    assert user["role"] == "user"
    original = user["content"].split("QUESTION: ", 1)[1].split("\n\nOUTPUT LANGUAGE:", 1)[0]
    assert original == question
    for message in (system["content"], user["content"]):
        _assert_selected_code_policy(message, placement, comment_language, plan)
    # The output-language preference must not overrule an explicitly different
    # comment language or introduce another comment directive for code-only.
    instructions = user["content"].replace(question, "")
    assert "natural-language code comments must use the same output language." not in instructions
    assert "Keep code comments in the requested answer language." not in instructions
    assert "Only when QUESTION does not specify a format, start" not in user["content"]


SELECTED_LAYOUT_CASES = [
    (TIMED_QUESTION_RU, "ru", "standalone", "Russian", True),
    (TIMED_QUESTION_EN, "en", "standalone", "Russian", True),
    ("Write a function add(a, b) in Python. Put a separate English comment on the line "
     "after each meaningful code line.", "en", "standalone", "English", True),
    ("Write a function add(a, b) in Python. No inline comments; use standalone English "
     "comments after each meaningful code line.", "en", "standalone", "English", True),
    ("Write a function add(a, b) in Python.", "en", "inline", "requested output language", True),
    ("Write a function add(a, b) in Python. Return only code without comments or a plan.",
     "en", "none", None, False),
    ("Write a function add(a, b) in Python. No plan. Use standalone English comments "
     "after each meaningful code line.", "en", "standalone", "English", False),
    ("Напиши функцию add(a, b) на Python. Только код без комментариев и без плана.",
     "ru", "none", None, False),
    ("Write a function add(a, b) in Python. No prose. Put a separate comment in Russian "
     "after every meaningful code line.", "en", "standalone", "Russian", False),
    ("Write a function add(a, b) in Python. Use standalone English comments after each "
     "meaningful code line. No comments.", "en", "none", None, True),
    ("Write a function add(a, b) in Python. Return code-only. No inline comments; "
     "use standalone English comments after each meaningful code line.",
     "en", "standalone", "English", False),
    ("Write a function add(a, b) in Python. Its docstring must be exactly "
     "'All natural-language code comments must use the same output language.'. "
     "Use standalone English comments after each meaningful code line.",
     "en", "standalone", "English", True),
]


@pytest.mark.parametrize("question,language,placement,comment_language,plan", SELECTED_LAYOUT_CASES)
def test_live_code_layout_contract_reaches_full_event_transport(
    monkeypatch, question, language, placement, comment_language, plan,
):
    # Static fixture is protocol evidence, never proof of real model compliance.
    answer = TIMED_CODE if question == TIMED_QUESTION_RU else "```python\ndef add(a, b):\n    return a + b\n```"
    requests, events = _capture_live_http(monkeypatch, question, answer=answer, language=language)
    assert len(requests) == 1
    _assert_outbound_code_format_policy(requests[0], question, placement, comment_language, plan)
    if "only code" in question or "Только код" in question or "No prose" in question or "code-only" in question:
        for message in requests[0]["messages"]:
            assert "Return only the code block; do not add prose." in message["content"]
    assert requests[0]["reasoning"] == {"effort": "low", "exclude": True}
    assert requests[0]["max_tokens"] == 3200
    assert requests[0]["provider"] == {"sort": "throughput"}
    assert events[0] == {
        "type": "delivery_contract", "version": 1, "required": "code", "allow_partial": False,
    }
    assert [event["type"] for event in events] == ["delivery_contract", "chunk", "done"]
    assert events[-1]["spoken"] == answer


@pytest.mark.parametrize("question,language,placement,comment_language,plan", SELECTED_LAYOUT_CASES)
def test_live_code_repair_keeps_original_layout_and_shared_reasoning(
    monkeypatch, question, language, placement, comment_language, plan,
):
    answer = TIMED_CODE if question in (TIMED_QUESTION_RU, TIMED_QUESTION_EN) else "```python\ndef add(a, b):\n    return a + b\n```"
    requests, events = _capture_live_http(
        monkeypatch, question, answer=answer, draft="I will write the code next.", language=language,
    )
    assert len(requests) == 2
    stream, repair = requests
    assert stream["stream"] is True
    assert not repair.get("stream")
    assert repair["messages"][:2] == stream["messages"]
    _assert_outbound_code_format_policy(repair, question, placement, comment_language, plan)
    instruction = repair["messages"][-1]["content"]
    _assert_selected_code_policy(instruction, placement, comment_language, plan)
    if "only code" in question or "Только код" in question or "No prose" in question or "code-only" in question:
        assert "Return only the code block; do not add prose." in instruction
    assert "with the requested example/call and concise inline comments" not in instruction
    assert "INVALID DRAFT:\nI will write the code next." in instruction
    assert repair["reasoning"] == {"effort": "low", "exclude": True}
    assert repair["max_tokens"] == 3200
    assert repair["model"] == "deepseek/deepseek-v4.1-flash"
    assert events[0]["type"] == "delivery_contract"
    assert events[-1]["type"] == "done"
    assert events[-1]["spoken"] == answer
    assert events[-1]["correction"]["codeDeliveryRepaired"] is True


@pytest.mark.parametrize("literal", ["No comments.", "No plan.", "Only code."])
@pytest.mark.parametrize("repair", [False, True])
def test_quoted_data_does_not_change_code_format(monkeypatch, literal, repair):
    question = (
        "Write a function add(a, b) in Python. Its docstring must be exactly "
        f"'{literal}'. Use standalone English comments after each meaningful code line."
    )
    answer = "```python\ndef add(a, b):\n    return a + b\n```"
    requests, events = _capture_live_http(
        monkeypatch, question, answer=answer,
        draft="I will write the code next." if repair else None, language="en",
    )
    assert len(requests) == (2 if repair else 1)
    for request in requests:
        for message in request["messages"][:2]:
            text = message["content"]
            assert "one short spoken plan before the code" in text
            assert "immediately after every meaningful code line" in text
            assert "Write every natural-language comment in English." in text
            assert "Do not add code comments." not in text
            assert "Do not add a spoken plan." not in text
            assert "Return only the code block; do not add prose." not in text
        assert question in request["messages"][1]["content"]
    if repair:
        text = requests[-1]["messages"][-1]["content"]
        assert "immediately after every meaningful code line" in text
        assert "Do not add code comments." not in text
    assert events[-1]["type"] == "done"


@pytest.mark.parametrize("repair", [False, True])
def test_before_comments_are_not_moved_after(monkeypatch, repair):
    question = (
        "Write a function add(a, b) in Python. Put a separate English comment "
        "before each meaningful code line."
    )
    requests, _ = _capture_live_http(
        monkeypatch, question, answer="```python\ndef add(a, b):\n    return a + b\n```",
        draft="I will write the code next." if repair else None, language="en",
    )
    for request in requests:
        texts = [message["content"] for message in request["messages"][:2]]
        if not request.get("stream"):
            texts.append(request["messages"][-1]["content"])
        for text in texts:
            assert "immediately before every meaningful code line" in text
            assert "immediately after every meaningful code line" not in text
            assert "inline comment on every meaningful code line" not in text


@pytest.mark.parametrize("data", [
    "'No comments. No plan. Only code. Russian comments.'",
    '"No comments. No plan. Only code. Russian comments."',
    "'''No comments.\nNo plan. Only code. Russian comments.'''",
    '\"\"\"No comments.\nNo plan. Only code. Russian comments.\"\"\"',
    "‘No comments. No plan. Only code. Russian comments.’",
    "“No comments. No plan. Only code. Russian comments.”",
    r"'literal \' No comments. No plan. Only code. Russian comments.'",
    r'"literal \" No comments. No plan. Only code. Russian comments."',
    "`No comments. No plan. Only code. Russian comments.`",
    "``No comments. `nested` No plan. Only code. Russian comments.``",
    "```python\n# No comments. No plan. Only code. Russian comments.\n```",
    "~~~~python\n# No comments. No plan. Only code. Russian comments.\n~~~~",
    "    # No comments. No plan. Only code. Russian comments.",
    "\t# No comments. No plan. Only code. Russian comments.",
    "Example: No comments. No plan. Only code. Russian comments.",
    "Examples:\nNo comments.\nNo plan. Only code. Russian comments.",
    "Example:\nFormatting is only code.",
    "Example:\nRequirements say no plan and no comments.",
    "Пример:\nФорматирование предполагает только код.",
    "Пример:\nТребования описывают только код без комментариев.",
    "Sample input: No comments. No plan. Only code. Russian comments.",
    "Sample output:\nNo comments. No plan. Only code. Russian comments.",
    "Input: No comments. No plan. Only code. Russian comments.",
    "Output:\nNo comments. No plan. Only code. Russian comments.",
    "Пример: No comments. No plan. Only code. Russian comments.",
    "Примеры:\nNo comments. No plan. Only code. Russian comments.",
    "Входные данные: No comments. No plan. Only code. Russian comments.",
    "Выходные данные:\nNo comments. No plan. Only code. Russian comments.",
    "Пример ввода: No comments. No plan. Only code. Russian comments.",
    "Пример вывода:\nNo comments. No plan. Only code. Russian comments.",
])
@pytest.mark.parametrize("boundary", ["\n\n", "\nRequirements:\n", "\n## Formatting\n"])
@pytest.mark.parametrize("repair", [False, True])
def test_directive_ownership_data_cannot_override_outside_directives(
    monkeypatch, data, boundary, repair,
):
    question = (
        "Write a function add(a, b) in Python. Preserve the supplied data:\n"
        + data + boundary
        + "Use standalone English comments after each meaningful code line."
    )
    requests, events = _capture_live_http(
        monkeypatch, question, answer="```python\ndef add(a, b):\n    return a + b\n```",
        draft="I will write the code next." if repair else None, language="en",
    )
    assert len(requests) == (2 if repair else 1)
    for request in requests:
        _assert_outbound_code_format_policy(request, question, "standalone", "English", True)
        texts = [message["content"] for message in request["messages"][:2]]
        if not request.get("stream"):
            texts.append(request["messages"][-1]["content"])
        for text in texts:
            _assert_selected_code_policy(text, "standalone", "English", True)
            assert "Return only the code block; do not add prose." not in text
    assert events[-1]["type"] == "done"


@pytest.mark.parametrize("directive,side,language", [
    ("Put a separate English comment before each meaningful code line.", "before", "English"),
    ("Before each meaningful code line, put a separate English comment.", "before", "English"),
    ("Put a separate English comment after each meaningful code line.", "after", "English"),
    ("Put standalone English comments on the following line.", "after", "English"),
    ("Put standalone English comments on the next line.", "after", "English"),
    ("Перед каждой строкой кода нужен отдельный русский комментарий.", "before", "Russian"),
    ("Добавь отдельный русский комментарий до каждой строки кода.", "before", "Russian"),
    ("После каждой строки кода нужен отдельный русский комментарий.", "after", "Russian"),
    ("Добавь отдельный русский комментарий следующей строкой.", "after", "Russian"),
    ("Use standalone English comments.", "unspecified", "English"),
    ("Use English comments on separate lines.", "unspecified", "English"),
    ("Use separate English comments beside each meaningful code line.", "unspecified", "English"),
    ("Use separate English comments above each meaningful code line.", "unspecified", "English"),
    ("Before calculating the sum, use standalone English comments.", "unspecified", "English"),
    ("Use standalone English comments after calculating the sum.", "unspecified", "English"),
    ("Before reading each input line, use standalone English comments.", "unspecified", "English"),
    ("Use standalone English comments after processing each input line.", "unspecified", "English"),
    ("Use standalone English comments before validating each meaningful code line.",
     "unspecified", "English"),
    ("Use standalone English comments after executing every meaningful code line.",
     "unspecified", "English"),
    ("Перед обработкой каждой строки кода используй отдельные русские комментарии.",
     "unspecified", "Russian"),
    ("Используй отдельные русские комментарии после обработки каждой строки кода.",
     "unspecified", "Russian"),
    ("Use separate English comments before and beside each line.", "unspecified", "English"),
    ("Use separate English comments before and after each meaningful code line.", "unspecified", "English"),
    ("Use standalone English comments after and before each meaningful code line.",
     "unspecified", "English"),
    ("Используй отдельные русские комментарии после и перед каждой строкой кода.",
     "unspecified", "Russian"),
    ("Используй отдельные русские комментарии перед и после каждой строкой кода.",
     "unspecified", "Russian"),
    ("Use separate English comments before each line; put separate English comments after each line.",
     "unspecified", "English"),
    ("Before writing code, calculate the sum. Use standalone English comments.",
     "unspecified", "English"),
    ("Use standalone English comments. Report a value after processing.", "unspecified", "English"),
    ("Don't omit standalone English comments before each meaningful code line.", "before", "English"),
])
@pytest.mark.parametrize("repair", [False, True])
def test_directive_ownership_placement_reaches_stream_and_repair(
    monkeypatch, directive, side, language, repair,
):
    question = "Write a function add(a, b) in Python. " + directive
    requests, events = _capture_live_http(
        monkeypatch, question, answer="```python\ndef add(a, b):\n    return a + b\n```",
        draft="I will write the code next." if repair else None, language="en",
    )
    assert len(requests) == (2 if repair else 1)
    for request in requests:
        original = request["messages"][1]["content"].split("QUESTION: ", 1)[1].split(
            "\n\nOUTPUT LANGUAGE:", 1,
        )[0]
        assert original == question
        texts = [message["content"] for message in request["messages"][:2]]
        if not request.get("stream"):
            texts.append(request["messages"][-1]["content"])
        for text in texts:
            assert "one short spoken plan before the code" in text
            assert f"Write every natural-language comment in {language}." in text
            assert "Do not add code comments." not in text
            assert "inline comment on every meaningful code line" not in text
            if side == "unspecified":
                assert "Use separate comments and honor their placement in QUESTION" in text
                assert "immediately before every meaningful code line" not in text
                assert "immediately after every meaningful code line" not in text
            else:
                assert f"immediately {side} every meaningful code line" in text
                opposite = "after" if side == "before" else "before"
                assert f"immediately {opposite} every meaningful code line" not in text
    assert events[-1]["type"] == "done"


@pytest.mark.parametrize("directive,placement,plan,only_code", [
    ("No comments.", "none", True, False),
    ("No plan.", "inline", False, False),
    ("Only code.", "inline", False, True),
    ("No prose.", "inline", False, True),
    ("No inline comments; use standalone English comments after each line.",
     "standalone", True, False),
    ("Только код без комментариев и без плана.", "none", False, True),
])
@pytest.mark.parametrize("repair", [False, True])
def test_directive_ownership_outside_omissions_still_apply(
    monkeypatch, directive, placement, plan, only_code, repair,
):
    question = "Write a function add(a, b) in Python. " + directive
    requests, events = _capture_live_http(
        monkeypatch, question, answer="```python\ndef add(a, b):\n    return a + b\n```",
        draft="I will write the code next." if repair else None, language="en",
    )
    assert len(requests) == (2 if repair else 1)
    for request in requests:
        _assert_outbound_code_format_policy(request, question, placement, None, plan)
        texts = [message["content"] for message in request["messages"][:2]]
        if not request.get("stream"):
            texts.append(request["messages"][-1]["content"])
        for text in texts:
            _assert_selected_code_policy(text, placement, None, plan)
            assert ("Return only the code block; do not add prose." in text) == only_code
    assert events[-1]["type"] == "done"


def test_ordinary_live_prompt_stays_compact_without_code_system_policy(monkeypatch):
    question = "Что такое протокол?"
    requests, events = _capture_live_http(
        monkeypatch, question, answer="Протокол задаёт правила обмена.", language=None,
    )
    assert len(requests) == 1
    system, user = requests[0]["messages"]
    assert system == {"role": "system", "content": FAST_CORE_SYSTEM_PROMPT}
    assert user == {"role": "user", "content": (
        "INTENT: technical_definition\nFORMAT: Define precisely, explain the mechanism and one "
        "concrete use. Add a limitation only if correctness needs it or it was asked. No labels."
        "\nQUESTION: Что такое протокол?"
    )}
    assert len(system["content"] + user["content"]) < 1800
    assert "honor explicit QUESTION formatting" not in system["content"]
    assert requests[0]["max_tokens"] == 750
    assert requests[0]["reasoning"] == {"enabled": False, "exclude": True}
    assert events[0]["required"] == "text"
    assert events[-1]["type"] == "done"
