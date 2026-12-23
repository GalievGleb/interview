from __future__ import annotations

import json

import pytest
from test_python_executable_expressions import REVIEW_EXECUTION_CASES

from app.services.live_code_contract import has_complete_code_block, requires_code_delivery
from app.services.python_screen_profiles import ground_profile_requirements
from app.services.screen_answer_validator import (
    ScreenAnswerIssueCode,
    ScreenAnswerValidationInput,
    StableCoverageRequirement,
    validate_screen_answer,
)
from app.services.screen_task_pipeline import ScreenTaskPipelineError, run_screen_task_pipeline
from app.services.screen_task_state import deserialize_screen_task_state

CLASS_CODE = """from pydantic import BaseModel, Field

class User(BaseModel):
    name: str = Field(min_length=2)
    age: int = Field(ge=18, le=120)
"""
PYTEST_CODE = """import pytest
from calculator import add

@pytest.mark.parametrize("left,right,expected", [(2, 3, 5), (-2, 2, 0)])
def test_add(left, right, expected):
    assert add(left, right) == expected
"""


def _answer(code: str) -> str:
    return f"Проверим заданные ограничения.\n\n```python\n{code.rstrip()}\n```"


@pytest.mark.parametrize("source,want", REVIEW_EXECUTION_CASES)
def test_review_round1_expression_semantics_reach_class_admission(source, want):
    validation = validate_screen_answer(ScreenAnswerValidationInput(
        answer=_answer(source), python_shape="class",
    ))
    assert ("python_duplicate_keyword_argument" in validation.issue_codes) is want
    assert validation.valid is (not want)



@pytest.mark.parametrize("body", [
    "for item in [CALL]:\n    pass",
    "with manager() as bucket[CALL]:\n    pass",
    "[CALL for item in [1]]",
    "def example(value=CALL):\n    pass",
    "class Example:\n    value = CALL",
])
def test_class_admission_rejects_executable_collisions_and_accepts_disjoint_keywords(body):
    prefix = "from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n"
    for call, want in [("Model(x=1, **{'x': 2})", False), ("Model(x=1, **{'y': 2})", True)]:
        validation = validate_screen_answer(ScreenAnswerValidationInput(
            answer=_answer(prefix + body.replace("CALL", call)), python_shape="class",
        ))
        assert validation.valid is want
        assert ("python_duplicate_keyword_argument" in validation.issue_codes) is (not want)


@pytest.mark.parametrize(
    "question",
    [
        "Напиши тесты на pytest для функции add(a, b).",
        "Напиши Pydantic-модель User.",
        "Write pytest tests for add(a, b).",
        "Implement a Pydantic model User.",
    ],
)
def test_explicit_test_and_model_requests_require_code_delivery(question: str) -> None:
    assert requires_code_delivery(question)


def test_pytest_theory_does_not_require_code_delivery() -> None:
    assert not requires_code_delivery("Что такое pytest и для чего нужны fixtures?")


@pytest.mark.parametrize(
    ("shape", "code", "call", "literal", "signature"),
    [
        ("class", CLASS_CODE, "Field", "120", None),
        ("pytest", PYTEST_CODE, "add", "5", "def test_add(left, right, expected):"),
    ],
)
def test_static_profiles_accept_imports_fields_and_parametrized_tests(
    shape,
    code,
    call,
    literal,
    signature,
) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape=shape,
            visible_public_signature=signature,
            visible_literals=(literal,),
            stable_requirements=(
                StableCoverageRequirement(
                    stable_id="contract",
                    python_calls=(call,),
                    literals=(literal,),
                    function_signatures=(signature,) if signature else (),
                ),
            ),
        )
    )
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("contract",)


@pytest.mark.parametrize(
    ("shape", "code", "expected"),
    [
        ("class", "value = 1", ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED),
        ("class", "class User(:", ScreenAnswerIssueCode.PYTHON_SYNTAX_INVALID),
        ("pytest", "def helper():\n    assert True", ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED),
        ("pytest", "def test_empty():\n    pass", ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED),
        ("pytest", "def test_empty():\n    ...", ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED),
        (
            "pytest",
            'def test_empty():\n    "assert add(2, 3) == 5"',
            ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED,
        ),
        ("pytest", "def test_bad(:\n    assert True", ScreenAnswerIssueCode.PYTHON_SYNTAX_INVALID),
    ],
)
def test_static_profiles_reject_missing_empty_and_malformed_targets(shape, code, expected) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape=shape,
        )
    )
    assert not result.valid
    assert expected in result.issue_codes


@pytest.mark.parametrize("shape", ["class", "pytest"])
@pytest.mark.parametrize(
    "operation",
    [
        'eval("1")',
        'exec("pass")',
        'open("file.txt", "w")',
        'import subprocess\nsubprocess.run(["echo", "hello"])',
        'from os import system as run\nrun("echo hello")',
        'from pathlib import Path\nPath("file.txt").write_text("hello")',
        'danger = eval\ndanger("1")',
    ],
)
def test_static_profiles_reject_dynamic_filesystem_and_process_operations(shape, operation) -> None:
    target = CLASS_CODE if shape == "class" else PYTEST_CODE
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"{target}\n{operation}"),
            python_shape=shape,
        )
    )
    assert not result.valid
    assert ScreenAnswerIssueCode.PYTHON_FORBIDDEN_OPERATION in result.issue_codes


