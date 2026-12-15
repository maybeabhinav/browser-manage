"""The generated Python contract (browser_manage/shared/contract.py, its native-host copy, gen/contract_types.py) and core/reply.py, against contract/*.json. Run: cd mcp-server && uv run python3 tests/unit/test_gen_contract.py"""

import ast
import inspect
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import traceback
import types
import typing
from collections.abc import Mapping
from typing import Any

# A run dir of its own (the shared modules read it), never the live hosts'
os.environ.setdefault("TAB_MANAGER_DIR", tempfile.mkdtemp(prefix="tm-gencontract-"))
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.dirname(HERE)
ROOT = os.path.dirname(SERVER)
sys.path.insert(0, SERVER)
sys.path.insert(0, HERE)

import fakes  # noqa: E402
from browser_manage.core import reply  # noqa: E402
from browser_manage.gen import contract_types as T  # noqa: E402
from browser_manage.shared import contract as C  # noqa: E402

PY_OUT = "mcp-server/browser_manage/shared/contract.py"
TYPES_OUT = "mcp-server/browser_manage/gen/contract_types.py"
HOST_OUT = "native-host/bm_shared/contract.py"
SHARED = os.path.join(SERVER, "browser_manage", "shared")
BM_SHARED = os.path.join(ROOT, "native-host", "bm_shared")
# Each contract file and the key its table may sit under ({"actions": {...}} beside an "about" text)
FILES = {"actions": ("contract/actions.json", "actions"), "sub_actions": ("contract/sub_actions.json", "sub_actions", "subActions"),
         "limits": ("contract/limits.json", "limits"), "rules": ("contract/rules.json", "rules")}
# Failure fields §3.1 names; rules.failureFields may hold more
FAILURE_FIELDS = ["retryable", "extension_alive", "gone", "unsupported", "browserPage", "frozen", "changed", "expect", "url", "title",
                  "opened_tab_ids"]
# Room left for the other fields of a native message that carries a base64 body (BU4, BU5)
ENVELOPE_BYTES = 64 << 10


def is_doc_key(k: str) -> bool:
    """Documentation keys a contract file may carry beside its entries."""
    return k.startswith(("$", "_")) or k in ("about", "doc", "description", "comment")


def table_of(doc: dict[str, Any], kind: str) -> dict[str, Any]:
    """The object holding one contract file's entries (mutable)."""
    for key in FILES[kind][1:]:
        if isinstance(doc.get(key), dict):
            return typing.cast(dict[str, Any], doc[key])
    return doc


def read_contract(root: str = ROOT) -> dict[str, dict[str, Any]]:
    """Each contract file's entries, documentation keys left out."""
    out = {}
    for kind, (rel, *_) in FILES.items():
        with open(os.path.join(root, rel), encoding="utf-8") as f:
            out[kind] = {k: v for k, v in table_of(json.load(f), kind).items() if not is_doc_key(k)}
    return out


def value_of(entry: Any) -> Any:
    """A limit's value as written: limits.json writes {value, min?, max?, doc}."""
    return entry.get("value") if isinstance(entry, dict) else entry


def eval_expr(src: Any, resolve: typing.Callable[[str], float]) -> float:
    """A value, min or max as limits.json writes it: a number, or an expression over other limits (+ - * / and parentheses)."""
    if isinstance(src, (int, float)) and not isinstance(src, bool):
        return src
    toks = re.findall(r"\d+(?:\.\d+)?|[A-Za-z_]\w*|[-+*/()]", str(src))
    pos = [0]

    def take() -> str:
        """The next token (consumed)."""
        pos[0] += 1
        return toks[pos[0] - 1]

    def peek() -> str | None:
        """The next token (not consumed)."""
        return toks[pos[0]] if pos[0] < len(toks) else None

    def atom() -> float:
        """A number, a limit name, -atom or (sum)."""
        t = take()
        if t == "(":
            v = total()
            assert take() == ")", f"unbalanced limit expression {src!r}"
            return v
        if t == "-":
            return -atom()
        return float(t) if t[0].isdigit() else resolve(t)

    def product() -> float:
        """atom (* or / atom)*."""
        v = atom()
        while peek() in ("*", "/"):
            v = v * atom() if take() == "*" else v / atom()
        return v

    def total() -> float:
        """product (+ or - product)*."""
        v = product()
        while peek() in ("+", "-"):
            v = v + product() if take() == "+" else v - product()
        return v

    v = total()
    assert pos[0] == len(toks), f"bad limit expression {src!r}"
    return v


