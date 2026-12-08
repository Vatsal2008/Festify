"""Test doubles for Supabase and Upstash, and a client fixture.

Nothing here talks to a network. The fake Supabase implements the subset
of the PostgREST query builder this codebase uses, over in-memory lists,
so routes run unmodified against it.
"""
import fnmatch
import os
import sys
import time
import uuid
from copy import deepcopy
from datetime import datetime, timedelta, timezone

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("JWT_SECRET", "test-secret-not-for-production-0123456789")

# Import every router now, so the fixtures below can patch the names each
# module imported for itself.
import app.main  # noqa: E402,F401


# ── fake Supabase ─────────────────────────────────────────────────

class _Result:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


def _cmp_value(v):
    if isinstance(v, str):
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00"))
        except ValueError:
            return v
    return v


class _Query:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.filters = []
        self.op = "select"
        self.payload = None
        self.want_count = False
        self.order_by = []
        self._limit = None
        self._range = None
        self.on_conflict = None
        self.ignore_duplicates = False

    # builders
    def select(self, cols="*", count=None, **_):
        self.op = self.op if self.op != "select" else "select"
        self.want_count = count == "exact"
        return self

    def insert(self, payload, **_):
        self.op, self.payload = "insert", payload
        return self

    def upsert(self, payload, on_conflict=None, ignore_duplicates=False, **_):
        self.op, self.payload = "upsert", payload
        self.on_conflict = on_conflict
        self.ignore_duplicates = ignore_duplicates
        return self

    def update(self, payload, count=None, **_):
        self.want_count = count == "exact"
        self.op, self.payload = "update", payload
        return self

    def delete(self, count=None, **_):
        self.want_count = count == "exact"
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def neq(self, col, val):
        self.filters.append(lambda r: r.get(col) != val)
        return self

    def in_(self, col, vals):
        vals = list(vals)
        self.filters.append(lambda r: r.get(col) in vals)
        return self

    def is_(self, col, val):
        target = None if val in (None, "null") else val
        self.filters.append(lambda r: r.get(col) is target)
        return self

    def not_is(self, col, val):
        self.filters.append(lambda r: r.get(col) is not None)
        return self

    def ilike(self, col, pattern):
        pat = pattern.lower().replace("%", "*")
        self.filters.append(lambda r: fnmatch.fnmatch(str(r.get(col) or "").lower(), pat))
        return self

    def _cmp(self, col, val, fn):
        def check(r):
            if r.get(col) is None:
                return False
            return fn(_cmp_value(r.get(col)), _cmp_value(val))
        self.filters.append(check)
        return self

    def gte(self, col, val):
        return self._cmp(col, val, lambda a, b: a >= b)

    def gt(self, col, val):
        return self._cmp(col, val, lambda a, b: a > b)

    def lte(self, col, val):
        return self._cmp(col, val, lambda a, b: a <= b)

    def lt(self, col, val):
        return self._cmp(col, val, lambda a, b: a < b)

    def or_(self, expr):
        # Supports "a.op.v,b.op.v" with ilike/eq/gte/is.null, and and(...)
        clauses = _split_top(expr)
        checks = [_parse_clause(c) for c in clauses]
        self.filters.append(lambda r: any(chk(r) for chk in checks))
        return self

    def order(self, col, desc=False, **_):
        self.order_by.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def single(self):
        return self

    def _rows(self):
        return self.db.tables.setdefault(self.table, [])

    def _match(self):
        return [r for r in self._rows() if all(f(r) for f in self.filters)]

    def execute(self):
        self.db.calls.append((self.table, self.op))
        fail = self.db.fail_tables.get(self.table)
        if fail is True or fail == self.op:  # True: every op; or one op name
            raise RuntimeError(f"forced failure on {self.table}")
        if self.op == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            out = []
            for item in items:
                row = {"id": str(uuid.uuid4()), "created_at": datetime.now(timezone.utc).isoformat(), **deepcopy(item)}
                self.db.check_unique(self.table, row)
                self._rows().append(row)
                out.append(deepcopy(row))
            return _Result(out)
        if self.op == "upsert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            keys = [k.strip() for k in (self.on_conflict or "id").split(",")]
            out = []
            for item in items:
                existing = next(
                    (r for r in self._rows() if all(r.get(k) == item.get(k) for k in keys)), None
                )
                if existing:
                    if not self.ignore_duplicates:
                        existing.update(deepcopy(item))
                        out.append(deepcopy(existing))
                    continue
                row = {"id": str(uuid.uuid4()), "created_at": datetime.now(timezone.utc).isoformat(), **deepcopy(item)}
                self._rows().append(row)
                out.append(deepcopy(row))
            return _Result(out)
        if self.op == "update":
            rows = self._match()
            for r in rows:
                r.update(deepcopy(self.payload))
            return _Result([deepcopy(r) for r in rows], len(rows) if self.want_count else None)
        if self.op == "delete":
            rows = self._match()
            self.db.tables[self.table] = [r for r in self._rows() if r not in rows]
            return _Result([deepcopy(r) for r in rows], len(rows) if self.want_count else None)

        rows = self._match()
        count = len(rows)
        for col, desc in reversed(self.order_by):
            rows.sort(key=lambda r: (r.get(col) is None, _cmp_value(r.get(col)) if r.get(col) is not None else 0), reverse=desc)
        if self._range:
            rows = rows[self._range[0]: self._range[1] + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return _Result([deepcopy(r) for r in rows], count if self.want_count else None)


def _split_top(expr):
    parts, depth, cur = [], 0, ""
    for ch in expr:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    if cur:
        parts.append(cur)
    return parts


def _parse_clause(clause):
    clause = clause.strip()
    if clause.startswith("and(") and clause.endswith(")"):
        subs = [_parse_clause(c) for c in _split_top(clause[4:-1])]
        return lambda r: all(s(r) for s in subs)
    col, op, val = clause.split(".", 2)
    if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
        val = val[1:-1]
    if op == "ilike":
        pat = val.lower().replace("%", "*").replace("*", "*")
        return lambda r: fnmatch.fnmatch(str(r.get(col) or "").lower(), pat)
    if op == "eq":
        return lambda r: str(r.get(col)) == val
    if op == "neq":
        return lambda r: str(r.get(col)) != val
    if op == "is" and val == "null":
        return lambda r: r.get(col) is None
    if op in ("gte", "gt", "lte", "lt"):
        import operator
        fn = {"gte": operator.ge, "gt": operator.gt, "lte": operator.le, "lt": operator.lt}[op]
        return lambda r: r.get(col) is not None and fn(_cmp_value(r.get(col)), _cmp_value(val))
    raise NotImplementedError(clause)


class _Bucket:
    def __init__(self, db, name):
        self.db, self.name = db, name

    def get_public_url(self, path):
        return f"https://storage.test/{self.name}/{path}"

    def remove(self, paths):
        self.db.removed_objects.extend(paths)
        return [{"name": p} for p in paths]

    def list(self, *a, **k):
        return []


class _Storage:
    def __init__(self, db):
        self.db = db

    def from_(self, name):
        return _Bucket(self.db, name)

    def list_buckets(self):
        return [type("B", (), {"name": n})() for n in self.db.buckets]

    def get_bucket(self, name):
        if name not in self.db.buckets:
            raise RuntimeError("bucket not found")
        return type("B", (), {"name": name})()


class _Rpc:
    def __init__(self, db, name, params):
        self.db, self.name, self.params = db, name, params

    def execute(self):
        fn = self.db.rpcs.get(self.name)
        if fn is None:
            raise RuntimeError(f"function {self.name} does not exist")
        return _Result(fn(self.db, self.params or {}))


class FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.unique: dict[str, list[tuple]] = {"ticket_scans": [("ticket_id", "day_number")]}
        self.rpcs = {}
        self.calls = []
        self.fail_tables = {}
        self.buckets = {"event-media"}
        self.removed_objects = []
        self.storage = _Storage(self)

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params=None):
        return _Rpc(self, name, params)

    def check_unique(self, table, row):
        from postgrest.exceptions import APIError

        for cols in self.unique.get(table, []):
            if any(row.get(c) is None for c in cols):
                continue
            for r in self.tables.get(table, []):
                if all(r.get(c) == row.get(c) for c in cols):
                    raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint"})

    def add(self, table, **row):
        row.setdefault("id", str(uuid.uuid4()))
        row.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        self.tables.setdefault(table, []).append(row)
        return row


