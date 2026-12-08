"""Refund policies: the ready-made ones, the default, and custom checks.

A policy is stored on the event as
    {"preset": "standard", "tiers": [{"hours_before": 168, "percent": 100}, ...]}
Tiers run from earliest to latest: cancelling at least `hours_before`
hours before the start refunds `percent`; later than the last tier,
nothing. An event the organizer cancels always refunds in full, whatever
its policy (docs/fullsystem.md §7).

Keep PRESETS in step with frontend/src/lib/refundPolicy.js.
"""
from fastapi import HTTPException

PRESETS: dict[str, list[dict]] = {
    # 100% from 7 days out, 75% from 3 days, 50% from 1 day, then nothing.
    "standard": [
        {"hours_before": 168, "percent": 100},
        {"hours_before": 72, "percent": 75},
        {"hours_before": 24, "percent": 50},
    ],
    "flexible": [{"hours_before": 24, "percent": 100}],
    "strict": [{"hours_before": 168, "percent": 50}],
    "none": [],
}
DEFAULT_PRESET = "standard"

# Used until a super admin sets max_refund_tiers / min_refund_floor_pct.
DEFAULT_MAX_TIERS = 4
DEFAULT_FLOOR_PCT = 0
# Nobody plans refunds more than a year out.
MAX_HOURS_BEFORE = 24 * 365


def default_policy() -> dict:
    return {"preset": DEFAULT_PRESET, "tiers": [dict(t) for t in PRESETS[DEFAULT_PRESET]]}


def _config_number(supabase, key: str, fallback: int) -> int:
    rows = supabase.table("scoring_config").select("value").eq("key", key).execute().data
    try:
        return int(rows[0]["value"]) if rows else fallback
    except (TypeError, ValueError):
        return fallback


def limits(supabase) -> dict:
    """The admin's caps on custom policies, defaults filled in."""
    return {
        "max_tiers": _config_number(supabase, "max_refund_tiers", DEFAULT_MAX_TIERS),
        "floor_pct": _config_number(supabase, "min_refund_floor_pct", DEFAULT_FLOOR_PCT),
    }


def percent_at(policy: dict | None, hours_left: float) -> int:
    """What cancelling `hours_left` hours before the start refunds, in
    percent. The first window whose start has not passed applies; after the
    last one, nothing. An event with no stored policy gets the default."""
    tiers = (policy or default_policy()).get("tiers") or []
    for tier in sorted(tiers, key=lambda t: t["hours_before"], reverse=True):
        if hours_left >= tier["hours_before"]:
            return int(tier["percent"])
    return 0


def resolve(supabase, policy) -> dict:
    """The policy to store for what the organizer sent: the default when
    they chose nothing, the preset's own tiers for a preset (whatever tiers
    came with it), and a checked copy of their tiers for a custom one."""
    if policy is None:
        return default_policy()
    preset = policy.preset
    if preset in PRESETS:
        return {"preset": preset, "tiers": [dict(t) for t in PRESETS[preset]]}
    if preset != "custom":
        raise HTTPException(
            status_code=422,
            detail=f"refund_policy.preset must be one of: {', '.join([*PRESETS, 'custom'])}",
        )

    tiers = [{"hours_before": t.hours_before, "percent": t.percent} for t in policy.tiers or []]
    caps = limits(supabase)
    max_tiers, floor = caps["max_tiers"], caps["floor_pct"]

    def bad(msg: str):
        raise HTTPException(status_code=422, detail=f"Refund policy: {msg}")

    if not tiers:
        bad("a custom policy needs at least one refund window.")
    if len(tiers) > max_tiers:
        bad(f"at most {max_tiers} refund windows are allowed.")
    for t in tiers:
        if not 0 <= t["hours_before"] <= MAX_HOURS_BEFORE:
            bad("each window must start between 0 hours and 1 year before the event.")
        if not 1 <= t["percent"] <= 100:
            bad("each window must refund between 1% and 100%.")
        if t["percent"] < floor:
            bad(f"each window must refund at least {floor}%.")
    tiers.sort(key=lambda t: t["hours_before"], reverse=True)
    for earlier, later in zip(tiers, tiers[1:]):
        if earlier["hours_before"] == later["hours_before"]:
            bad("two windows start at the same time.")
        # Cancelling earlier must never refund less than cancelling later.
        if earlier["percent"] < later["percent"]:
            bad("a window closer to the event cannot refund more than an earlier one.")
    return {"preset": "custom", "tiers": tiers}
