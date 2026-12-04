"""Every migration parses as Postgres SQL, PL/pgSQL bodies included.

Uses libpg_query (via pglast), the real Postgres parser. It checks syntax,
not semantics: no tables exist here. Skipped where pglast is not installed.
"""
import re
from pathlib import Path

import pytest

pglast = pytest.importorskip("pglast")

MIGRATIONS = sorted((Path(__file__).parents[2] / "supabase" / "migrations").glob("*.sql"))
DO_BLOCK = re.compile(r"\bDO\s+(\$\w*\$)(.*?)\1", re.S | re.I)


@pytest.mark.parametrize("path", MIGRATIONS, ids=lambda p: p.name)
def test_migration_parses(path):
    sql = path.read_text(encoding="utf-8")
    pglast.parser.parse_sql(sql)
    # DO bodies are opaque strings to the SQL parser; parse them as PL/pgSQL.
    for _, body in DO_BLOCK.findall(sql):
        pglast.parse_plpgsql(f"CREATE FUNCTION _check() RETURNS void LANGUAGE plpgsql AS $_$ {body} $_$;")


@pytest.mark.parametrize("path", MIGRATIONS, ids=lambda p: p.name)
def test_new_migrations_are_rerunnable(path):
    """0009 onward must be safe to apply twice."""
    if int(path.name[:4]) < 9:
        pytest.skip("pre-existing migration")
    sql = re.sub(r"--[^\n]*", "", path.read_text(encoding="utf-8"))
    for stmt in re.findall(r"\bCREATE\s+(?:UNIQUE\s+)?(?:INDEX|TABLE|EXTENSION)\b[^;]*", sql, re.I):
        assert re.search(r"IF NOT EXISTS", stmt, re.I), stmt[:80]
    for stmt in re.findall(r"\bCREATE\s+FUNCTION\b", sql, re.I):
        pytest.fail("use CREATE OR REPLACE FUNCTION")
