"""Static source admission; captured and hand-derived candidates are never run."""

import ast
import json
from pathlib import Path

import pytest

from app.services.screen_task_pipeline import ScreenTaskPipelineError, run_screen_task_pipeline

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "screen_pydantic_source_contract_replay.json").read_text(encoding="utf-8"))


async def replay(candidates, observation=None, correction="", phases=None):
    attempts = phases if phases is not None else []

    async def complete(messages, provider, model, **kwargs):
        phase = kwargs["screen_workload_phase"]
        attempts.append(phase)
        if phase == "observation":
            return observation or FIXTURE["raw_observation"]
        return candidates[min(sum(p != "observation" for p in attempts) - 1, len(candidates) - 1)]

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction=correction, context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    return result, attempts


async def test_exact_captured_invalid_module_is_refused_by_real_pipeline():
    phases = []
    with pytest.raises(ScreenTaskPipelineError) as error:
        await replay([FIXTURE["raw_answer"]], phases=phases)
    assert error.value.code == "invalid_screen_answer"
    assert phases == ["observation", "answer", "repair", "repair"]


async def test_hand_derived_valid_module_and_bounded_repair_preserve_solution():
    valid = FIXTURE["hand_derived_valid"]["answer"]
    result, phases = await replay([valid])
    assert result.answer == valid
    assert phases == ["observation", "answer"]
    result, phases = await replay([FIXTURE["raw_answer"], valid])
    assert result.answer == valid
    assert phases == ["observation", "answer", "repair"]


async def test_class_answer_and_repair_requests_preserve_intentional_typeerror_checks():
    requests = {}

    async def complete(messages, provider, model, **kwargs):
        phase = kwargs["screen_workload_phase"]
        if phase == "observation":
            return FIXTURE["raw_observation"]
        requests[phase] = "\n".join(
            message["content"] for message in messages if isinstance(message["content"], str)
        )
        return FIXTURE["raw_answer"] if phase == "answer" else FIXTURE["hand_derived_valid"]["answer"]

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert result.answer == FIXTURE["hand_derived_valid"]["answer"]
    assert set(requests) == {"answer", "repair"}
    for prompt in requests.values():
        assert "ordinary validation examples" in prompt
        assert "Preserve explicit intentional TypeError checks" in prompt
        assert "never duplicate explicit keywords" not in prompt


@pytest.mark.parametrize("key", ["hand_derived_import_only_invalid", "hand_derived_duplicate_only_invalid"])
async def test_real_pipeline_refuses_each_independent_raw_defect(key):
    with pytest.raises(ScreenTaskPipelineError) as error:
        await replay([FIXTURE[key]["answer"]])
    assert error.value.code == "invalid_screen_answer"


@pytest.mark.parametrize("key,issue", [
    ("hand_derived_import_only_invalid", "python_dependency_not_allowed"),
    ("hand_derived_duplicate_only_invalid", "python_duplicate_keyword_argument"),
])
def test_independent_captured_controls_reject_only_their_defect(key, issue):
    from app.services.screen_answer_validator import (
        ScreenAnswerValidationInput,
        validate_screen_answer,
    )

    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=FIXTURE[key]["answer"], python_shape="class",
        allowed_python_dependencies=("pydantic", "typing"),
    ))
    assert result.issue_codes == (issue,)