def numbers(limits: dict[str, Any]) -> dict[str, float]:
    """Every limit's number, its expression evaluated."""
    done: dict[str, float] = {}

    def value(name: str, stack: tuple[str, ...]) -> float:
        """One limit's number (expressions resolved through the others)."""
        assert name in limits, f"limit expression names an unknown limit {name}"
        assert name not in stack, f"limit expressions loop: {stack + (name,)}"
        if name not in done:
            done[name] = eval_expr(value_of(limits[name]), lambda n: value(n, stack + (name,)))
        return done[name]

    return {n: value(n, ()) for n in limits}


def limit_key(limits: dict[str, Any], name: str) -> str | None:
    """The limits.json key for a name §3.2 uses: the name, else the name with a unit suffix (DOWNLOAD_MAX_BYTES)."""
    if name in limits:
        return name
    found = [k for k in limits if k.startswith(name + "_") and k[len(name) + 1:].isalpha() and k[len(name) + 1:].isupper()]
    return found[0] if len(found) == 1 else None


def lim(limits: dict[str, Any], name: str) -> Any:
    """A limit's value in the unit its name says: X_S may be written as X_MS (seconds = ms / 1000)."""
    key = limit_key(limits, name)
    if key:
        return numbers(limits)[key]
    ms = limit_key(limits, name[:-2] + "_MS") if name.endswith("_S") else None
    if ms:
        return numbers(limits)[ms] / 1000
    raise AssertionError(f"contract/limits.json has no {name} (§3.2 names it)")


def plain(v: Any) -> Any:
    """v with tuples as lists and mappings as dicts, so generated Final tuples/proxies compare with the JSON."""
    if isinstance(v, Mapping):
        return {k: plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, (set, frozenset)):
        return sorted(plain(x) for x in v)
    return v


def same(a: Any, b: Any) -> bool:
    """Equal once both are plain; a set equals the list with the same members."""
    if isinstance(a, (set, frozenset)) or isinstance(b, (set, frozenset)):
        return isinstance(a, (list, tuple, set, frozenset)) and isinstance(b, (list, tuple, set, frozenset)) and set(map(json.dumps, plain(list(a)))) == set(map(json.dumps, plain(list(b))))
    return bool(plain(a) == plain(b))


def find_all(root: Any, key: str, depth: int = 4, seen: set[int] | None = None) -> list[Any]:
    """Every value under name `key` in `root` (a module's own attributes, then the mappings inside them), a few levels down."""
    seen = set() if seen is None else seen
    if id(root) in seen or depth < 0:
        return []
    seen.add(id(root))
    if isinstance(root, types.ModuleType):
        items = [(k, v) for k, v in vars(root).items() if not k.startswith("__") and not isinstance(v, (types.ModuleType, type))]
    elif isinstance(root, Mapping):
        items = list(root.items())
    else:
        return []
    out = []
    for k, v in items:
        if k == key:
            out.append(v)
        out += find_all(v, key, depth - 1, seen)
    return out


def find_tables(root: Any, names: list[str], depth: int = 4, seen: set[int] | None = None) -> list[Mapping[str, Any]]:
    """The mappings in `root` whose keys are exactly `names`: candidates for the generated actions or sub-actions table."""
    seen = set() if seen is None else seen
    if id(root) in seen or depth < 0:
        return []
    seen.add(id(root))
    if isinstance(root, types.ModuleType):
        values = [v for k, v in vars(root).items() if not k.startswith("__") and not isinstance(v, (types.ModuleType, type))]
    elif isinstance(root, Mapping):
        values = list(root.values())
        if sorted(root) == sorted(names):
            return [root, *(t for v in values for t in find_tables(v, names, depth - 1, seen))]
    else:
        return []
    return [t for v in values for t in find_tables(v, names, depth - 1, seen)]


