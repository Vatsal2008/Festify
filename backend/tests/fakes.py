"""An in-memory stand-in for the Supabase client.

It implements the slice of the PostgREST query builder this codebase uses
(select / insert / update / delete, eq-in-like-ilike-is-or filters, order,
limit, count) plus rpc() and storage, and it counts round trips so tests
can assert "this endpoint makes N queries", which is how the N+1 fixes are
proven and kept fixed.

It is a fake, not a database: it does not enforce constraints or fire
triggers. Tests that depend on a trigger-maintained column (hype_count,
effective_end) seed that column directly.
"""
import re
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace


def _now():
    return datetime.now(timezone.utc).isoformat()


def _split_top_level(expr: str) -> list[str]:
    """Split on commas that are not inside parentheses."""
    parts, depth, current = [], 0, ""
    for ch in expr:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append(current)
            current = ""
        else:
            current += ch
    if current:
        parts.append(current)
    return parts


def _cmp_value(row_value, raw: str):
    """Coerce the filter's text operand to the type of the row's value."""
    if isinstance(row_value, bool):
        return raw.lower() == "true"
    if isinstance(row_value, int) and not isinstance(row_value, bool):
        try:
            return int(raw)
        except ValueError:
            return float(raw)
    if isinstance(row_value, float):
        return float(raw)
    return raw


def _like_to_regex(pattern: str, ignore_case: bool):
    """SQL LIKE: % and _ are wildcards, backslash escapes the next character."""
    out, i = "", 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "\\" and i + 1 < len(pattern):
            out += re.escape(pattern[i + 1])
            i += 2
            continue
        out += ".*" if ch == "%" else "." if ch == "_" else re.escape(ch)
        i += 1
    return re.compile("^" + out + "$", re.IGNORECASE if ignore_case else 0)


def _match_atom(row: dict, atom: str) -> bool:
    """One `col.op.value` term from an or_() expression."""
    if atom.startswith("and(") and atom.endswith(")"):
        return all(_match_atom(row, a) for a in _split_top_level(atom[4:-1]))
    col, op, value = atom.split(".", 2)
    rv = row.get(col)
    if op == "is":
        return (rv is None) if value == "null" else (rv == (value == "true"))
    if rv is None:
        return False
    if op in ("ilike", "like"):
        return bool(_like_to_regex(value, op == "ilike").match(str(rv)))
    operand = _cmp_value(rv, value)
    return {
        "eq": rv == operand,
        "neq": rv != operand,
        "gt": rv > operand,
        "gte": rv >= operand,
        "lt": rv < operand,
        "lte": rv <= operand,
    }[op]


class FakeQuery:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self._op = "select"
        self._payload = None
        self._filters = []
        self._orders = []
        self._limit = None
        self._count = None
        self._columns = "*"

    # --- operation ---------------------------------------------------------
    def select(self, columns="*", count=None):
        self._op, self._columns, self._count = "select", columns, count
        return self

    def insert(self, rows):
        self._op, self._payload = "insert", rows
        return self

    def update(self, patch):
        self._op, self._payload = "update", patch
        return self

    def delete(self):
        self._op = "delete"
        return self

    def upsert(self, rows, on_conflict=None):
        self._op, self._payload = "upsert", (rows, on_conflict)
        return self

    # --- filters -----------------------------------------------------------
    def _add(self, fn):
        self._filters.append(fn)
        return self

    def eq(self, col, value):
        return self._add(lambda r: r.get(col) == value)

    def neq(self, col, value):
        return self._add(lambda r: r.get(col) != value)

    def in_(self, col, values):
        values = list(values)
        return self._add(lambda r: r.get(col) in values)

    def gt(self, col, value):
        return self._add(lambda r: r.get(col) is not None and r[col] > value)

    def gte(self, col, value):
        return self._add(lambda r: r.get(col) is not None and r[col] >= value)

    def lt(self, col, value):
        return self._add(lambda r: r.get(col) is not None and r[col] < value)

    def lte(self, col, value):
        return self._add(lambda r: r.get(col) is not None and r[col] <= value)

    def like(self, col, pattern):
        rx = _like_to_regex(pattern, False)
        return self._add(lambda r: r.get(col) is not None and bool(rx.match(str(r[col]))))

    def ilike(self, col, pattern):
        rx = _like_to_regex(pattern, True)
        return self._add(lambda r: r.get(col) is not None and bool(rx.match(str(r[col]))))

    def is_(self, col, value):
        want_null = value in (None, "null")
        return self._add(lambda r: (r.get(col) is None) == want_null)

    def or_(self, expression):
        atoms = _split_top_level(expression)
        return self._add(lambda r: any(_match_atom(r, a) for a in atoms))

    # --- shaping -----------------------------------------------------------
    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._limit = end - start + 1
        self._offset = start
        return self

    # --- run ---------------------------------------------------------------
    def _matching(self):
        rows = self.db.tables.setdefault(self.table, [])
        return [r for r in rows if all(f(r) for f in self._filters)]

    def _project(self, row):
        if self._columns in ("*", None):
            return dict(row)
        cols = [c.strip() for c in self._columns.split(",")]
        return {c: row.get(c) for c in cols if c and "(" not in c}

    def execute(self):
        self.db.calls.append((self.table, self._op))
        rows = self.db.tables.setdefault(self.table, [])

        if self._op == "insert":
            payload = self._payload if isinstance(self._payload, list) else [self._payload]
            out = []
            for item in payload:
                row = dict(item)
                row.setdefault("id", str(uuid.uuid4()))
                row.setdefault("created_at", _now())
                for key, default in self.db.defaults.get(self.table, {}).items():
                    row.setdefault(key, default)
                self.db.check_unique(self.table, row)
                rows.append(row)
                out.append(dict(row))
            return SimpleNamespace(data=out, count=None)

        if self._op == "upsert":
            payload, on_conflict = self._payload
            payload = payload if isinstance(payload, list) else [payload]
            out = []
            for item in payload:
                existing = next(
                    (r for r in rows if on_conflict and r.get(on_conflict) == item.get(on_conflict)),
                    None,
                )
                if existing:
                    existing.update(item)
                    out.append(dict(existing))
                else:
                    row = dict(item)
                    row.setdefault("id", str(uuid.uuid4()))
                    rows.append(row)
                    out.append(dict(row))
            return SimpleNamespace(data=out, count=None)

        matched = self._matching()

        if self._op == "update":
            for r in matched:
                r.update(self._payload)
            return SimpleNamespace(data=[dict(r) for r in matched], count=None)

        if self._op == "delete":
            for r in matched:
                rows.remove(r)
            return SimpleNamespace(data=[dict(r) for r in matched], count=None)

        # select
        for col, desc in reversed(self._orders):
            matched.sort(key=lambda r, c=col: (r.get(c) is None, r.get(c)), reverse=desc)
        total = len(matched)
        offset = getattr(self, "_offset", 0)
        if offset:
            matched = matched[offset:]
        if self._limit is not None:
            matched = matched[: self._limit]
        # PostgREST's "Max rows" (1,000 by default on Supabase) truncates a
        # response silently, whatever .limit() asked for. Tests that care set
        # db.max_rows = 1000 to get that behaviour.
        if self.db.max_rows is not None:
            matched = matched[: self.db.max_rows]
        self.db.rows_read += len(matched)
        return SimpleNamespace(
            data=[self._project(r) for r in matched],
            count=total if self._count else None,
        )


