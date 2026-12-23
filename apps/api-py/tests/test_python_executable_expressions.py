"""Static executable-expression admission; no generated candidates are executed."""

import ast

import pytest

from app.services.python_screen_profiles import has_invalid_pydantic_constructor_kwargs

MODEL = "from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n"
BAD = "Model(x=1, **{'x': 2})"


@pytest.mark.parametrize("body", [
    "for item in [CALL]:\n    pass",
    "async def example():\n    async for item in CALL:\n        pass",
    "with manager() as bucket[CALL]:\n    pass",
    "async def example():\n    async with manager() as bucket[CALL]:\n        pass",
    "[CALL for item in [1]]",
    "{CALL for item in [1]}",
    "{item: CALL for item in [1]}",
    "[item for item in [CALL]]",
    "[item for item in [1] if CALL]",
    "[[CALL for nested in [1]] for item in [1]]",
    "[item for item in [1] for nested in [CALL]]",
    "(CALL for item in [1])",
    "def example(value=CALL):\n    pass",
    "def example(*, value=CALL):\n    pass",
    "@decorate(CALL)\ndef example():\n    pass",
    "value = lambda arg=CALL: arg",
    "value = lambda: CALL",
    "class Example:\n    value = CALL",
    "class Example:\n    def method(self, value=CALL):\n        return value",
    "class Example:\n    def method(self):\n        return CALL",
])
def test_duplicate_constructor_keywords_in_every_executable_expression(body):
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + body.replace("CALL", BAD)))
    assert not has_invalid_pydantic_constructor_kwargs(ast.parse(
        MODEL + body.replace("CALL", "Model(x=1, **{'y': 2})")
    ))


@pytest.mark.parametrize("body,want", [
    ("import pytest\nwith pytest.raises(TypeError):\n    for item in [CALL]:\n        pass", False),
    ("import pytest\nwith pytest.raises(TypeError) as bucket[CALL]:\n    pass", False),
    ("import pytest\nwith manager() as bucket[CALL], pytest.raises(TypeError):\n    pass", True),
    ("import pytest\nwith pytest.raises(TypeError):\n    [CALL for item in [1]]", False),
    ("import pytest\nwith pytest.raises(TypeError):\n    (CALL for item in [1])", True),
    ("import pytest\nwith pytest.raises(TypeError):\n    def example(value=CALL):\n        pass", False),
    ("import pytest\nwith pytest.raises(TypeError):\n    class Example:\n        value = CALL", False),
    ("import pytest\nwith pytest.raises(TypeError):\n    class Example:\n        def method(self):\n            return CALL", True),
    ("import pytest\nwith pytest.raises(TypeError):\n    value = lambda: CALL", True),
    ("try:\n    [CALL for item in [1]]\nexcept TypeError:\n    pass", False),
])
def test_expected_typeerror_only_protects_immediately_executed_expressions(body, want):
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + body.replace("CALL", BAD))) is want


@pytest.mark.parametrize("body,want", [
    ("[CALL for Model in values]", False),
    ("[item for Model in [CALL] for item in [1]]", True),
    ("[item for Model in values for item in [CALL]]", False),
    ("[CALL for item in [1]]\nCALL", True),
    ("value = lambda Model: CALL", False),
    ("def example(Model=CALL):\n    pass", True),
    ("class Example:\n    Model = custom\n    value = CALL", False),
    ("class Example:\n    Model = custom\n    def method(self):\n        return CALL", True),
    ("class Example:\n    class Model(BaseModel):\n        x: int\n    value = CALL", True),
    ("class Example:\n    class Local(BaseModel):\n        x: int\n    def method(self):\n        return Local(x=1, **{'x': 2})", False),
    ("class Example:\n    Model = custom\n    values = [CALL for item in [1]]", True),
    ("for field in ('x',):\n    [Model(x=1, **{field: 2}) for item in [1]]", True),
    ("for field in ('x',):\n    def later():\n        Model(x=1, **{field: 2})", False),
])
def test_lexical_model_and_loop_key_bindings_do_not_leak(body, want):
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + body.replace("CALL", BAD))) is want


