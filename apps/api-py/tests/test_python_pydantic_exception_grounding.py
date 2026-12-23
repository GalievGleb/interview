"""Closed role grounding replay; candidate Python remains unexecuted."""

import json

import pytest
from test_python_delivery_literals_pydantic import (
    PRESENTED_COMMENT_LAYOUT,
    assert_presented_code_equivalent,
)

from app.services.python_screen_profiles import ground_profile_requirements
from app.services.screen_task_pipeline import run_screen_task_pipeline
from app.services.screen_task_state import deserialize_screen_task_state

SAVED_OBSERVATION = "{\n  \"task_kind\": \"code\",\n  \"response_kind\": \"code_solution\",\n  \"correction_mode\": \"exact_new\",\n  \"objective\": \"Write a Pydantic v2 model BookingInput with fields booking_id (int, strictly greater than 0), guest_name (str, strip whitespace, minimum 2 characters), nights (int, from 1 to 30 inclusive), plan (Literal['Trial_B', 'Beta_1'], preserve case exactly). Use standard Pydantic validation. Provide model code, imports, and an example of correct creation. Additional condition: forbid extra fields; unknown field must raise ValidationError.\",\n  \"public_contract\": [\n    \"Class name: BookingInput\",\n    \"Field booking_id: int, strictly greater than 0\",\n    \"Field guest_name: str, strip whitespace, minimum 2 characters\",\n    \"Field nights: int, from 1 to 30 inclusive\",\n    \"Field plan: Literal['Trial_B', 'Beta_1'], preserve case exactly\",\n    \"Use standard Pydantic validation\",\n    \"Provide model code, imports, and example of correct creation\",\n    \"Forbid extra fields; unknown field must raise ValidationError\"\n  ],\n  \"constraints\": [\n    \"Use Pydantic v2\",\n    \"Use standard Pydantic validation\",\n    \"Forbid extra fields\"\n  ],\n  \"allow_join\": false,\n  \"allow_cte\": false,\n  \"allow_json\": false,\n  \"allow_helper\": false,\n  \"required_python_signatures\": [],\n  \"required_python_calls\": [\n    \"Field\",\n    \"ValidationError\"\n  ],\n  \"required_sql_identifiers\": [],\n  \"required_sql_clauses\": [],\n  \"required_sql_bound_ids\": [],\n  \"required_literals\": [\n    \"0\",\n    \"2\",\n    \"1\",\n    \"30\",\n    \"Trial_B\",\n    \"Beta_1\"\n  ],\n  \"code_language\": \"python\",\n  \"python_shape\": \"class\",\n  \"expected_sql_statement_kind\": null,\n  \"requested_item_count\": null,\n  \"requested_item_count_explicit\": false,\n  \"checklist_new_only\": false,\n  \"checklist_scope\": null,\n  \"visible_text\": \"Написать Pydantic v2 модель BookingInput. booking_id: int, строго больше 0. guest_name: str, убрать пробелы по краям; минимум 2 символа. nights: int, от 1 до 30 включительно. plan: Literal['Trial_B', 'Beta_1']. Сохранить регистр точно. Использовать стандартную валидацию Pydantic. Код модели, импорты и пример корректного создания. Дополнительное условие ниже: Запретить лишние поля: неизвестное поле должно вызвать ValidationError.\",\n  \"findings\": [\n    {\n      \"claim\": \"The task requires a Pydantic v2 model named BookingInput with specific field constraints and extra field prohibition.\",\n      \"evidence\": \"Написать Pydantic v2 модель BookingInput. booking_id: int, строго больше 0. guest_name: str, убрать пробелы по краям; минимум 2 символа. nights: int, от 1 до 30 включительно. plan: Literal['Trial_B', 'Beta_1']. Сохранить регистр точно. Использовать стандартную валидацию Pydantic. Код модели, импорты и пример корректного создания. Дополнительное условие ниже: Запретить лишние поля: неизвестное поле должно вызвать ValidationError.\",\n      \"kind\": \"requirement\"\n   , \"supersedes\": null}\n  ],\n  \"sources\": [\n    {\n      \"text\": \"Написать Pydantic v2 модель BookingInput. booking_id: int, строго больше 0. guest_name: str, убрать пробелы по краям; минимум 2 символа. nights: int, от 1 до 30 включительно. plan: Literal['Trial_B', 'Beta_1']. Сохранить регистр точно. Использовать стандартную валидацию Pydantic. Код модели, импорты и пример корректного создания. Дополнительное условие ниже: Запретить лишние поля: неизвестное поле должно вызвать ValidationError.\",\n      \"kind\": \"task_text\"\n    , \"supersedes\": null}\n  ]\n}"
SAVED_ANSWER = "Создать Pydantic‑v2‑модель `BookingInput` с ограничениями полей, запретом лишних полей через `extra='forbid'` и примером корректного создания; неизвестное поле вызовет `ValidationError`.\n\n```python\nfrom typing import Literal  # импортируем Literal для ограничения допустимых значений поля plan\nfrom typing_extensions import Annotated  # импортируем Annotated для наложения ограничений на строку\nfrom pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError  # импортируем базовые компоненты Pydantic v2\n\nclass BookingInput(BaseModel):  # объявляем модель входных данных бронирования\n    model_config = ConfigDict(extra='forbid')  # запрещаем лишние поля: неизвестное поле вызовет ValidationError\n\n    booking_id: int = Field(gt=0)  # booking_id должен быть строго больше 0\n    guest_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2)]  # убираем пробелы по краям и требуем минимум 2 символа\n    nights: int = Field(ge=1, le=30)  # nights должен быть от 1 до 30 включительно\n    plan: Literal['Trial_B', 'Beta_1']  # plan допускает только Trial_B или Beta_1 с точным сохранением регистра\n\nbooking = BookingInput(  # создаём корректный пример экземпляра модели\n    booking_id=1,  # передаём положительный идентификатор бронирования\n    guest_name='  Anna  ',  # передаём имя с пробелами по краям для автоматической очистки\n    nights=5,  # передаём количество ночей в допустимом диапазоне\n    plan='Trial_B'  # передаём допустимое значение плана с точным регистром\n)  # завершаем создание примера\n\nprint(booking)  # выводим созданный объект для демонстрации результата\n\ntry:  # проверяем, что неизвестное поле действительно запрещено\n    BookingInput(  # пытаемся создать модель с лишним полем\n        booking_id=1,  # передаём положительный идентификатор бронирования\n        guest_name='Anna',  # передаём корректное имя\n        nights=3,  # передаём корректное количество ночей\n        plan='Beta_1',  # передаём допустимое значение плана\n        unknown_field='x'  # передаём неизвестное поле, которое должно быть запрещено\n    )  # завершаем попытку создания модели\nexcept ValidationError as error:  # перехватываем ожидаемую ошибку валидации\n    print(error)  # выводим сообщение ValidationError о лишнем поле\n```"