class FakeBucket:
    def __init__(self, store, bucket):
        self.store, self.bucket = store, bucket

    def get_public_url(self, path):
        return f"https://storage.test/{self.bucket}/{path}"

    def upload(self, path, data, file_options=None):
        self.store.setdefault(self.bucket, {})[path] = data

    def remove(self, paths):
        removed = []
        for p in paths:
            if self.store.get(self.bucket, {}).pop(p, None) is not None:
                removed.append({"name": p})
        return removed

    def list(self, folder=""):
        return [
            {"name": p.split("/")[-1]}
            for p in self.store.get(self.bucket, {})
            if p.startswith(folder)
        ]


class FakeStorage:
    def __init__(self, store):
        self.store = store

    def from_(self, bucket):
        return FakeBucket(self.store, bucket)


class FakeRpc:
    def __init__(self, db, fn, params):
        self.db, self.fn, self.params = db, fn, params

    def execute(self):
        data = self.fn(**self.params)
        self.db.rows_read += len(data) if hasattr(data, "__len__") else 1
        return SimpleNamespace(data=data, count=None)


class FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.defaults: dict[str, dict] = {}
        self.unique: dict[str, list[tuple]] = {}
        self.calls: list[tuple] = []
        self.rows_read = 0  # rows the "database" sent back, i.e. payload volume
        self.max_rows: int | None = None  # emulate PostgREST's response cap
        self.rpcs: dict[str, callable] = {}
        self.files: dict[str, dict] = {}
        self.storage = FakeStorage(self.files)

    # --- fixtures helpers ----------------------------------------------------
    def seed(self, table, *rows):
        bucket = self.tables.setdefault(table, [])
        for row in rows:
            row = dict(row)
            row.setdefault("id", str(uuid.uuid4()))
            bucket.append(row)
        return [dict(r) for r in bucket[-len(rows):]]

    def rows(self, table):
        return self.tables.get(table, [])

    def check_unique(self, table, row):
        for cols in self.unique.get(table, []):
            key = tuple(row.get(c) for c in cols)
            if any(v is None for v in key):
                continue
            for existing in self.tables.get(table, []):
                if tuple(existing.get(c) for c in cols) == key:
                    raise ValueError(f"duplicate key on {table}{cols}")

    # --- client surface ------------------------------------------------------
    def table(self, name):
        return FakeQuery(self, name)

    def rpc(self, name, params=None):
        self.calls.append((name, "rpc"))
        if name not in self.rpcs:
            raise RuntimeError(f"function {name} does not exist")
        return FakeRpc(self, self.rpcs[name], params or {})

    @property
    def round_trips(self) -> int:
        return len(self.calls)

    def reset_calls(self):
        self.calls.clear()
        self.rows_read = 0