@pytest.mark.parametrize("text,want", [
    ("No external dependencies except Pydantic and typing.", ("pydantic", "typing")),
    ("Only external dependencies: pydantic, requests.", ("pydantic", "requests")),
    ("Use only the standard library.", ()),
    ("Внешних зависимостей кроме Pydantic и typing.", ("pydantic", "typing")),
    ("Без внешних зависимостей, кроме 'Pydantic' и \"typing\".", ("pydantic", "typing")),
    ("Использовать только стандартную библиотеку.", ()),
    ("Use Pydantic.", None),
    ('The example says "No external dependencies except pydantic".', None),
    ("Example: No external dependencies except pydantic.", None),
    ("```python\n# No external dependencies except pydantic\n```", None),
    ("No external dependencies except some convenient packages.", None),
    ("Only imports: pydantic.", None),
    ("No external dependencies.", ()),
    ("No external dependencies except Pydantic/typing.", ("pydantic", "typing")),
    ("Do not add external dependencies except Pydantic and typing.", ("pydantic", "typing")),
    ("The quoted code is `No external dependencies except pydantic`.", None),
    ('The quote says "Use only the standard library".', None),
    ("No external dependencies except for.", None),
    pytest.param("No external dependencies except " + "m" * 4097, None, id="policy-too-large"),
    pytest.param("x" * 400001, None, id="source-too-large"),
    ("No external dependencies except " + ", ".join(f"m{i}" for i in range(65)), None),
])
def test_dependency_policy_is_bounded_and_explicit(text, want):
    from app.services.python_screen_profiles import infer_python_dependency_policy

    assert infer_python_dependency_policy(text) == want


def test_latest_clear_policy_overrides_active_policy_unknown_retains_it():
    from app.services.python_screen_profiles import infer_python_dependency_policy

    assert infer_python_dependency_policy("No external dependencies except pydantic.",
        latest_correction="Only external dependencies: requests.") == ("requests",)
    assert infer_python_dependency_policy("No external dependencies except pydantic.",
        latest_correction="Use requests.") == ("pydantic",)


def test_policy_exact_item_and_character_limits_are_supported():
    from app.services.python_screen_profiles import infer_python_dependency_policy

    roots = tuple(f"m{i}" for i in range(64))
    assert infer_python_dependency_policy("No external dependencies except " + ", ".join(roots)) == roots
    assert infer_python_dependency_policy("No external dependencies except " + "m" * 4096) == ("m" * 4096,)


def test_changed_loop_key_alias_is_conservative_and_merged_payload_is_valid():
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    for source in [
        "for field in ('x',):\n    for field in unknown:\n        Model(x=1, **{field: 2})",
        "payload = {'x': 1}\npayload['x'] = 2\nModel(**payload)",
        "Model(x=1, **{'y': 2}, **{'z': 3})",
        "from unrelated import BaseModel\nfrom pydantic import BaseModel\nclass Other(BaseModel):\n    x: int\nOther(x=1, **{'x': 2})",
    ]:
        assert not has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + source))


@pytest.mark.parametrize("code,want", [
    ("from typing import Annotated\nimport pathlib, json\nimport pydantic as pd", False),
    ("import pydantic, typing_extensions as te", True),
    ("from typing_extensions import Annotated", True),
    ("from requests.sessions import Session", True),
    ("from .local import Model", True),
])
def test_import_roots_allow_declared_dependencies_and_standard_library(code, want):
    from app.services.python_screen_profiles import has_disallowed_dependency_import

    assert has_disallowed_dependency_import(ast.parse(code), ("pydantic",)) is want


@pytest.mark.parametrize("policy,issue", [
    (["pydantic"], "invalid_input"), (("pydantic", 1), "invalid_input"),
    (("pydantic.bad",), "invalid_input"), (("pydantic", "pydantic"), "invalid_input"),
    (("",), "invalid_input"), (tuple(f"m{i}" for i in range(65)), "input_too_large"),
    (("m" * 4097,), "input_too_large"),
])
def test_private_policy_types_and_bounds_precede_class_checks(policy, issue):
    from app.services.screen_answer_validator import (
        ScreenAnswerValidationInput,
        validate_screen_answer,
    )

    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer="Проверим.\n\n```python\nclass Model: pass\n```",
        python_shape="class", allowed_python_dependencies=policy,
    ))
    assert result.issue_codes == (issue,)


MODEL = "from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n"