@pytest.mark.parametrize("shape", ["class", "pytest"])
@pytest.mark.parametrize(
    "fake",
    [
        '# required_call("needle")\n# def required(value):',
        '"""required_call("needle")\ndef required(value):"""',
        "claim = 'required_call(\"needle\"); def required(value):'",
    ],
)
def test_static_profiles_require_ast_calls_literals_and_signatures(shape, fake) -> None:
    target = CLASS_CODE if shape == "class" else PYTEST_CODE
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"{fake}\n{target}"),
            python_shape=shape,
            visible_public_signature="def required(value):",
            visible_literals=("needle",),
            stable_requirements=(
                StableCoverageRequirement(
                    stable_id="explicit",
                    python_calls=("required_call",),
                    literals=("needle",),
                    function_signatures=("def required(value):",),
                ),
            ),
        )
    )
    assert result.missing_stable_ids == ("explicit",)
    assert ScreenAnswerIssueCode.PUBLIC_SIGNATURE_MISSING in result.issue_codes
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in result.issue_codes


@pytest.mark.parametrize("shape", ["class", "pytest"])
def test_static_profiles_fail_closed_for_sql_requirements(shape) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(CLASS_CODE if shape == "class" else PYTEST_CODE),
            python_shape=shape,
            required_sql_bound_ids=("user_id",),
        )
    )
    assert not result.valid
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in result.issue_codes


def test_pytest_profile_accepts_fixtures_multiple_tests_and_test_class_methods() -> None:
    code = """import pytest
from calculator import add

@pytest.fixture
def values():
    return 2, 3

class TestCalculator:
    def test_add(self, values):
        assert add(*values) == 5

def test_zero():
    assert add(0, 0) == 0
"""
    assert validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="pytest",
        )
    ).valid


def test_class_profile_accepts_pydantic_validation_decorator_and_method_signature() -> None:
    code = """from pydantic import BaseModel, field_validator

class User(BaseModel):
    name: str

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        return value.strip()
"""
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_public_signature="def validate_name(cls, value: str) -> str:",
            stable_requirements=(
                StableCoverageRequirement(
                    stable_id="validation",
                    python_calls=("field_validator", "value.strip"),
                    literals=("name",),
                ),
            ),
        )
    )
    assert result.valid, result.issue_codes


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        (PYTEST_CODE.replace("add(left, right)", "sum((left, right))"), "call"),
        (PYTEST_CODE.replace("(2, 3, 5)", "(2, 3, 6)"), "literal"),
        (PYTEST_CODE.replace("left, right, expected):", "left, right, expected=0):"), "signature"),
    ],
)
def test_pytest_profile_rejects_each_missing_explicit_requirement(code, expected) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="pytest",
            stable_requirements=(
                StableCoverageRequirement(stable_id="call", python_calls=("add",)),
                StableCoverageRequirement(stable_id="literal", literals=("5",)),
                StableCoverageRequirement(
                    stable_id="signature",
                    function_signatures=("def test_add(left, right, expected):",),
                ),
            ),
        )
    )
    assert result.missing_stable_ids == (expected,)


def test_profile_literals_do_not_count_nested_docstrings() -> None:
    code = '''class User:
    """needle"""
    def validate(self):
        """needle"""
        return True
'''
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_literals=("needle",),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in result.issue_codes


def test_pytest_rejects_empty_test_among_other_nonempty_tests() -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(PYTEST_CODE + "\ndef test_empty():\n    pass"),
            python_shape="pytest",
        )
    )
    assert ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED in result.issue_codes


@pytest.mark.parametrize(
    "requirements",
    [
        {"required_sql_identifiers": ("users",)},
        {"required_sql_clauses": ("select",)},
        {"expected_sql_statement_kind": "select"},
        {
            "stable_requirements": (
                StableCoverageRequirement(stable_id="sql", sql_clauses=("select",)),
            )
        },
    ],
)
def test_profile_sql_contracts_are_explicitly_unsupported(requirements) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(CLASS_CODE),
            python_shape="class",
            **requirements,
        )
    )
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in result.issue_codes


def test_profile_sql_execute_is_explicitly_unsupported() -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(CLASS_CODE + '\nconn.execute("SELECT 1")'),
            python_shape="class",
        )
    )
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in result.issue_codes


def test_profile_keeps_signed_numeric_literals_exact() -> None:
    code = "class User:\n    lower_bound = -2"
    accepted = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_literals=("-2",),
        )
    )
    assert accepted.valid, accepted.issue_codes
    rejected = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_literals=("2",),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in rejected.issue_codes


@pytest.mark.parametrize(
    "operation",
    [
        'import os\nos.listdir(".")',
        'from shutil import copy as duplicate\nduplicate("a", "b")',
        "from tempfile import TemporaryDirectory\nTemporaryDirectory()",
    ],
)
def test_profile_rejects_additional_obvious_filesystem_operations(operation) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(CLASS_CODE + "\n" + operation),
            python_shape="class",
        )
    )
    assert ScreenAnswerIssueCode.PYTHON_FORBIDDEN_OPERATION in result.issue_codes


def test_profile_allows_ordinary_string_and_collection_operations() -> None:
    code = """class User:
    def normalize(self, value, record):
        return value.replace(" ", ""), record.copy()
"""
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
        )
    )
    assert result.valid, result.issue_codes


