"""Keyset (cursor) pagination over a (sort column, id) pair.

Offset pagination re-reads and discards every skipped row, and shifts
under concurrent inserts so a page can repeat or drop an item. A cursor
names the last row seen; the next page starts strictly after it. The
`id` tiebreaker makes the order total, so rows sharing a timestamp are
never skipped.
"""
import base64
import json

from fastapi import HTTPException


def encode_cursor(row: dict, column: str) -> str:
    raw = json.dumps([row.get(column), row.get("id")], separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def decode_cursor(cursor: str | None) -> tuple | None:
    if not cursor:
        return None
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        value, row_id = json.loads(base64.urlsafe_b64decode(padded.encode()).decode())
        return value, row_id
    except Exception:
        raise HTTPException(status_code=422, detail="Invalid cursor.")


def after(query, column: str, cursor: str | None, desc: bool = False):
    """Restrict `query` to rows after the cursor in (column, id) order."""
    decoded = decode_cursor(cursor)
    if not decoded:
        return query
    value, row_id = decoded
    op = "lt" if desc else "gt"
    if value is None:
        return query.gt("id", row_id) if not desc else query.lt("id", row_id)
    return query.or_(f'{column}.{op}."{value}",and({column}.eq."{value}",id.{op}.{row_id})')


def page(rows: list[dict], limit: int, column: str) -> dict:
    """Trim a limit+1 fetch to `limit` and say whether there is more."""
    has_more = len(rows) > limit
    rows = rows[:limit]
    return {
        "items": rows,
        "next_cursor": encode_cursor(rows[-1], column) if has_more and rows else None,
    }