# ── fake Upstash ──────────────────────────────────────────────────

class FakeRedis:
    def __init__(self):
        self.store = {}
        self.expiry = {}
        self.commands = []

    def _alive(self, key):
        exp = self.expiry.get(key)
        if exp is not None and exp <= time.time():
            self.store.pop(key, None)
            self.expiry.pop(key, None)
        return key in self.store

    def command(self, *args):
        args = [str(a) for a in args]
        self.commands.append(args)
        op = args[0].upper()
        if op == "PING":
            return "PONG"
        if op == "SET":
            key, value = args[1], args[2]
            rest = [a.upper() for a in args[3:]]
            if "NX" in rest and self._alive(key):
                return None
            self.store[key] = value
            self.expiry.pop(key, None)
            if "EX" in rest:
                self.expiry[key] = time.time() + int(args[3 + rest.index("EX") + 1])
            return "OK"
        if op == "GET":
            return self.store.get(args[1]) if self._alive(args[1]) else None
        if op == "DEL":
            n = 0
            for k in args[1:]:
                if self._alive(k):
                    n += 1
                self.store.pop(k, None)
                self.expiry.pop(k, None)
            return n
        if op == "INCR":
            cur = int(self.store.get(args[1], 0)) if self._alive(args[1]) else 0
            self.store[args[1]] = str(cur + 1)
            return cur + 1
        if op == "EXPIRE":
            if self._alive(args[1]):
                self.expiry[args[1]] = time.time() + int(args[2])
                return 1
            return 0
        if op == "TTL":
            if not self._alive(args[1]):
                return -2
            exp = self.expiry.get(args[1])
            return -1 if exp is None else max(0, int(exp - time.time()))
        if op == "SCAN":
            # One pass returns everything; cursor "0" ends the walk.
            pattern = args[args.index("MATCH") + 1] if "MATCH" in args else "*"
            return ["0", [k for k in list(self.store) if self._alive(k) and fnmatch.fnmatch(k, pattern)]]
        if op == "KEYS":
            return [k for k in list(self.store) if self._alive(k) and fnmatch.fnmatch(k, args[1])]
        raise NotImplementedError(op)