def _observation(shape: str) -> str:
    return json.dumps(
        {
            "task_kind": "code",
            "response_kind": "code_solution",
            "correction_mode": "accumulate",
            "objective": "Написать модель User" if shape == "class" else "Написать тесты add",
            "public_contract": [],
            "constraints": [],
            "allow_join": False,
            "allow_cte": False,
            "allow_json": False,
            "allow_helper": False,
            "required_python_signatures": []
            if shape == "class"
            else ["def test_add(left, right, expected):"],
            "required_python_calls": ["Field"] if shape == "class" else ["add"],
            "required_sql_identifiers": [],
            "required_sql_clauses": [],
            "required_sql_bound_ids": [],
            "required_literals": ["120"] if shape == "class" else ["5"],
            "code_language": "python",
            "python_shape": shape,
            "expected_sql_statement_kind": None,
            "requested_item_count": None,
            "requested_item_count_explicit": False,
            "checklist_new_only": False,
            "checklist_scope": None,
            "visible_text": "Модель User, age le=120"
            if shape == "class"
            else "Тест add(2, 3) == 5",
            "findings": [
                {
                    "claim": "Нужно написать код",
                    "evidence": "Видимое задание",
                    "kind": "requirement",
                    "supersedes": None,
                }
            ],
            "sources": [{"text": "Видимое задание", "kind": "task_text", "supersedes": None}],
        },
        ensure_ascii=False,
    )


@pytest.mark.parametrize("shape", ["class", "pytest"])
@pytest.mark.parametrize(
    "bad_draft", [None, "Расскажу о решении без кода.", "```python\nclass Invalid(:\n```"]
)
async def test_pipeline_delivers_profiles_preserves_state_and_repairs_once(
    shape, bad_draft
) -> None:
    final = _answer(CLASS_CODE if shape == "class" else PYTEST_CODE)
    replies = iter([_observation(shape), *([bad_draft] if bad_draft else []), final])
    phases = []
    prompts = []

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        if kwargs["screen_workload_phase"] != "observation":
            prompts.append(messages[1]["content"])
        return next(replies)

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider="openai",
        model="test/no-network",
        max_tokens=1200,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    assert result.answer == final
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.python_shape.value == shape
    assert state.requirements.required_python_calls == (
        ("Field",) if shape == "class" else ("add",)
    )
    assert phases == (
        ["observation", "answer", "repair"] if bad_draft else ["observation", "answer"]
    )
    assert all("one straight-line target" not in prompt for prompt in prompts)
    assert all("exactly one target function" not in prompt for prompt in prompts)
    assert all("imports" in prompt and shape in prompt for prompt in prompts)


@pytest.mark.parametrize("shape", ["class", "pytest"])
async def test_profile_pipeline_stops_after_three_invalid_generation_calls(shape) -> None:
    phases = []

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return _observation(shape) if phases[-1] == "observation" else "Нет кода."

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await run_screen_task_pipeline(
            previous_images=(),
            current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
            latest_correction="Реши задачу.",
            context="",
            prior_solution_summary=None,
            task_action="new",
            task_state=None,
            provider="openai",
            model="test/no-network",
            max_tokens=1200,
            reasoning=None,
            now_ms=1000,
            complete=complete,
        )
    assert caught.value.code == "invalid_screen_answer"
    assert phases == ["observation", "answer", "repair", "repair"]


def _provider_bad_observation(shape: str) -> str:
    # Closed transcriptions of real synthetic provider observations from
    # output/verification/alpha-python-long-task/provider-python.log.
    payload = json.loads(_observation(shape))
    if shape == "pytest":
        task = (
            "Python task #1 Напиши тесты на pytest для функции add(a, b). "
            "Импортировать add из модуля calculator; функция возвращает a + b. "
            "Использовать pytest.mark.parametrize. Проверить положительные, "
            "отрицательные числа и ноль. Добавить понятные русские комментарии к коду."
        )
        payload.update(
            objective=task,
            visible_text=task,
            public_contract=[
                "Функция add(a, b) возвращает a + b.",
                "Импорт: from calculator import add",
                "Использовать pytest.mark.parametrize",
            ],
            constraints=[
                "Импортировать add из модуля calculator",
                "Использовать pytest.mark.parametrize",
            ],
            required_python_signatures=["def add(a, b):"],
            required_python_calls=["pytest.mark.parametrize"],
            required_literals=["calculator", "add", "pytest.mark.parametrize"],
            sources=[{"text": task, "kind": "task_text", "supersedes": None}],
        )
    else:
        task = (
            "Write a Pydantic 2 model User using BaseModel and Field from pydantic, "
            "with name: str minimum 2 characters, age: int from 18 to 120 inclusive, "
            "and clear Russian comments."
        )
        payload.update(
            objective=task,
            visible_text="Python task #2",
            public_contract=[
                "Pydantic 2 model named User",
                "Use BaseModel and Field from pydantic",
                "name: str with minimum 2 characters",
                "age: int from 18 to 120 inclusive",
            ],
            constraints=[
                "Pydantic 2",
                "Use BaseModel and Field from pydantic",
                "name: str minimum 2 characters",
                "age: int from 18 to 120 inclusive",
            ],
            required_python_signatures=["def __init__(self, name: str, age: int) -> None:"],
            required_python_calls=["BaseModel", "Field"],
            required_literals=[
                "User",
                "BaseModel",
                "Field",
                "name",
                "str",
                "age",
                "int",
                "18",
                "120",
            ],
            sources=[{"text": "Python task #2", "kind": "task_text", "supersedes": None}],
        )
    return json.dumps(payload, ensure_ascii=False)


