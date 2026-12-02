"""Small helpers for talking to PostgREST sanely."""
from typing import Any, Callable, Iterable, Iterator, TypeVar

T = TypeVar("T")


def chunks(items: Iterable[T], size: int = 100) -> Iterator[list[T]]:
    batch: list[T] = []
    for item in items:
        batch.append(item)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch


def escape_like(value: str) -> str:
    """Make a string match itself, literally, inside LIKE / ILIKE.

    ``%`` and ``_`` are wildcards, so an ``ilike("email", user_input)`` that
    is meant as a case-insensitive EQUALS matches other people's rows when
    the input contains one (``_____@x.com`` matches every 5-letter address).
    A backslash escapes the next character in PostgreSQL's LIKE.
    """
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def fetch_all(make_query: Callable[[], Any], page_size: int = 1000, max_pages: int = 500) -> list[dict]:
    """Every row a query matches, however many there are.

    PostgREST silently truncates a response at its "Max rows" setting (1,000
    by default on Supabase) -- ``.limit(20000)`` does not override it, it just
    returns 1,000 rows with no error. Any query whose result can exceed that
    must page. ``make_query`` must return a FRESH builder each call, with
    filters AND a stable ``.order()``, because the pages are taken with
    ``.range()``.
    """
    rows: list[dict] = []
    for page in range(max_pages):
        start = page * page_size
        batch = make_query().range(start, start + page_size - 1).execute().data or []
        rows.extend(batch)
        if len(batch) < page_size:
            return rows
    raise RuntimeError(f"fetch_all gave up after {max_pages * page_size} rows")


def fetch_in(run: Callable[[list], list[dict]], ids: Iterable[str], size: int = 100) -> list[dict]:
    """Run ``run(id_chunk)`` over chunks of ``ids`` and concatenate the rows.

    PostgREST receives ``in_()`` as part of the URL. A few hundred UUIDs
    already exceed what proxies in front of it will accept (the request
    comes back as an opaque 4xx), so large id lists must be chunked.
    """
    unique = list(dict.fromkeys(ids))
    rows: list[dict] = []
    for batch in chunks(unique, size):
        rows.extend(run(batch) or [])
    return rows
