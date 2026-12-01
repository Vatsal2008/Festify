"""Organizer RBAC: the permission matrix, and that the API enforces it."""
import pytest
from fastapi import HTTPException

from app import rbac

ALL_ROLES = ["owner", "manager", "staff", "security"]


# --------------------------------------------------------------------------
# The matrix itself (pure)
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "permission, allowed",
    [
        (rbac.MANAGE_ROLES, {"owner"}),
        (rbac.VIEW_PAYOUTS, {"owner"}),
        (rbac.MANAGE_EVENTS, {"owner", "manager"}),
        (rbac.VIEW_SALES, {"owner", "manager"}),
        (rbac.MANAGE_GATE, {"owner", "manager"}),
        (rbac.VIEW_ATTENDEES, {"owner", "manager", "staff"}),
        (rbac.CHECKIN_SUPPORT, {"owner", "manager", "staff"}),
        (rbac.SCAN, {"owner", "manager", "staff", "security"}),
    ],
)
def test_matrix(permission, allowed):
    for role in ALL_ROLES:
        assert (permission in rbac.permissions_for({role})) == (role in allowed), (role, permission)


def test_security_is_scanner_only():
    assert rbac.permissions_for({"security"}) == {rbac.MEMBER, rbac.SCAN}


def test_legacy_role_names_still_work():
    assert rbac.normalize_role("leader") == "owner"
    assert rbac.normalize_role("ticket_checker") == "security"
    assert rbac.VIEW_PAYOUTS in rbac.permissions_for({"leader"})


def test_unknown_role_grants_nothing():
    assert rbac.permissions_for({"superuser", ""}) == set()
    assert rbac.normalize_role("superuser") is None


# --------------------------------------------------------------------------
# require_org_permission
# --------------------------------------------------------------------------
def test_non_member_is_refused(world):
    with pytest.raises(HTTPException) as e:
        rbac.require_org_permission(world.users["outsider"]["id"], world.org["id"], rbac.SCAN)
    assert e.value.status_code == 403


def test_error_names_the_roles_that_would_work(world):
    with pytest.raises(HTTPException) as e:
        rbac.require_org_permission(world.users["staff"]["id"], world.org["id"], rbac.VIEW_PAYOUTS)
    assert "owner" in e.value.detail and "staff" in e.value.detail


def test_event_without_organizer_is_refused(world):
    with pytest.raises(HTTPException) as e:
        rbac.require_org_permission(world.users["owner"]["id"], None, rbac.SCAN)
    assert e.value.status_code == 403


# --------------------------------------------------------------------------
# Over HTTP
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "role, expected",
    [("owner", 200), ("manager", 403), ("staff", 403), ("security", 403), ("outsider", 403)],
)
def test_payouts_are_owner_only(client, world, role, expected):
    r = client.get(f"/org-groups/{world.org['id']}/payouts", headers=world.h(role))
    assert r.status_code == expected


@pytest.mark.parametrize(
    "role, expected",
    [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403)],
)
def test_gate_control_needs_manage_gate(client, world, role, expected):
    """The scanner role used to be able to reveal every QR code early."""
    r = client.post(f"/events/{world.event['id']}/gate/reveal-qr", headers=world.h(role))
    assert r.status_code == expected


def test_security_cannot_open_or_close_the_gate(client, world):
    h = world.h("security")
    assert client.post(f"/events/{world.event['id']}/gate/open", headers=h).status_code == 403
    assert client.post(f"/events/{world.event['id']}/gate/close", headers=h).status_code == 403


def test_security_can_still_read_gate_status(client, world):
    r = client.get(f"/events/{world.event['id']}/gate", headers=world.h("security"))
    assert r.status_code == 200


def test_ticket_lookup_never_leaks_the_scan_secret(client, db, world):
    ticket = db.seed(
        "tickets",
        {
            "event_id": world.event["id"],
            "owner_id": world.users["outsider"]["id"],
            "verify_code": "a" * 32,
            "status": "issued",
        },
    )[0]
    r = client.get(f"/tickets/{ticket['id']}", headers=world.h("staff"))
    assert r.status_code == 200
    assert "verify_code" not in r.json()

    # The holder still gets their own code.
    own = client.get(f"/tickets/{ticket['id']}", headers=world.h("outsider"))
    assert own.json()["verify_code"] == "a" * 32

    # Security cannot look tickets up at all (no attendee access).
    assert client.get(f"/tickets/{ticket['id']}", headers=world.h("security")).status_code == 403