def entry_mismatch(generated: Any, written: dict[str, Any], where: str) -> str | None:
    """Why the generated entry lacks a trait the contract writes (None when every one is there, equal)."""
    if not isinstance(generated, Mapping):
        return f"{where}: missing from the generated module"
    for k, v in written.items():
        if not is_doc_key(k) and not same(generated.get(k), v):
            return f"{where}.{k}: generated {generated.get(k)!r}, written {v!r}"
    return None


def assert_table(module: Any, written: dict[str, Any], kind: str) -> None:
    """Some generated table holds every entry of `written` with its traits as written."""
    tables = find_tables(module, list(written))
    assert tables, f"no table in the generated module with exactly the {len(written)} entries of {FILES[kind][0]}"
    errors = [next((m for n, e in written.items() if (m := entry_mismatch(t.get(n), e, f"{kind}.{n}"))), None) for t in tables]
    assert None in errors, errors[0]


def is_copy_of(copy: bytes, original: bytes) -> bool:
    """A generated copy: the original's bytes after at most its own leading comment lines (a "GENERATED copy" header)."""
    head = copy[:len(copy) - len(original)].decode("utf-8")
    return copy.endswith(original) and all(line.startswith("#") for line in head.split("\n")[:-1]) and head.endswith(("\n", ""))


def python39() -> str | None:
    """A Python 3.9 (PY39, python3.9, /usr/bin/python3), or None."""
    for c in (os.environ.get("PY39"), shutil.which("python3.9"), "/usr/bin/python3"):
        if c and os.path.exists(c) and subprocess.run([c, "-c", "import sys; sys.exit(sys.version_info[:2] != (3, 9))"]).returncode == 0:
            return c
    return None


# Imports one file alone (no package, no sys.path entry) and prints its ActionName and plain constants as JSON
PROBE = """
import importlib.util, json, sys, typing
spec = importlib.util.spec_from_file_location("contract_probe", sys.argv[1])
m = importlib.util.module_from_spec(spec)
sys.modules["contract_probe"] = m
spec.loader.exec_module(m)
def find(name):
    if name in vars(m):
        return vars(m)[name]
    for v in vars(m).values():
        if isinstance(v, dict) and name in v:
            return v[name]["value"] if isinstance(v[name], dict) and "value" in v[name] else v[name]
consts = {k: v for k, v in vars(m).items() if k.isupper() and type(v) in (int, float, str, bool)}
print(json.dumps({"actions": list(typing.get_args(m.ActionName)), "consts": consts, "found": {n: find(n) for n in sys.argv[2:]}}))
"""


def probe(python: str, path: str, *names: str) -> dict[str, Any]:
    """PROBE's output for `path` under `python` (found: the values of `names`, a module constant or a table's entry)."""
    r = subprocess.run([python, "-I", "-B", "-c", PROBE, path, *names], capture_output=True, text=True)
    assert r.returncode == 0, f"{python} can't import {path} alone:\n{r.stderr}"
    return typing.cast(dict[str, Any], json.loads(r.stdout))


def copy_checkout() -> str:
    """A copy of the checkout (tracked and untracked files, ignored ones left out) in a fresh dir under TMPDIR."""
    dst = tempfile.mkdtemp(prefix="bm-ct-py-")
    listed = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=ROOT, capture_output=True, text=True)
    assert listed.returncode == 0, listed.stderr
    for rel in filter(None, listed.stdout.split("\0")):
        src = os.path.join(ROOT, rel)
        if os.path.isfile(src):
            os.makedirs(os.path.dirname(os.path.join(dst, rel)), exist_ok=True)
            shutil.copy2(src, os.path.join(dst, rel))
    return dst


CONTRACT = read_contract()
ACTIONS, SUB_ACTIONS, LIMITS, RULES = (CONTRACT[k] for k in ("actions", "sub_actions", "limits", "rules"))


