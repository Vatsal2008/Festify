"""Who may decide an organizer application."""
import pytest

from tests.conftest import auth


@pytest.fixture
def setup(db, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "super_admin_emails", "")
    campus_a = db.add("colleges", name="College A")
    campus_b = db.add("colleges", name="College B")
    applicant = db.add("users", email="applicant@test.dev", full_name="Asha")
    application = db.add(
        "organizer_applications",
        applicant_id=applicant["id"],
        college_id=campus_a["id"],
        routed_to="college_admin",
        status="pending",
        org_name="Code Club",
    )
    boss = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=boss["id"], is_active=True)
    admin_a = db.add("users", email="a@test.dev")
    db.add("college_admins", user_id=admin_a["id"], college_id=campus_a["id"], status="active")
    admin_b = db.add("users", email="b@test.dev")
    db.add("college_admins", user_id=admin_b["id"], college_id=campus_b["id"], status="active")
    return {"application": application, "boss": boss, "admin_a": admin_a, "admin_b": admin_b}


def approve(app_client, application, headers):
    return app_client.post(f"/organizer-applications/{application['id']}/approve", headers=headers)


def test_stepped_up_super_admin_decides_college_application(app_client, setup, redis):
    """The admin panel shows college applications to super admins, with buttons."""
    boss = setup["boss"]
    redis.command("SET", f"sa_session:{boss['id']}", "sid", "EX", 3600)
    r = approve(app_client, setup["application"], auth(boss["id"], sa="sid"))
    assert r.status_code == 200
    assert r.json()["status"] == "approved"


def test_super_admin_without_step_up_is_refused(app_client, setup):
    r = approve(app_client, setup["application"], auth(setup["boss"]["id"]))
    assert r.status_code == 403


def test_other_college_admin_is_refused(app_client, setup):
    r = approve(app_client, setup["application"], auth(setup["admin_b"]["id"]))
    assert r.status_code == 403


def test_own_college_admin_decides(app_client, setup):
    r = app_client.post(
        f"/organizer-applications/{setup['application']['id']}/reject",
        headers=auth(setup["admin_a"]["id"]),
    )
    assert r.status_code == 200
    assert r.json()["status"] == "rejected"
