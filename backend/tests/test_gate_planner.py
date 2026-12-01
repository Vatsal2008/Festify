"""Scan reconciliation rules, tested without any database.

The same ticket scanned at two gates is the case that matters: whichever
device syncs first, the scan with the earliest timestamp must win and the
other must be flagged -- and the verdict must not depend on arrival order.
"""
from datetime import datetime, timedelta, timezone
from itertools import permutations

import pytest

from app.services.gate import IncomingScan, plan_scans

EVENT = "e1"
T0 = datetime(2026, 3, 1, 18, 0, tzinfo=timezone.utc)
END = T0 + timedelta(hours=5)


def t(minutes: float) -> datetime:
    return T0 + timedelta(minutes=minutes)


def ticket(tid="t1", status="issued", tier="tier1", event=EVENT):
    return {"id": tid, "event_id": event, "status": status, "ticket_tier_id": tier}


def scan(cid, minutes, *, ticket_id="t1", gate="North", day=1, **kw):
    return IncomingScan(client_scan_id=cid, scanned_at=t(minutes), day_number=day,
                        ticket_id=ticket_id, gate_label=gate, **kw)


def plan(incoming, *, tickets=None, existing=None, days=1):
    return plan_scans(
        incoming, event_id=EVENT, event_end_at=END,
        tickets=tickets if tickets is not None else {"t1": ticket()},
        valid_days={"tier1": days}, existing=existing or {},
    )


def results(p):
    return {o.client_scan_id: o.result for o in p.outcomes}


# --------------------------------------------------------------------------
def test_single_scan_is_accepted_and_marks_the_ticket_scanned():
    p = plan([scan("a", 5)])
    assert results(p) == {"a": "accepted"}
    assert len(p.new_scans) == 1 and p.new_scans[0]["event_id"] == EVENT
    assert p.fully_scanned_ticket_ids == {"t1"}
    assert not p.conflicts


def test_second_scan_in_the_same_batch_is_a_duplicate():
    p = plan([scan("a", 5, gate="North"), scan("b", 9, gate="South")])
    assert results(p) == {"a": "accepted", "b": "duplicate"}
    assert len(p.new_scans) == 1
    (c,) = p.conflicts
    assert c["kind"] == "duplicate" and c["client_scan_id"] == "b"
    assert c["kept_scan_id"] == p.new_scans[0]["id"]
    assert "North" in c["detail"]


def test_earliest_timestamp_wins_regardless_of_arrival_order():
    """Gate B syncs first with the LATER scan; gate A syncs afterwards with the earlier one."""
    first = plan([scan("late", 20, gate="B")])
    row = first.new_scans[0]
    stored = {("t1", 1): {"id": row["id"], "scanned_at": t(20), "client_scan_id": "late", "gate_label": "B"}}

    second = plan([scan("early", 10, gate="A")], existing=stored)

    assert results(second) == {"early": "accepted"}, "the earlier scan must take over"
    (swap,) = second.swaps
    assert swap["id"] == row["id"]
    assert swap["patch"]["client_scan_id"] == "early" and swap["patch"]["gate_label"] == "A"
    # ...and the one that had been recorded is flagged as the duplicate.
    (c,) = second.conflicts
    assert c["kind"] == "duplicate" and c["client_scan_id"] == "late"
    assert c["gate_label"] == "B" and c["kept_scan_id"] == row["id"]
    assert not second.new_scans, "must not create a second admission row"


def test_later_scan_arriving_second_is_just_a_duplicate():
    stored = {("t1", 1): {"id": "row1", "scanned_at": t(10), "client_scan_id": "early", "gate_label": "A"}}
    p = plan([scan("late", 20, gate="B")], existing=stored)
    assert results(p) == {"late": "duplicate"}
    assert not p.swaps and not p.new_scans
    assert p.conflicts[0]["kept_scan_id"] == "row1"