def check_action_names() -> None:
    """[CT3] contract.py's ActionName is exactly the actions of contract/actions.json."""
    names = list(typing.get_args(C.ActionName))
    assert len(names) == len(set(names)), names
    assert set(names) == set(ACTIONS), (sorted(set(names) ^ set(ACTIONS)))
    print(f"PASS [CT3] contract.py's ActionName is exactly the {len(ACTIONS)} actions of contract/actions.json")


def overloads(tree: ast.Module, cls: str) -> list[tuple[str, str | None]]:
    """(action, payload annotation) of each @overload __call__ in a class of contract_types.py (None: no payload parameter)."""
    node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == cls)
    out = []
    for f in node.body:
        if isinstance(f, ast.FunctionDef) and f.name == "__call__" and any(ast.unparse(d) == "overload" for d in f.decorator_list):
            ann = {a.arg: ast.unparse(a.annotation) for a in f.args.args if a.annotation}
            out.append((ann["action"], ann.get("payload")))
    return out


# How tools/context.py binds the tools' three extension calls to the generated Protocols (CT7): name -> (annotation, the
# implementation bound). Without the annotation mypy would check no payload
CONTEXT = "mcp-server/browser_manage/tools/context.py"
BINDINGS = {"ask": ("Ask[ToolContext, Failed]", "_ask"), "ask_raw": ("AskRaw[ToolContext, Reply]", "_ask_raw"),
            "reply_fields": ("ReplyFields", "_reply_fields")}


def bindings(tree: ast.Module) -> dict[str, list[tuple[str | None, str]]]:
    """Each top-level binding of a BINDINGS name in a module: (its annotation or None, what it binds)."""
    out: dict[str, list[tuple[str | None, str]]] = {n: [] for n in BINDINGS}
    for node in tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id in out and node.value:
            out[node.target.id].append((ast.unparse(node.annotation), ast.unparse(node.value)))
        elif isinstance(node, ast.Assign):
            out.update({t.id: [*out[t.id], (None, ast.unparse(node.value))] for t in node.targets
                        if isinstance(t, ast.Name) and t.id in out})
        elif isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in out:
            out[node.name].append((None, f"def {node.name}"))
    return out


def check_typed_boundary() -> None:
    """[CT7] contract_types.py's Ask and AskRaw overload every action with its payload TypedDict, ReplyFields every action whose reply has fields."""
    with open(os.path.join(ROOT, TYPES_OUT), encoding="utf-8") as f:
        tree = ast.parse(f.read())
    cap = lambda n: n[0].upper() + n[1:]
    want = [(f"Literal['{n}']", f"{cap(n)}Payload") for n in ACTIONS]
    assert overloads(tree, "Ask") == [w for w in want for _ in range(2)], overloads(tree, "Ask")
    assert overloads(tree, "AskRaw") == want, overloads(tree, "AskRaw")
    replies = [(f"Literal['{n}']", None) for n, a in ACTIONS.items() if a["reply"].get("fields")]
    assert overloads(tree, "ReplyFields") == [*replies, ("ActionName", None)], overloads(tree, "ReplyFields")
    for n in ACTIONS:
        assert T.PAYLOAD_TYPES[n] is getattr(T, f"{cap(n)}Payload"), n
        assert set(typing.get_type_hints(T.PAYLOAD_TYPES[n])) == set(ACTIONS[n]["payload"]), n
    # tools/context.py binds ask, ask_raw and reply_fields through them, once each (an unannotated rebinding checks nothing)
    with open(os.path.join(ROOT, CONTEXT), encoding="utf-8") as f:
        bound = bindings(ast.parse(f.read()))
    assert bound == {n: [b] for n, b in BINDINGS.items()}, bound
    print(f"PASS [CT7] contract_types.py's Ask/AskRaw overload all {len(ACTIONS)} actions with their payload TypedDicts, ReplyFields "
          f"the {len(replies)} with reply fields; tools/context.py binds ask, ask_raw and reply_fields through them")


# The shapes ACTIONS and RULES are typed by (the validator's, scripts/gen/lib/validate.mjs): the only TypedDicts the data
# module may define, with the `_<Name>Required` base of one that has required and optional keys. Nothing else typing
# goes there: the host imports it (CT7)
SHAPES = {"ActionSpec", "Budget", "BudgetTerm", "PerItem", "WorstCase", "ReplySpec", "Rules", "BrowserPageRule", "ColdStartRule",
          "HandleNameRule", "ProfileNameRule"}