@pytest.mark.parametrize("shape", ["class", "pytest"])
async def test_real_provider_observation_does_not_invent_definitions_or_string_literals(
    shape,
) -> None:
    phases = []
    final = _answer(CLASS_CODE if shape == "class" else PYTEST_CODE)

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return _provider_bad_observation(shape) if phases[-1] == "observation" else final

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider="openai",
        model="test/no-network",
        max_tokens=1200,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    assert result.answer == final
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_python_signatures == ()
    assert state.requirements.required_literals == (("18", "120") if shape == "class" else ())
    assert state.requirements.required_python_calls == (
        ("Field",) if shape == "class" else ("pytest.mark.parametrize",)
    )
    assert (
        "BaseModel" in state.requirements.objective
        if shape == "class"
        else "calculator" in state.requirements.objective
    )
    assert phases == ["observation", "answer"]


@pytest.mark.parametrize(
    ("shape", "contract", "code", "expected"),
    [
        ("pytest", 'Use literal "needle" in test data.', PYTEST_CODE, "visible_literal_missing"),
        (
            "class",
            "Explicit method signature: def __init__(self, name: str, age: int) -> None:",
            CLASS_CODE,
            "public_signature_missing",
        ),
        (
            "class",
            "age: int from 18 to 120 inclusive",
            CLASS_CODE.replace("le=120", "le=121"),
            "visible_literal_missing",
        ),
        (
            "pytest",
            "Использовать pytest.mark.parametrize",
            PYTEST_CODE.replace("pytest.mark.parametrize", "pytest.fixture"),
            "required_coverage_missing",
        ),
    ],
)
async def test_observation_grounding_keeps_true_signatures_calls_and_literal_constraints(
    shape, contract, code, expected
) -> None:
    payload = json.loads(_provider_bad_observation(shape))
    payload["public_contract"].append(contract)
    payload["sources"].append({"text": contract, "kind": "task_text", "supersedes": None})
    if "needle" in contract:
        payload["required_literals"].append("needle")

    async def complete(messages, provider, model, **kwargs):
        return (
            json.dumps(payload)
            if kwargs["screen_workload_phase"] == "observation"
            else _answer(code)
        )

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await run_screen_task_pipeline(
            previous_images=(),
            current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
            latest_correction="Реши задачу.",
            context="",
            prior_solution_summary=None,
            task_action="new",
            task_state=None,
            provider="openai",
            model="test/no-network",
            max_tokens=1200,
            reasoning=None,
            now_ms=1000,
            complete=complete,
        )
    assert caught.value.code == "invalid_screen_answer"
    assert expected in caught.value.issue_codes


@pytest.mark.parametrize(
    "code",
    [
        """class User:
    def rename(self, value):
        return value

def test_rename():
    assert User().rename("new") == "new"
""",
        """from unittest.mock import Mock

def test_reader():
    reader = Mock()
    reader.read_text.return_value = "hello"
    assert reader.read_text() == "hello"
""",
        """class User:
    def system(self):
        return "ready"

def test_system():
    assert User().system() == "ready"
""",
    ],
)
def test_review_round1_allows_ordinary_methods_and_mock_operations(code) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="pytest",
        )
    )
    assert result.valid, result.issue_codes


@pytest.mark.parametrize(
    "operation",
    [
        'import builtins as b\nb.open("file.txt")',
        'from os import rename as change\nchange("a", "b")',
        'from pathlib import Path as P\np = P("file.txt")\np.read_text()',
        'from pathlib import Path as P\nP("file.txt").rename("new")',
        'from subprocess import run as execute\nexecute(["echo", "hello"])',
        'import importlib as loader\nloader.import_module("os")',
        'from builtins import eval as evaluate\nevaluate("1")',
        'import builtins\ngetattr(builtins, "exec")("pass")',
    ],
)
def test_review_round1_still_rejects_resolved_dangerous_operations(operation) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(CLASS_CODE + "\n" + operation),
            python_shape="class",
        )
    )
    assert ScreenAnswerIssueCode.PYTHON_FORBIDDEN_OPERATION in result.issue_codes


@pytest.mark.parametrize(
    ("task", "literals", "expected"),
    [
        (
            'Create a Pydantic model named "User" with fields "name" and "age"; age from 18 to 120.',
            ["User", "name", "age", "18", "120"],
            ["18", "120"],
        ),
        (
            "Создай класс «User» с полями «name» и «age», age от 18 до 120.",
            ["User", "name", "age", "18", "120"],
            ["18", "120"],
        ),
        (
            "Use literal «active» and default None; age from 18 to 120.",
            ["active", "None", "18", "120"],
            ["active", "None", "18", "120"],
        ),
        (
            "Use string value “active” and literal ‘ready’.",
            ["active", "ready"],
            ["active", "ready"],
        ),
        ('Create model named "User"; set name default to "User".', ["User"], ["User"]),
        ("Use literal active.", ["active"], ["active"]),
    ],
)
def test_review_round1_grounding_distinguishes_quoted_identifiers_and_literal_values(
    task, literals, expected
) -> None:
    _, _, values = ground_profile_requirements(
        shape="class",
        task_text=task,
        signatures=[],
        calls=[],
        literals=literals,
    )
    assert values == expected