# --------------------------------------------------------------------------
# Team management
# --------------------------------------------------------------------------
def _team(org):
    return f"/org-groups/{org['id']}/team"


def test_only_owner_manages_roles(client, world):
    body = {"email": "outsider@x.test", "role": "staff"}
    for role in ("manager", "staff", "security", "outsider"):
        assert client.post(_team(world.org), json=body, headers=world.h(role)).status_code == 403
    r = client.post(_team(world.org), json=body, headers=world.h("owner"))
    assert r.status_code == 200
    assert r.json()["role"] == "staff"


def test_cannot_add_the_same_person_twice(client, world):
    body = {"email": "staff@x.test", "role": "manager"}
    assert client.post(_team(world.org), json=body, headers=world.h("owner")).status_code == 409


def test_invalid_role_is_rejected(client, world):
    r = client.post(
        _team(world.org), json={"email": "outsider@x.test", "role": "admin"}, headers=world.h("owner")
    )
    assert r.status_code == 422


def test_the_last_owner_cannot_be_demoted_or_removed(client, db, world):
    owner_row = next(r for r in db.rows("org_member_roles") if r["role"] == "owner")
    h = world.h("owner")

    r = client.patch(f"{_team(world.org)}/{owner_row['id']}", json={"role": "manager"}, headers=h)
    assert r.status_code == 409
    assert client.delete(f"{_team(world.org)}/{owner_row['id']}", headers=h).status_code == 409

    # With a second owner, the first can step down.
    mgr_row = next(r for r in db.rows("org_member_roles") if r["role"] == "manager")
    assert client.patch(f"{_team(world.org)}/{mgr_row['id']}", json={"role": "owner"}, headers=h).status_code == 200
    assert client.patch(f"{_team(world.org)}/{owner_row['id']}", json={"role": "manager"}, headers=h).status_code == 200


def test_a_member_of_another_org_cannot_touch_this_team(client, db, world):
    other = db.seed("org_groups", {"name": "Other"})[0]
    db.seed("org_member_roles", {"org_group_id": other["id"], "user_id": world.users["outsider"]["id"], "role": "owner"})
    victim = next(r for r in db.rows("org_member_roles") if r["role"] == "staff")
    r = client.delete(f"{_team(world.org)}/{victim['id']}", headers=world.h("outsider"))
    assert r.status_code == 403


# --------------------------------------------------------------------------
# Exposures found in the audit
# --------------------------------------------------------------------------
def test_arbitrary_users_cannot_create_an_org(client, world):
    """Used to let anyone become an organizer without an approved application."""
    r = client.post("/org-groups", json={"name": "Sneaky"}, headers=world.h("outsider"))
    assert r.status_code == 403


def test_super_admin_can_create_an_org_and_becomes_owner(client, db, world):
    r = client.post("/org-groups", json={"name": "Official"}, headers=world.h("root"))
    assert r.status_code == 200, r.text
    created = r.json()
    role = next(x for x in db.rows("org_member_roles") if x["org_group_id"] == created["id"])
    assert role["role"] == "owner"


def test_org_directory_hides_ban_state_from_the_public(client, db, world):
    db.seed("org_bans", {"org_group_id": world.org["id"], "stage": "30_day", "is_active": True})

    public = client.get("/org-groups").json()
    assert public and "banned" not in public[0] and "ban_stage" not in public[0]

    admin = client.get("/org-groups", headers=world.h("root")).json()
    assert admin[0]["banned"] is True
    assert admin[0]["ban_stage"] == "30_day"


def test_me_returns_permissions_for_the_dashboard(client, world):
    r = client.get("/auth/me", headers=world.h("manager"))
    assert r.status_code == 200, r.text
    membership = r.json()["org_memberships"][0]
    assert membership["role"] == "manager"
    assert rbac.MANAGE_EVENTS in membership["permissions"]
    assert rbac.VIEW_PAYOUTS not in membership["permissions"]