BOUNDARY_TYPING = {"overload", "Protocol", "TypeVar"}


def data_module_problems(tree: ast.Module) -> list[str]:
    """What in the data module's syntax tree is the typed boundary's: a TypedDict that isn't a shape, overloads, Protocols, TypeVars."""
    dicts = [n.name for n in tree.body if isinstance(n, ast.ClassDef)]
    dicts += [t.id for n in tree.body if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call)
              and ast.unparse(n.value.func) == "TypedDict" for t in n.targets if isinstance(t, ast.Name)]
    allowed = SHAPES | {f"_{n}Required" for n in SHAPES}
    out = [f"defines {n}, not a shape of ACTIONS or RULES" for n in dicts if n not in allowed]
    out += [f"lacks the shape {n}" for n in sorted(SHAPES - set(dicts))]
    used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
    used |= {a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names}
    return out + [f"uses {n}" for n in sorted(used & BOUNDARY_TYPING)]


def check_server_only_types() -> None:
    """[CT7] the typed boundary is the server's alone: contract.py (what the host copies) holds only the data and its shapes."""
    # The names contract_types.py defines (a table has no __module__; what it imports from typing or contract.py does)
    own = {n for n, v in vars(T).items() if not n.startswith("__") and getattr(v, "__module__", T.__name__) == T.__name__}
    assert {"Ask", "AskRaw", "ReplyFields", "PAYLOAD_SCHEMAS", "PAYLOAD_TYPES", "REPLY_TYPES", "BUDGET_SAMPLES"} <= own, sorted(own)
    assert not own & set(vars(C)), sorted(own & set(vars(C)))
    assert os.path.dirname(os.path.join(ROOT, TYPES_OUT)) != SHARED, f"{TYPES_OUT} would be copied to the host"
    assert not os.path.exists(os.path.join(BM_SHARED, os.path.basename(TYPES_OUT))), "the host has a copy of the typed boundary"
    for rel in (PY_OUT, HOST_OUT):
        with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
            text = f.read()
        problems = data_module_problems(ast.parse(text))
        assert not problems, f"{rel}: {problems}"
    # The check bites: an extra TypedDict, a TypeVar with an overload, a Protocol
    extra = ("class ExtraPayload(TypedDict):\n    x: int\n", "T_ = TypeVar('T_')\n\n@overload\ndef f(x: int) -> int: ...\n",
             "class P(Protocol):\n    pass\n")
    assert all(data_module_problems(ast.parse(text + e)) for e in extra), "the data module check misses typing added to it"
    print(f"PASS [CT7] the typed boundary ({len(own)} names) is in {TYPES_OUT} only; contract.py and its host copy hold the data "
          f"and its {len(SHAPES)} shapes alone")


def check_tables() -> None:
    """[CT1] contract.py holds every action and sub-action with its traits as written."""
    assert_table(C, ACTIONS, "actions")
    assert_table(C, SUB_ACTIONS, "sub_actions")
    print("PASS [CT1] contract.py holds every action and sub-action with its traits as written")


def check_limits_and_rules() -> None:
    """[CT1] contract.py holds every limit and rule with its value."""
    num = numbers(LIMITS)

    def agrees(v: Any, name: str, entry: Any) -> bool:
        """The number itself, or an entry whose value (and min/max) evaluate to the contract's."""
        if same(v, num[name]) or same(v, entry):
            return True
        return isinstance(v, Mapping) and same(v.get("value"), num[name]) and all(
            k not in entry or same(v.get(k), eval_expr(entry[k], num.__getitem__)) or same(v.get(k), entry[k]) for k in ("min", "max"))

    # Every place the module holds a limit or rule agrees with the contract (a constant and its table entry alike)
    for name, entry in LIMITS.items():
        found = find_all(C, name)
        assert found and all(agrees(v, name, entry) for v in found), f"{name}: {num[name]}, contract.py has {found!r:.200}"
    for name, rule in RULES.items():
        found = find_all(C, name)
        assert found and all(same(v, rule) or (isinstance(rule, str) and getattr(v, "pattern", None) == rule) for v in found), \
            f"rule {name} not in contract.py as written (found {found!r:.200})"
    print(f"PASS [CT1] contract.py holds all {len(LIMITS)} limits and {len(RULES)} rules with their values")