@pytest.mark.parametrize("body,want", [
    ("[Model(x=1, **{field: 2}) for field in ('x',)]", True),
    ("[Model(x=1, **{field: 2}) for field in ('x', 'y')]", False),
    ("[Model(x=1, **{field: value}) for field, value in (('x', 1), ('x', 2))]", True),
    ("[Model(x=1, **{field: 2}) for field in ('y',)]", False),
    ("[Model(x=1, **{field: 2}) for field in names]", False),
    ("[Model(x=1, **{field: 2}) for field in ('x',) if (field := unknown)]", False),
    ("[Model(x=1, **{field: 2}) for field in ('x',) for field in unknown]", False),
    ("[Model(x=1, **{field: 2}) for field in ('x',) for item in [(field := unknown)]]", False),
])
def test_comprehension_key_evidence_requires_guaranteed_finite_values(body, want):
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(MODEL + body)) is want


REVIEW_EXECUTION_CASES = [
    pytest.param("from __future__ import annotations\nfrom pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nclass Example:\n    value: Model(x=1, **{'x': 2})", False, id="future-class-annotation"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nclass Example:\n    value: Model(x=1, **{'x': 2})", True, id="ordinary-class-annotation"),
    pytest.param("from __future__ import annotations\nfrom pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nclass Example:\n    value: int = Model(x=1, **{'x': 2})", True, id="future-class-value"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndef example():\n    value: Model(x=1, **{'x': 2})", False, id="function-local-annotation"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndef example():\n    value: int = Model(x=1, **{'x': 2})", True, id="function-local-value"),
    pytest.param("from __future__ import annotations\nfrom pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndef example(value: Model(x=1, **{'x': 2})):\n    pass", False, id="future-function-annotation"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndef example(value: Model(x=1, **{'x': 2})):\n    pass", True, id="ordinary-function-annotation"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nfor field in ('x',):\n    deferred = (Model(x=1, **{field: 2}) for item in [1])\nfield = 'y'\nlist(deferred)", False, id="deferred-outer-key"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nfor field in ('x',):\n    deferred = (item for item in [Model(x=1, **{field: 2})])", True, id="generator-first-iterable"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nfor field in ('x',):\n    deferred = (item for item in [1] for other in [Model(x=1, **{field: 2})])\nfield = 'y'\nlist(deferred)", False, id="generator-later-iterable"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndeferred = (Model(x=1, **{field: 2}) for field in ('x',))", True, id="generator-own-stable-key"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nfor field in ('x',):\n    values = [Model(x=1, **{field: 2}) for item in [1]]", True, id="eager-outer-key"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n[item for item in [1] for Model in [Model(x=1, **{'x': 2})]]", False, id="later-target-shadow"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\ndef example():\n    try:\n        return [item for item in [1] for Model in [Model(x=1, **{'x': 2})]]\n    except UnboundLocalError:\n        return []", False, id="later-target-protected-unbound"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n[item for item in [1] if Model(x=1, **{'x': 2}) for Model in values]", False, id="later-target-shadow-earlier-if"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\n[item for item in [Model(x=1, **{'x': 2})] for Model in values]", True, id="first-iterable-still-global"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change(value=(TypeError := ValueError)):\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", True, id="default-walrus-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change(value=ValueError):\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", False, id="unshadowed-default-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\nchange = lambda value=(TypeError := ValueError): value\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", True, id="lambda-default-walrus-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change(value: (TypeError := ValueError)):\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", True, id="annotation-walrus-handler"),
    pytest.param("from __future__ import annotations\nfrom pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change(value: (TypeError := ValueError)):\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", False, id="postponed-annotation-walrus-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\nclass Change((TypeError := ValueError)):\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", True, id="class-header-walrus-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\n@(TypeError := ValueError)\ndef change():\n    pass\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", True, id="decorator-walrus-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change():\n    TypeError = ValueError\nwith pytest.raises(TypeError):\n    Model(x=1, **{'x': 2})", False, id="delayed-body-does-not-shadow-handler"),
    pytest.param("from pydantic import BaseModel\nclass Model(BaseModel):\n    x: int\nimport pytest\ndef change(value=(TypeError := ValueError)):\n    pass\nwith pytest.raises(TypeError):\n    def example(value=Model(x=1, **{'x': 2})):\n        pass", True, id="default-shadow-and-default-collision"),
]


@pytest.mark.parametrize("source,want", REVIEW_EXECUTION_CASES)
def test_review_round1_expression_execution_and_binding_controls(source, want):
    assert has_invalid_pydantic_constructor_kwargs(ast.parse(source)) is want