@pytest.mark.parametrize("call", ["ValidationError", "pydantic.ValidationError"])
@pytest.mark.parametrize("text", [
    "Pydantic v2 model: unknown field must raise ValidationError.",
    "Pydantic модель: неизвестное поле должно вызвать ValidationError.",
    "Pydantic validation raises pydantic.ValidationError for unknown fields.",
])
def test_framework_error_behavior_is_not_a_constructor(call, text):
    signatures, calls, literals = ground_profile_requirements(
        shape="class", task_text=text, signatures=["def method(self):"],
        calls=["Field", call, "ConfigDict", "ValueError", "CustomError"],
        literals=["0", "2", "1", "30", "'Trial_B'", "'Beta_1'"],
    )
    assert signatures == ["def method(self):"]
    assert calls == ["Field", "ConfigDict", "ValueError", "CustomError"]
    assert literals == ["0", "2", "1", "30", "'Trial_B'", "'Beta_1'"]


@pytest.mark.parametrize("shape,text", [
    ("class", "Model: unknown field must raise ValidationError."),
    ("pytest", "Pydantic: unknown field must raise ValidationError."),
    ("function", "Pydantic: unknown field must raise ValidationError."),
    ("class", "Pydantic model: mention ValidationError."),
    ("class", "Pydantic модель: импортировать ValidationError."),
    ("class", "Pydantic: unknown field must raise ValidationError. Use ValidationError(...)."),
    ("class", "Pydantic: unknown field must raise ValidationError. Use pydantic.ValidationError (...)."),
    ("class", "Pydantic: неизвестное поле должно вызвать ValidationError. Создать ValidationError()."),
    ("class", "Pydantic: unknown field must raise ValueError; import ValidationError."),
    ("class", "Pydantic: unknown field must raise other.ValidationError."),
    ("class", "Pydantic: unknown field must raise pd.ValidationError."),
    ("class", "Pydantic model: valid input must not raise ValidationError."),
    ("class", "Pydantic model: valid input should never raise pydantic.ValidationError."),
    ("class", "Pydantic модель: корректное поле не должно вызвать ValidationError."),
    ("class", "Pydantic модель: корректное поле не вызывает pydantic.ValidationError."),
    ("class", "Pydantic модель: корректная модель не должна вызывать ValidationError."),
])
@pytest.mark.parametrize("call", ["ValidationError", "pydantic.ValidationError"])
def test_non_framework_roles_and_explicit_constructors_stay_required(shape, text, call):
    assert ground_profile_requirements(
        shape=shape, task_text=text, signatures=[], calls=["Field", call], literals=["2"],
    ) == ([], ["Field", call], ["2"])