@pytest.mark.parametrize("text,want", [
    ("Follow the user's task. No external dependencies except 'pydantic' and 'typing'.", ("pydantic", "typing")),
    ("Follow users' tasks. No external dependencies except 'pydantic'.", ("pydantic",)),
    ("No external dependencies except ‘pydantic’ and ‘typing’.", ("pydantic", "typing")),
    ("The example says ‘No external dependencies except requests.’", None),
    ("‘\nNo external dependencies except requests.\n’", None),
    ("The user's example says 'No external dependencies except requests.'", None),
    ("The example says ‘Follow the user’s task. No external dependencies except requests.’", None),
])
def test_final_wave_policy_quote_ownership_in_source_and_correction(text, want):
    from app.services.python_screen_profiles import infer_python_dependency_policy

    assert infer_python_dependency_policy(text) == want
    assert infer_python_dependency_policy(
        "No external dependencies except httpx.", latest_correction=text,
    ) == (want if want is not None else ("httpx",))


@pytest.mark.parametrize("binding", [
    "from unrelated import field", "import unrelated as field", "import field",
    "try:\n    pass\nexcept Exception as field:\n    pass",
    "def field():\n    pass", "class field:\n    pass",
    "match unknown:\n    case {'value': field}:\n        pass",
    "match unknown:\n    case [*field]:\n        pass",
    "match unknown:\n    case {**field}:\n        pass",
    "field = unknown", "field: str = unknown", "field += unknown", "del field",
    "with unknown as field:\n    pass", "(field := unknown)",
    "for field in unknown:\n    pass",
])
def test_final_wave_loop_key_rebinding_is_not_collision_proof(binding):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs
    from app.services.screen_answer_validator import (
        ScreenAnswerValidationInput,
        validate_screen_answer,
    )

    source = MODEL + "for field in ('x',):\n" + "\n".join(
        "    " + line for line in binding.splitlines()
    ) + "\n    Model(x=1, **{field: 2})\n"
    assert not has_invalid_pydantic_constructor_kwargs(ast.parse(source))
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Проверим.\n\n```python\n{source}\n```", python_shape="class",
    ))
    assert "python_duplicate_keyword_argument" not in result.issue_codes


@pytest.mark.parametrize("prefix,body,want", [
    ("import pytest\n", "with pytest.raises(TypeError):\n    CALL", False),
    ("import pytest as pt\n", "with pt.raises(TypeError):\n    CALL", False),
    ("from pytest import raises as expected\n", "with expected(TypeError):\n    CALL", False),
    ("", "try:\n    CALL\nexcept TypeError:\n    pass", False),
    ("", "try:\n    CALL\nexcept (ValueError, TypeError):\n    pass", False),
    ("", "CALL", True),
    ("from pydantic import ValidationError\n", "try:\n    CALL\nexcept ValidationError:\n    pass", True),
    ("import pytest\nfrom pydantic import ValidationError\n", "with pytest.raises(ValidationError):\n    CALL", True),
    ("", "with pytest.raises(TypeError):\n    CALL", True),
    ("import unrelated as pytest\n", "with pytest.raises(TypeError):\n    CALL", True),
    ("import pytest\npytest = unknown\n", "with pytest.raises(TypeError):\n    CALL", True),
    ("import pytest\npytest.raises = unknown\n", "with pytest.raises(TypeError):\n    CALL", True),
    ("import pytest\nTypeError = unknown\n", "with pytest.raises(TypeError):\n    CALL", True),
    ("import pytest\n", "def example(pytest):\n    with pytest.raises(TypeError):\n        CALL", True),
    ("import pytest\n", "def example(TypeError):\n    with pytest.raises(TypeError):\n        CALL", True),
    ("", "try:\n    pass\nexcept TypeError:\n    CALL", True),
    ("", "try:\n    pass\nexcept TypeError:\n    pass\nelse:\n    CALL", True),
    ("", "try:\n    CALL\nexcept TypeError:\n    raise", True),
    ("import pytest\n", "with pytest.raises(TypeError):\n    def later():\n        CALL", True),
    ("", "try:\n    CALL\nexcept Exception:\n    raise\nexcept TypeError:\n    pass", True),
    ("import pytest\n", "with pytest.raises(TypeError):\n    CALL\nCALL", True),
    ("import pytest\n", "with pytest.raises(TypeError):\n    for field in ('x',):\n        Model(x=1, **{field: 2})", False),
    ("import pytest\n", "with pytest.raises(TypeError, unknown=True):\n    CALL", True),
    ("from .pytest import raises\n", "with raises(TypeError):\n    CALL", True),
    ("import pytest\nfrom unrelated import TypeError\n", "with pytest.raises(TypeError):\n    CALL", True),
    ("import pytest\n", "def example():\n    match unknown:\n        case TypeError:\n            pass\n    with pytest.raises(TypeError):\n        CALL", True),
    ("import pytest\nTypeError = unknown\n", "def example():\n    with pytest.raises(TypeError):\n        CALL", True),
])
def test_final_wave_intentional_typeerror_context_has_real_provenance(prefix, body, want):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs
    from app.services.screen_answer_validator import (
        ScreenAnswerValidationInput,
        validate_screen_answer,
    )

    source = MODEL + prefix + body.replace("CALL", "Model(x=1, **{'x': 2})")
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(source)) is want
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Проверим.\n\n```python\n{source}\n```", python_shape="class",
    ))
    assert ("python_duplicate_keyword_argument" in result.issue_codes) is want