def check_host_copies() -> None:
    """[CT1] native-host/bm_shared holds byte-equal copies of browser_manage/shared."""
    with open(os.path.join(ROOT, HOST_OUT), "rb") as a, open(os.path.join(ROOT, PY_OUT), "rb") as b:
        assert is_copy_of(a.read(), b.read()), f"{HOST_OUT} is not a copy of {PY_OUT}"
    # Every module the host imports from bm_shared is a copy of the server's shared/ one (runtime, wire, contract)
    copies = [n for n in os.listdir(BM_SHARED) if n.endswith(".py") and n != "__init__.py"]
    for name in copies:
        assert os.path.isfile(os.path.join(SHARED, name)), f"native-host/bm_shared/{name} has no source in browser_manage/shared/"
        with open(os.path.join(BM_SHARED, name), "rb") as a, open(os.path.join(SHARED, name), "rb") as b:
            assert is_copy_of(a.read(), b.read()), f"native-host/bm_shared/{name} is not a copy of browser_manage/shared/{name}"
    print(f"PASS [CT1] native-host/bm_shared holds copies of browser_manage/shared ({', '.join(sorted(copies))})")


def check_python39() -> None:
    """[CT1] contract.py and its host copy import alone under Python 3.9 with the same values."""
    here = probe(sys.executable, os.path.join(ROOT, PY_OUT))
    py39 = python39()
    if not py39:
        print("SKIP [CT1] contract.py under Python 3.9: none found (set PY39=/path; the py39 target has one)")
        return
    for rel in (PY_OUT, HOST_OUT):
        assert probe(py39, os.path.join(ROOT, rel)) == here, f"{rel} under {py39} gives other values than under {sys.executable}"
    print(f"PASS [CT1] contract.py and its host copy import alone under Python 3.9 ({py39}) with the same names and values")


def check_gen_all() -> None:
    """[CT1] scripts/gen/all --check passes on the checked-in tree (the py target runs it too)."""
    r = subprocess.run([os.path.join(ROOT, "scripts", "gen", "all"), "--check"], cwd=ROOT, capture_output=True, text=True)
    assert r.returncode == 0, f"scripts/gen/all --check: exit {r.returncode}\n{r.stdout}{r.stderr}"
    print("PASS [CT1] scripts/gen/all --check: every generated file is current")


def check_regenerated_value() -> None:
    """[CT1] a limit edited in contract/limits.json reaches contract.py and the host copy on regenerating."""
    node = shutil.which("node")
    assert node, "node not found (the generator is a node script)"
    used = json.dumps(ACTIONS) + json.dumps(SUB_ACTIONS)
    in_bu = ("PENDING_TTL", "MAX_TIMEOUT", "WAIT_SLICE", "WAIT_MAX", "CDP", "LOAD_WAIT", "DOWNLOAD_MAX", "UPLOAD_FALLBACK_MAX",
             "MAX_FROM_EXTENSION", "MAX_TO_EXTENSION", "DEFAULT", "ACTION", "SHOT")
    used += json.dumps([[value_of(e), e.get("min"), e.get("max")] for e in LIMITS.values() if isinstance(e, dict)])
    name = next(n for n, e in LIMITS.items() if isinstance(value_of(e), int) and n not in used and not n.startswith(in_bu))
    work = copy_checkout()
    try:
        path = os.path.join(work, FILES["limits"][0])
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        entry = table_of(doc, "limits")[name]
        new = value_of(entry) + 1
        if isinstance(entry, dict):
            entry["value"] = new
            if isinstance(entry.get("max"), (int, float)) and entry["max"] < new:
                entry["max"] = new
        else:
            table_of(doc, "limits")[name] = new
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=2)
        r = subprocess.run([node, os.path.join(work, "scripts", "gen", "contract.mjs")], cwd=work, capture_output=True, text=True)
        assert r.returncode == 0, f"generator: exit {r.returncode}\n{r.stdout}{r.stderr}"
        for rel in (PY_OUT, HOST_OUT):
            got = probe(sys.executable, os.path.join(work, rel), name)["found"][name]
            assert got == new, f"regenerated {rel}: {name} = {got}, the contract says {new}"
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print(f"PASS [CT1] a limit edited in contract/limits.json ({name}) reaches contract.py and the host copy on regenerating")