def test_review_round1_preserves_real_none_default_literal() -> None:
    code = "class User:\n    name: str | None = None"
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_literals=("None",),
            stable_requirements=(
                StableCoverageRequirement(stable_id="default", literals=("None",)),
            ),
        )
    )
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("default",)


@pytest.mark.parametrize(
    "code",
    [
        'class User:\n    name = "None"',
        "class User:\n    name = 0",
        'class User:\n    """None"""\n    pass',
    ],
)
def test_review_round1_none_default_is_not_a_string_number_or_docstring(code) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            visible_literals=("None",),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in result.issue_codes


@pytest.mark.parametrize(
    ("shape", "code", "required_calls"),
    [
        (
            "class",
            CLASS_CODE.replace("BaseModel, Field", "BaseModel, Field as F").replace("Field(", "F("),
            ("Field",),
        ),
        (
            "class",
            CLASS_CODE.replace("from pydantic import BaseModel, Field", "import pydantic as p")
            .replace("User(BaseModel)", "User(p.BaseModel)")
            .replace("Field(", "p.Field("),
            ("Field", "pydantic.Field"),
        ),
        (
            "pytest",
            PYTEST_CODE.replace("import pytest", "from pytest import mark").replace(
                "pytest.mark.parametrize", "mark.parametrize"
            ),
            ("pytest.mark.parametrize", "add"),
        ),
        (
            "pytest",
            PYTEST_CODE.replace("import pytest", "import pytest as pt")
            .replace("pytest.mark.parametrize", "pt.mark.parametrize")
            .replace("import add", "import add as sum_values")
            .replace("assert add(", "assert sum_values("),
            ("pytest.mark.parametrize", "add"),
        ),
    ],
)
def test_review_round1_import_aliases_cover_the_actual_required_calls(
    shape, code, required_calls
) -> None:
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape=shape,
            stable_requirements=(
                StableCoverageRequirement(stable_id="calls", python_calls=required_calls),
            ),
        )
    )
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("calls",)


@pytest.mark.parametrize(
    "fake",
    [
        "# F(min_length=2)",
        "'F(min_length=2)'",
        'claimed = "F(min_length=2)"',
    ],
)
def test_review_round1_import_alias_without_real_call_cannot_cover_requirements(fake) -> None:
    code = f"from pydantic import Field as F\nclass User:\n    age: int = 18\n{fake}"
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(code),
            python_shape="class",
            stable_requirements=(
                StableCoverageRequirement(stable_id="field", python_calls=("Field",)),
            ),
        )
    )
    assert result.missing_stable_ids == ("field",)


@pytest.mark.parametrize("value", ["None", "True", "False"])
def test_review_round1_quoted_reserved_values_remain_strings(value) -> None:
    _, _, literals = ground_profile_requirements(
        shape="class",
        task_text=f'Use literal "{value}" as the default value.',
        signatures=[],
        calls=[],
        literals=[value],
    )
    assert literals == [repr(value)]
    valid = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"class User:\n    status = {value!r}"),
            python_shape="class",
            visible_literals=tuple(literals),
        )
    )
    assert valid.valid, valid.issue_codes
    invalid = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"class User:\n    status = {value}"),
            python_shape="class",
            visible_literals=tuple(literals),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in invalid.issue_codes


@pytest.mark.parametrize(
    ("shape", "task", "literals", "expected"),
    [
        (
            "class",
            'Import "BaseModel" and "Field" from "pydantic". Create model "User".',
            ["BaseModel", "Field", "pydantic", "User"],
            [],
        ),
        (
            "class",
            "Импортируй «BaseModel» и «Field» из «pydantic». Создай модель «User».",
            ["BaseModel", "Field", "pydantic", "User"],
            [],
        ),
        (
            "pytest",
            'Write pytest tests using decorator "pytest.mark.parametrize".',
            ["pytest.mark.parametrize"],
            [],
        ),
        (
            "pytest",
            "Напиши pytest-тесты с декоратором «pytest.mark.parametrize».",
            ["pytest.mark.parametrize"],
            [],
        ),
        (
            "class",
            'Import "BaseModel" and "Field" from "pydantic"; set status default to "Field" and use literal «active».',
            ["BaseModel", "Field", "pydantic", "active"],
            ["Field", "active"],
        ),
        (
            "pytest",
            'Use decorator "pytest.mark.parametrize" and assert the string value "pytest.mark.parametrize".',
            ["pytest.mark.parametrize"],
            ["pytest.mark.parametrize"],
        ),
        ("pytest", 'Test the string value returned from "active" input.', ["active"], ["active"]),
    ],
)
def test_review_round2_quote_contexts_separate_imports_decorators_and_values(
    shape, task, literals, expected
) -> None:
    _, _, values = ground_profile_requirements(
        shape=shape,
        task_text=task,
        signatures=[],
        calls=[],
        literals=literals,
    )
    assert values == expected