@pytest.mark.parametrize("binding", [
    "from unrelated import Model",
    "import unrelated as Model",
])
def test_locally_imported_model_shadow_cannot_prove_pydantic_constructor(binding):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    source = MODEL + (
        f"def ordinary():\n    {binding}\n"
        "    Model(x=1, **{'x': 2})\n"
    )
    assert not has_invalid_pydantic_constructor_kwargs(ast.parse(source))


def test_local_imported_basemodel_alias_still_proves_local_model_constructor():
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    source = (
        "def example():\n    from pydantic import BaseModel as BM\n"
        "    class Local(BM):\n        x: int\n"
        "    Local(x=1, **{'x': 2})\n"
    )
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(source))


@pytest.mark.parametrize("inert", [
    'Example:\n    No external dependencies except requests.',
    'Example:\n\n    No external dependencies except requests.\n    Continue example.',
    '"\nNo external dependencies except requests.\n"',
    "'\nNo external dependencies except requests.\n'",
    '«\nNo external dependencies except requests.\n»',
    '“\nNo external dependencies except requests.\n”',
])
def test_multiline_quoted_and_example_policies_are_inert_in_source_and_correction(inert):
    from app.services.python_screen_profiles import infer_python_dependency_policy

    assert infer_python_dependency_policy(inert) is None
    assert infer_python_dependency_policy(
        "No external dependencies except pydantic.", latest_correction=inert,
    ) == ("pydantic",)
    assert infer_python_dependency_policy(
        inert + "\n\nNo external dependencies except pydantic.",
    ) == ("pydantic",)


@pytest.mark.parametrize("suffix,want", [
    ("Model(x=1, **{'x': 2})", True),
    ("Model(**{'x': 1}, **{'x': 2})", True),
    ("Model(**{'x': 1, 'x': 2})", False),
    ("Model(x=1, **{'y': 2})", False),
    ("Model(x=1, **mapping)", False),
    ("Model(**{**{'x': 1}, 'x': 2})", False),
    ("for field, bad in (('x', True), ('x', False)):\n    Model(x=1, **{field: bad})", True),
    ("for field in ('x', 'y'):\n    Model(x=1, **{field: 2})", False),
    ("for field in ():\n    Model(x=1, **{field: 2})", False),
    ("for field in ('y',):\n    Model(x=1, **{field: 2})", False),
    ("for field in keys:\n    Model(x=1, **{field: 2})", False),
    ("for field in ('x',):\n    field = unknown\n    Model(x=1, **{field: 2})", False),
    ("def test(Model):\n    Model(x=1, **{'x': 2})", False),
    ("Model = custom\nModel(x=1, **{'x': 2})", False),
    ("def ordinary():\n    class Model:\n        pass\n    Model(x=1, **{'x': 2})", False),
    ("import pytest\nwith pytest.raises(TypeError):\n    other(x=1, **{'x': 2})", False),
])
def test_constructor_proof_requires_guaranteed_collision_and_real_model(suffix, want):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    assert has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + suffix)) is want


