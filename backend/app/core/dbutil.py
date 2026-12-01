"""Small helpers for talking to PostgREST sanely."""
from typing import Callable, Iterable, Iterator, TypeVar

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