def test_other_qualified_names_and_aliases_stay_required():
    assert ground_profile_requirements(
        shape="class", task_text="Pydantic: unknown field must raise ValidationError.",
        signatures=[], calls=["other.ValidationError", "pd.ValidationError", "ValidationErrorFactory"],
        literals=[],
    )[1] == ["other.ValidationError", "pd.ValidationError", "ValidationErrorFactory"]


@pytest.mark.parametrize("constructor", [
    "pydantic .ValidationError (...)",
    "pydantic. ValidationError (...)",
    "pydantic . ValidationError (...)",
])
@pytest.mark.parametrize("call", ["ValidationError", "pydantic.ValidationError"])
def test_spaced_qualified_constructor_stays_required(constructor, call):
    assert ground_profile_requirements(
        shape="class",
        task_text=f"Pydantic: unknown field must raise ValidationError. Construct {constructor}.",
        signatures=[], calls=["Field", call], literals=["2"],
    ) == ([], ["Field", call], ["2"])


async def test_exact_qualified_provider_replay_needs_observation_and_answer_only():
    replies = iter([SAVED_OBSERVATION, SAVED_ANSWER])
    phases = []

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        try:
            return next(replies)
        except StopIteration:
            pytest.fail(f"Unexpected additional provider phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="test/no-network",
        max_tokens=2000, reasoning=None, now_ms=1000, complete=complete,
    )
    expected = PRESENTED_COMMENT_LAYOUT["pydantic_exception"]
    assert result.answer == expected
    assert_presented_code_equivalent(SAVED_ANSWER, expected, result.answer)
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_python_calls == ("Field",)
    assert state.requirements.required_literals == ("0", "2", "1", "30", "Trial_B", "Beta_1")
    payload = json.loads(SAVED_OBSERVATION)
    assert list(state.requirements.public_contract) == payload["public_contract"]
    assert list(state.requirements.constraints) == payload["constraints"]
    assert [source.text for source in state.frames[-1].sources] == [
        source["text"] for source in payload["sources"]
    ]