@pytest.mark.parametrize("value", ["None", "True", "False"])
@pytest.mark.parametrize("observed_both", [True, False])
def test_review_round2_mixed_keyword_and_string_requirements_remain_distinct(
    value, observed_both
) -> None:
    _, _, values = ground_profile_requirements(
        shape="class",
        task_text=f'Set optional_name default to {value} and status default to the string "{value}".',
        signatures=[],
        calls=[],
        literals=[value, repr(value)] if observed_both else [value],
    )
    assert values == [value, repr(value)]
    valid = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"class User:\n    optional_name = {value}\n    status = {value!r}"),
            python_shape="class",
            visible_literals=tuple(values),
        )
    )
    assert valid.valid, valid.issue_codes
    missing_keyword = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"class User:\n    optional_name = 0\n    status = {value!r}"),
            python_shape="class",
            visible_literals=tuple(values),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in missing_keyword.issue_codes

    missing_string = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(f"class User:\n    optional_name = {value}\n    status = {value}"),
            python_shape="class",
            visible_literals=tuple(values),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in missing_string.issue_codes


@pytest.mark.parametrize("value", ["None", "True", "False"])
@pytest.mark.parametrize(
    "task",
    [
        'Write pytest tests asserting the parser returns {value} for one input and the string "{value}" for another.',
        'Write tests: the iterator yields {value} first and the string "{value}" next.',
        'Assert the result is {value} for one input and the string "{value}" for another.',
        'Assert result == {value}, then compare another result to the string "{value}".',
        "Проверь, что parser возвращает {value} для одного входа и строку «{value}» для другого.",
        "Ожидай результат {value} в первом случае и строку «{value}» во втором.",
    ],
)
def test_review_round3_return_assert_and_russian_keyword_contracts_remain_distinct(
    value, task
) -> None:
    _, _, literals = ground_profile_requirements(
        shape="pytest",
        task_text=task.format(value=value),
        signatures=[],
        calls=[],
        literals=[value],
    )
    assert literals == [value, repr(value)]
    for code in (
        f"def test_parser():\n    assert parser(1) == {value}\n    assert parser(2) == {value!r}",
    ):
        assert validate_screen_answer(
            ScreenAnswerValidationInput(
                answer=_answer(code),
                python_shape="pytest",
                visible_literals=tuple(literals),
            )
        ).valid
    missing_keyword = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(
                f"def test_parser():\n    assert parser(1) == 0\n    assert parser(2) == {value!r}"
            ),
            python_shape="pytest",
            visible_literals=tuple(literals),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in missing_keyword.issue_codes
    missing_string = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(
                f"def test_parser():\n    assert parser(1) == {value}\n    assert parser(2) == 0"
            ),
            python_shape="pytest",
            visible_literals=tuple(literals),
        )
    )
    assert ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING in missing_string.issue_codes


@pytest.mark.parametrize(
    "code",
    [
        PYTEST_CODE.replace("import pytest\n", ""),
        CLASS_CODE.replace("BaseModel, Field", "Field"),
        CLASS_CODE.replace("BaseModel, Field", "BaseModel"),
        "class User(:\n    pass",
        "def test_broken(:\n    assert True",
        'def test_local_import_cannot_bind_decorator():\n    import pytest\n\n@pytest.mark.parametrize("value", [1])\ndef test_value(value):\n    assert value == 1',
    ],
)
def test_review_round3_delivery_rejects_missing_framework_bindings_and_malformed_python(
    code,
) -> None:
    assert not has_complete_code_block(_answer(code))


@pytest.mark.parametrize(
    "code",
    [
        PYTEST_CODE,
        CLASS_CODE,
        PYTEST_CODE.replace("import pytest", "import pytest as pt").replace(
            "pytest.mark.parametrize", "pt.mark.parametrize"
        ),
        CLASS_CODE.replace("BaseModel, Field", "BaseModel as B, Field as F")
        .replace("User(BaseModel)", "User(B)")
        .replace("Field(", "F("),
        'def test_local():\n    import pytest\n    with pytest.raises(ValueError):\n        raise ValueError("bad")',
        "def test_model():\n    from pydantic import BaseModel, Field\n    class User(BaseModel):\n        age: int = Field(ge=18)\n    assert User(age=18).age == 18",
        "import pytest\n\n@pytest.fixture\ndef Field():\n    return lambda value: value\n\ndef test_field(Field):\n    assert Field(1) == 1",
        "def test_framework_fixture(pytest, BaseModel, Field):\n    assert pytest and BaseModel and Field",
    ],
)
def test_review_round3_delivery_keeps_valid_aliases_local_imports_and_fixture_bindings(
    code,
) -> None:
    assert has_complete_code_block(_answer(code))


@pytest.mark.parametrize(
    "answer",
    [
        "```sql\nSELECT COUNT(*) FROM orders;\n```",
        "```javascript\nconst pytest = undefined;\nconsole.log(pytest);\n```",
    ],
)
def test_review_round3_delivery_preserves_other_language_fences(answer) -> None:
    assert has_complete_code_block(answer)