# ── fixtures ──────────────────────────────────────────────────────

@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    import app.core.supabase_client as sc

    monkeypatch.setattr(sc, "get_supabase", lambda: fake)
    # Every module that did `from app.core.supabase_client import get_supabase`
    # holds its own reference, so patch those too.
    for name, module in list(sys.modules.items()):
        if name.startswith("app.") and hasattr(module, "get_supabase"):
            monkeypatch.setattr(module, "get_supabase", lambda: fake)
    return fake


@pytest.fixture
def redis(monkeypatch):
    fake = FakeRedis()
    import app.core.redis_client as rc

    monkeypatch.setattr(rc, "command", fake.command)
    return fake


@pytest.fixture
def no_email(monkeypatch):
    """Capture sends instead of making them."""
    sent = []

    def fake_send(to, subject, body):
        sent.append({"to": to, "subject": subject, "body": body})
        return "test"

    for name, module in list(sys.modules.items()):
        if name.startswith("app.") and hasattr(module, "send_email"):
            monkeypatch.setattr(module, "send_email", fake_send)
    return sent


@pytest.fixture
def app_client(db, redis, no_email):
    from fastapi.testclient import TestClient

    from app.main import app

    return TestClient(app)


def make_token(user_id: str, **claims) -> str:
    from jose import jwt

    from app.core.config import settings

    payload = {"sub": user_id, "exp": datetime.now(timezone.utc) + timedelta(hours=1), **claims}
    return jwt.encode(payload, settings.jwt_secret, algorithm="HS256")


def auth(user_id: str, **claims) -> dict:
    return {"Authorization": f"Bearer {make_token(user_id, **claims)}"}