def test_outcome_is_independent_of_the_order_scans_arrive_in():
    scans = [scan("a", 3, gate="A"), scan("b", 7, gate="B"), scan("c", 11, gate="C")]
    verdicts = set()
    for ordering in permutations(scans):
        p = plan(list(ordering))
        verdicts.add(tuple(sorted(results(p).items())))
        assert [s["client_scan_id"] for s in p.new_scans] == ["a"]
    assert verdicts == {(("a", "accepted"), ("b", "duplicate"), ("c", "duplicate"))}


def test_identical_timestamps_break_ties_deterministically():
    p1 = plan([scan("x", 5, gate="A"), scan("y", 5, gate="B")])
    p2 = plan([scan("y", 5, gate="B"), scan("x", 5, gate="A")])
    assert results(p1) == results(p2) == {"x": "accepted", "y": "duplicate"}


def test_replaying_the_same_scan_is_not_a_duplicate():
    stored = {("t1", 1): {"id": "row1", "scanned_at": t(10), "client_scan_id": "a", "gate_label": "A"}}
    p = plan([scan("a", 10)], existing=stored)
    assert results(p) == {"a": "accepted"}
    assert not p.conflicts and not p.new_scans and not p.swaps


def test_multi_day_ticket_is_admitted_once_per_day():
    tk = {"t1": ticket()}
    p = plan([scan("d1", 5, day=1), scan("d2", 60 * 24, day=2), scan("d1again", 30, day=1)], tickets=tk, days=2)
    assert results(p) == {"d1": "accepted", "d2": "accepted", "d1again": "duplicate"}
    assert p.fully_scanned_ticket_ids == {"t1"}  # reached its last day

    p = plan([scan("d1", 5, day=1)], tickets=tk, days=2)
    assert p.fully_scanned_ticket_ids == set(), "day 1 of 2 must not exhaust the ticket"


def test_day_outside_the_ticket_is_invalid():
    p = plan([scan("a", 5, day=3)], days=2)
    assert results(p) == {"a": "invalid"}
    assert not p.new_scans


@pytest.mark.parametrize("status", ["revoked", "cancelled", "theft_reported"])
def test_blocked_tickets_never_admit(status):
    p = plan([scan("a", 5)], tickets={"t1": ticket(status=status)})
    assert results(p) == {"a": "blocked"}
    assert p.conflicts[0]["kind"] == "blocked"
    assert not p.new_scans


def test_a_ticket_the_expiry_job_marked_expired_still_counts_for_a_scan_made_during_the_event():
    """Offline scans sync after the job has run; the scan itself was legitimate."""
    p = plan([scan("a", 30)], tickets={"t1": ticket(status="expired")})
    assert results(p) == {"a": "accepted"}


def test_expired_ticket_scanned_after_the_event_is_blocked():
    p = plan([scan("a", 60 * 7)], tickets={"t1": ticket(status="expired")})
    assert results(p) == {"a": "blocked"}


def test_ticket_for_another_event_is_flagged():
    p = plan([scan("a", 5)], tickets={"t1": ticket(event="other")})
    assert results(p) == {"a": "wrong_event"}
    assert p.conflicts[0]["kind"] == "wrong_event"


def test_unknown_ticket_is_invalid():
    p = plan([scan("a", 5, ticket_id="ghost")])
    assert results(p) == {"a": "invalid"}


def test_unresolvable_codes_are_recorded_as_alerts():
    forged = IncomingScan("f", t(5), problem="forged", problem_detail="QR rejected: bad_signature")
    p = plan([forged])
    assert results(p) == {"f": "forged"}
    assert p.conflicts[0]["kind"] == "forged"
    assert p.conflicts[0]["ticket_id"] is None


def test_two_different_tickets_do_not_interfere():
    tickets = {"t1": ticket("t1"), "t2": ticket("t2")}
    p = plan([scan("a", 5, ticket_id="t1"), scan("b", 6, ticket_id="t2")], tickets=tickets)
    assert results(p) == {"a": "accepted", "b": "accepted"}
    assert len(p.new_scans) == 2