@pytest.mark.parametrize(
    ("shape", "bad_code", "valid_code"),
    [
        ("pytest", PYTEST_CODE.replace("import pytest\n", ""), PYTEST_CODE),
        ("class", CLASS_CODE.replace("BaseModel, Field", "Field"), CLASS_CODE),
        ("class", CLASS_CODE.replace("BaseModel, Field", "BaseModel"), CLASS_CODE),
    ],
)
async def test_review_round3_screen_profiles_reject_missing_bindings_and_use_existing_repair(
    shape, bad_code, valid_code
) -> None:
    invalid = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=_answer(bad_code),
            python_shape=shape,
        )
    )
    assert not invalid.valid
    assert "python_binding_missing" in [code.value for code in invalid.issue_codes]
    phases = []
    replies = iter([_observation(shape), _answer(bad_code), _answer(valid_code)])

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return next(replies)

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider="openai",
        model="test/no-network",
        max_tokens=1200,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    assert result.answer == _answer(valid_code)
    assert phases == ["observation", "answer", "repair"]


@pytest.mark.parametrize(
    "code",
    [
        "class TestParser:\n    import pytest\n    def test_value(self):\n        assert pytest",
        "class TestParser:\n    Field = lambda value: value\n    def test_value(self):\n        assert Field(1) == 1",
        "def test_comp():\n    assert [Field for Field in [1]] == [1]\n    assert Field",
        "class TestParser:\n    import pytest\n    values = [pytest for item in [1]]\n    def test_value(self):\n        assert self.values",
    ],
)
def test_review_round3_binding_scopes_reject_class_and_comprehension_leaks(code) -> None:
    assert not has_complete_code_block(_answer(code))


@pytest.mark.parametrize(
    "code",
    [
        "class TestParser:\n    import pytest\n    def test_value(self):\n        assert self.pytest",
        "import pytest\nclass TestParser:\n    def test_value(self):\n        assert pytest",
        "def test_comp():\n    assert [Field for Field in [1]] == [1]",
        "class TestParser:\n    Field = [1]\n    checked = [value for value in Field]\n    def test_value(self):\n        assert self.checked",
        "def test_factory():\n    import pytest\n    class Parser:\n        def value(self):\n            return pytest\n    assert Parser().value()",
    ],
)
def test_review_round3_binding_scopes_allow_actual_lexical_bindings(code) -> None:
    assert has_complete_code_block(_answer(code))


def test_review_round3_delivery_preserves_indentation_for_syntax_validation() -> None:
    assert not has_complete_code_block(_answer("    class User:\n        pass"))


_EXISTING_SUT_QUESTION = (
    "Напиши тесты на pytest для функции add(a, b) из модуля calculator. "
    "Функция возвращает сумму двух чисел. Используй parametrize и проверь "
    "положительные, отрицательные числа и ноль. Код с русскими комментариями."
)


@pytest.mark.parametrize(
    "code",
    [
        "def add(a, b):\n    return a + b\ndef test_add():\n    assert add(1, 2) == 3",
        "# from calculator import add\ndef test_add():\n    assert True",
        "from calculator import add\ndef test_add():\n    assert 'add(1, 2)'",
        "from calculator import add\ndef add(a, b):\n    return a + b\ndef test_add():\n    assert add(1, 2) == 3",
        "from calculator import add as plus\nplus = lambda a, b: a + b\ndef test_add():\n    assert plus(1, 2) == 3",
        "from calculator import add\ndef test_add():\n    add = lambda a, b: a + b\n    assert add(1, 2) == 3",
        "from calculator import add\ndef test_add(add):\n    assert add(1, 2) == 3",
        "import calculator as calc\ncalc.add = lambda a, b: a + b\ndef test_add():\n    assert calc.add(1, 2) == 3",
        "def helper():\n    from calculator import add\ndef test_add():\n    assert add(1, 2) == 3",
        "class TestAdd:\n    from calculator import add\n    def test_add(self):\n        assert add(1, 2) == 3",
        "from calculator import add\ndef test_add():\n    assert all(add(1, 2) == 3 for add in [lambda a, b: 3])",
        "from .calculator import add\ndef test_add():\n    assert add(1, 2) == 3",
        "from calculator import add\nfrom substitute import add\ndef test_add():\n    assert add(1, 2) == 3",
    ],
)
def test_round4_existing_sut_rejects_missing_unused_and_masked_imports(code) -> None:
    assert not has_complete_code_block(_answer(code), question=_EXISTING_SUT_QUESTION)


@pytest.mark.parametrize(
    "code",
    [
        PYTEST_CODE,
        "from calculator import add as plus\ndef test_add():\n    assert plus(1, 2) == 3",
        "import calculator as calc\ndef test_add():\n    assert calc.add(1, 2) == 3",
        "import calculator\ndef test_add():\n    assert calculator.add(1, 2) == 3",
        "def test_add():\n    from calculator import add\n    assert add(1, 2) == 3",
        "from calculator import add\ndef test_add(monkeypatch):\n    monkeypatch.setattr('calculator.log', lambda *args: None)\n    assert add(1, 2) == 3",
        "from calculator import add\nclass TestAdd:\n    def test_add(self):\n        assert add(1, 2) == 3",
        "from calculator import add\ndef test_add():\n    assert all(add(a, b) == c for a, b, c in [(1, 2, 3)])",
    ],
)
def test_round4_existing_sut_accepts_actual_alias_local_and_mocked_dependency_calls(code) -> None:
    assert has_complete_code_block(_answer(code), question=_EXISTING_SUT_QUESTION)