@pytest.mark.parametrize("prefix", [
    "from pydantic import BaseModel as BM\nclass Model(BM):\n    x: int\n",
    "import pydantic as pd\nclass Model(pd.BaseModel):\n    x: int\n",
])
def test_actual_aliased_pydantic_model_constructor_is_proven(prefix):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    assert has_invalid_pydantic_constructor_kwargs(ast.parse(prefix + "Model(x=1, **{'x': 2})"))


@pytest.mark.parametrize("prefix", [
    "from unrelated import BaseModel\nclass Model(BaseModel):\n    x: int\n",
    "from pydantic import BaseModel\nBaseModel = custom\nclass Model(BaseModel):\n    x: int\n",
    "import pydantic as pd\npd.BaseModel = custom\nclass Model(pd.BaseModel):\n    x: int\n",
])
def test_reassigned_or_unrelated_base_cannot_prove_model(prefix):
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    assert not has_invalid_pydantic_constructor_kwargs(ast.parse(prefix + "Model(x=1, **{'x': 2})"))


def test_relative_pydantic_import_cannot_prove_constructor_identity():
    from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

    assert not has_invalid_pydantic_constructor_kwargs(ast.parse(
        "from .pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n"
        "Model(x=1, **{'x': 2})"
    ))


@pytest.mark.parametrize("kind,active,want", [
    ("task_text", True, ("pydantic",)),
    ("task_text", False, None),
    ("code", True, None),
    ("schema", True, None),
    ("example", True, None),
])
async def test_private_pipeline_policy_consumes_only_active_direct_task_sources(kind, active, want):
    from app.services.screen_task_pipeline import _validation_input
    from app.services.screen_task_state import ScreenSourceKind, deserialize_screen_task_state

    result, _ = await replay([FIXTURE["hand_derived_valid"]["answer"]])
    state = deserialize_screen_task_state(result.serialized_task_state)
    entry = state.source_ledger[0]
    source = entry.source.model_copy(update={
        "text": "No external dependencies except pydantic.",
        "kind": ScreenSourceKind(kind), "active": active,
    })
    state = state.model_copy(update={
        "source_ledger": (entry.model_copy(update={"source": source}),),
        "requirements": state.requirements.model_copy(update={
            "objective": "No external dependencies except requests.",
            "constraints": ("No external dependencies except requests.",),
            "public_contract": ("No external dependencies except requests.",),
        }),
    })
    data = _validation_input("", state=state, latest_correction="")
    assert data.allowed_python_dependencies == want
    data = _validation_input("", state=state,
                             latest_correction="No external dependencies except httpx.")
    assert data.allowed_python_dependencies == ("httpx",)


def test_default_none_and_nonclass_profiles_do_not_consume_new_guards():
    from app.services.screen_answer_validator import (
        ScreenAnswerValidationInput,
        validate_screen_answer,
    )

    for shape, code in [
        ("class", "from typing_extensions import Annotated\nclass Plain: pass"),
        ("pytest", MODEL + "def test_model():\n    Model(x=1, **{'x': 2})"),
        ("pytest", "from typing_extensions import Annotated\ndef test_value():\n    assert True"),
    ]:
        result = validate_screen_answer(ScreenAnswerValidationInput(
            answer=f"Проверим.\n\n```python\n{code}\n```", python_shape=shape,
            allowed_python_dependencies=None if shape == "class" else (),
        ))
        assert result.valid, result.issue_codes