def check_inequalities() -> None:
    """BU2–BU5 on the generated Python constants (what the server and host import), not the JSON."""
    gen = {name: v for name in LIMITS for v in find_all(C, name)[:1]}  # the first place: check_limits_and_rules makes all agree
    values = {k: v.get("value") if isinstance(v, Mapping) else v for k, v in gen.items()}
    assert all(isinstance(v, (int, float)) for v in values.values()), {k: v for k, v in values.items() if not isinstance(v, (int, float))}
    assert lim(values, "PENDING_TTL_S") > lim(values, "MAX_TIMEOUT_S")
    print("PASS [BU2] contract.py: the host's PENDING_TTL_S outlasts MAX_TIMEOUT_S")
    slice_wait = lim(values, "WAIT_SLICE_MS") / 1000 + lim(values, "CDP_S") + 2 + lim(values, "LOAD_WAIT_S")
    assert slice_wait <= lim(values, "MAX_TIMEOUT_S") and lim(values, "WAIT_SLICE_MS") <= lim(values, "WAIT_MAX_MS"), slice_wait
    print("PASS [BU3] contract.py: a wait_for slice's IPC wait fits MAX_TIMEOUT_S and the slice fits WAIT_MAX_MS")
    assert -(-lim(values, "DOWNLOAD_MAX") // 3) * 4 + ENVELOPE_BYTES <= lim(values, "MAX_FROM_EXTENSION")
    print("PASS [BU4] contract.py: a download's base64 + 64 KiB fits MAX_FROM_EXTENSION")
    assert -(-lim(values, "UPLOAD_FALLBACK_MAX") // 3) * 4 + ENVELOPE_BYTES <= lim(values, "MAX_TO_EXTENSION")
    print("PASS [BU5] contract.py: an upload fallback's base64 + 64 KiB fits MAX_TO_EXTENSION")


def check_rules() -> None:
    """[CT2] rules.failureFields holds every failure field §3.1 names, and not error."""
    fields = RULES.get("failureFields")
    assert isinstance(fields, list) and all(isinstance(f, str) for f in fields), fields
    missing = [f for f in FAILURE_FIELDS if f not in fields]
    assert not missing, f"rules.failureFields lacks {missing}"
    assert "error" not in fields, "error is the failure's message, not a field"
    print(f"PASS [CT2] rules.failureFields holds every failure field §3.1 names ({len(fields)} in all), and not error")


def check_reply() -> None:
    """core/reply: Ok and ExtFailure hold what they are given; Reply is exactly Ok | ExtFailure."""
    ok = reply.Ok({"error": "x"})
    assert ok.value == {"error": "x"}, "Ok keeps the value as given (a success carrying an error key is still an Ok)"
    f = reply.ExtFailure("boom", {"retryable": True})
    assert (f.message, f.fields) == ("boom", {"retryable": True})
    assert not isinstance(ok, reply.ExtFailure) and not isinstance(f, reply.Ok)
    assert set(typing.get_args(reply.Reply)) == {reply.Ok, reply.ExtFailure}, typing.get_args(reply.Reply)
    print("PASS core/reply: Ok(value) and ExtFailure(message, fields) hold what they are given; Reply is exactly Ok | ExtFailure")


def call_shape(fn: Any) -> list[tuple[str, Any]]:
    """(name, kind) of a method's parameters after self."""
    return [(p.name, p.kind) for p in list(inspect.signature(fn).parameters.values())[1:]]


def check_port() -> None:
    """core/reply: ExtensionPort is a Protocol with call(action, payload, *, profile, extra_s) and profiles(); FakeExtension matches."""
    port = reply.ExtensionPort
    assert typing.Protocol in getattr(port, "__mro__", ()) or getattr(port, "_is_protocol", False), "ExtensionPort is not a Protocol"
    kw, pos = inspect.Parameter.KEYWORD_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD
    assert call_shape(port.call) == [("action", pos), ("payload", pos), ("profile", kw), ("extra_s", kw)], call_shape(port.call)
    assert call_shape(port.profiles) == [], call_shape(port.profiles)
    fake = fakes.FakeExtension
    assert [n for n, _ in call_shape(fake.call)][:4] == ["action", "payload", "profile", "extra_s"], call_shape(fake.call)
    assert dict(call_shape(fake.call))["profile"] == kw and dict(call_shape(fake.call))["extra_s"] == kw, call_shape(fake.call)
    assert callable(getattr(fake, "profiles", None)), "FakeExtension has no profiles()"
    print("PASS core/reply: ExtensionPort is a Protocol with call(action, payload, *, profile, extra_s) and profiles(); "
          "tests/fakes.FakeExtension has the same methods")


def check_fake_clock() -> None:
    """tests/fakes.FakeClock: sleep(s) moves time() and monotonic() by exactly s, nothing else."""
    clock = fakes.FakeClock()
    t0, m0 = clock.time(), clock.monotonic()
    clock.sleep(30)
    assert (clock.time() - t0, clock.monotonic() - m0) == (30, 30), (clock.time() - t0, clock.monotonic() - m0)
    print("PASS tests/fakes.FakeClock: sleep(30) moves time() and monotonic() by exactly 30 s")


def check_fake_extension() -> None:
    """[CT4] tests/fakes.FakeExtension refuses an undeclared or mistyped payload key, serves replies per action, records waits."""
    fake = fakes.FakeExtension()
    # An action whose one required payload key is tabId (an int)
    action = next(a for a, t in ACTIONS.items() if [k for k, ty in t["payload"].items() if not ty.endswith("?")] == ["tabId"])
    fake.script(action, {"ok": 1}, {"error": "boom", "gone": True})
    for bad in ({"tabId": 1, "noSuchKey": 1}, {"tabId": "1"}, {}):
        try:
            fake.call(action, bad, profile="p", extra_s=0)
        except fakes.PayloadError:
            continue
        raise AssertionError(f"FakeExtension took {action} {bad}")
    first, second, third = (fake.call(action, {"tabId": 1}, profile="p", extra_s=0) for _ in range(3))
    assert isinstance(first, reply.Ok) and first.value == {"ok": 1}, first
    assert isinstance(second, reply.ExtFailure) and second.fields.get("gone") is True, second
    assert isinstance(third, reply.ExtFailure), "the last scripted reply repeats"
    recorded = [(c.action, c.payload, c.wait_s) for c in fake.calls]
    assert [(a, p) for a, p, _ in recorded] == [(action, {"tabId": 1})] * 3, recorded
    cap = numbers(LIMITS)[typing.cast(str, limit_key(LIMITS, "MAX_TIMEOUT_S"))]
    assert all(isinstance(w, (int, float)) and 0 < w <= cap for _, _, w in recorded), recorded
    other = next(a for a in ACTIONS if a != action)
    try:
        fake.call(other, {}, profile="p", extra_s=0)
    except LookupError:
        pass
    else:
        raise AssertionError(f"FakeExtension answered {other}, which nothing scripted")
    print(f"PASS [CT4] tests/fakes.FakeExtension refuses undeclared, mistyped and missing payload keys ({action}), serves "
          "scripted replies per action (the last repeating, a dict with error as ExtFailure), records (action, payload, wait_s)")


def main() -> None:
    failed = []
    for check in (check_action_names, check_typed_boundary, check_server_only_types, check_tables, check_limits_and_rules, check_host_copies, check_python39, check_gen_all,
                  check_regenerated_value, check_inequalities, check_rules, check_reply, check_port,
                  check_fake_clock, check_fake_extension):
        try:
            check()
        except Exception:
            failed.append(check.__name__)
            print(f"FAIL {check.__name__}\n{traceback.format_exc()}")
    assert not failed, f"failed: {failed}"


if __name__ == "__main__":
    main()