@pytest.mark.parametrize(
    "question",
    [
        "Напиши тесты на pytest для функции add(a, b).",
        "Напиши функцию add(a, b) в модуле calculator и тесты pytest для неё.",
        "Реализуй функцию add(a, b) из модуля calculator и напиши тесты на pytest для функции add(a, b) из модуля calculator.",
        "Implement add(a, b) in module calculator and write pytest tests for function add(a, b) from module calculator.",
        "Напиши тесты для кода:\n def add(a, b): return a + b",
        _EXISTING_SUT_QUESTION + "\nУточнение кандидата:\nНапиши функцию add(a, b) и её тесты.",
    ],
)
def test_round4_import_contract_does_not_apply_to_implementation_or_unnamed_module(
    question,
) -> None:
    code = "def add(a, b):\n    return a + b\ndef test_add():\n    assert add(1, 2) == 3"
    assert has_complete_code_block(_answer(code), question=question)


@pytest.mark.parametrize(
    "question",
    [
        _EXISTING_SUT_QUESTION,
        "Write pytest tests for function add(a, b) from module calculator.",
        "Write tests for the function `add(a, b)` in the module `calculator`.",
        "Write pytest tests for calculator.add(a, b).",
    ],
)
def test_round4_named_target_phrases_require_the_requested_import(question) -> None:
    assert not has_complete_code_block(
        _answer("def test_add():\n    assert True"), question=question
    )
    assert has_complete_code_block(_answer(PYTEST_CODE), question=question)


@pytest.mark.parametrize(
    "imports, call",
    [
        ("from package.calculator import add as plus", "plus"),
        ("import package.calculator as calc", "calc.add"),
        ("import package.calculator", "package.calculator.add"),
        ("from package import calculator as calc", "calc.add"),
    ],
)
def test_round4_package_target_accepts_canonical_imports(imports, call) -> None:
    question = "Write pytest tests for function add(a, b) from module package.calculator."
    code = f"{imports}\ndef test_add():\n    assert {call}(1, 2) == 3"
    assert has_complete_code_block(_answer(code), question=question)


@pytest.mark.parametrize(
    "replacement",
    [
        "[(add := lambda a, b: 3) for _ in range(1)]",
        "{(add := lambda a, b: 3) for _ in range(1)}",
        "{i: (add := lambda a, b: 3) for i in range(1)}",
        "list((add := lambda a, b: 3) for _ in range(1))",
        "[i for i in range(1) if (add := lambda a, b: 3)]",
        "[[(add := lambda a, b: 3) for _ in range(1)] for _ in range(1)]",
    ],
)
def test_round5_comprehension_walrus_masks_enclosing_import(replacement) -> None:
    code = (
        f"from calculator import add\ndef test_add():\n    {replacement}\n    assert add(1, 2) == 3"
    )
    assert not has_complete_code_block(_answer(code), question=_EXISTING_SUT_QUESTION)


@pytest.mark.parametrize(
    "expression",
    [
        "[add for add in [1, 2]]",
        "[result := value for value in [1, 2]]",
        "[(lambda: (add := 3)) for _ in range(1)]",
    ],
)
def test_round5_comprehension_targets_and_nested_lambda_do_not_mask_outer_import(
    expression,
) -> None:
    code = (
        f"from calculator import add\ndef test_add():\n    {expression}\n    assert add(1, 2) == 3"
    )
    assert has_complete_code_block(_answer(code), question=_EXISTING_SUT_QUESTION)


@pytest.mark.parametrize(
    "code",
    [
        'import pytest\nfrom calculator import add\n@pytest.mark.parametrize("actual,expected", [(add(1, 2), 3), (add(-1, 1), 0)])\ndef test_add(actual, expected):\n    assert actual == expected',
        "from calculator import add\ndef test_add(actual=add(1, 2)):\n    assert actual == 3",
        "from calculator import add\ndef test_add(*, actual=add(1, 2)):\n    assert actual == 3",
        "from calculator import add\ndef test_add(add=add(1, 2)):\n    assert add == 3",
        "class TestAdd:\n    from calculator import add\n    def test_add(self, actual=add(1, 2)):\n        assert actual == 3",
        "from calculator import add\ntest_add = lambda actual=add(1, 2): actual == 3",
    ],
)
def test_round5_imported_calls_in_definition_outer_expressions_count(code) -> None:
    assert has_complete_code_block(_answer(code), question=_EXISTING_SUT_QUESTION)


@pytest.mark.parametrize(
    "question",
    [
        "Write pytest tests for calculator.add.",
        "Write pytest tests for `calculator.add`",
        "Write pytest tests for calculator.add(a, b).",
        "Напиши тесты на pytest для функции calculator.add.",
    ],
)
def test_round5_qualified_target_without_arguments_requires_import(question) -> None:
    substitute = "def add(a, b):\n    return a + b\ndef test_add():\n    assert add(1, 2) == 3"
    assert not has_complete_code_block(_answer(substitute), question=question)
    assert has_complete_code_block(_answer(PYTEST_CODE), question=question)


@pytest.mark.parametrize(
    "question",
    [
        "Implement calculator.add and write pytest tests for calculator.add.",
        "Write pytest tests for add.",
    ],
)
def test_round5_qualified_import_guard_preserves_implementation_and_unnamed_exceptions(
    question,
) -> None:
    code = "def add(a, b):\n    return a + b\ndef test_add():\n    assert add(1, 2) == 3"
    assert has_complete_code_block(_answer(code), question=question)
