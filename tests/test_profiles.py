"""Sign-in and separate spaces: each person sees only their own data, behind their own PIN."""

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from helpers import MONTH1, MONTH2, OWNER_PIN, hdfc_xlsx, signed_in_client

import config
from tracker import llm, profiles
from tracker.fetch import netbanking, secrets

PHONE = ("100.101.102.103", 50000)  # a phone on the private network, through the Tailscale relay


@pytest.fixture
def app_module(monkeypatch, fake_llm):
    import app as app_module

    monkeypatch.setattr("tracker.categorizer.default_classifier", lambda *a, **k: fake_llm)
    monkeypatch.setattr(app_module.secrets, "get_pdf_password", lambda _id: None)
    opened = []
    monkeypatch.setattr(app_module.subprocess, "Popen", lambda args, **k: opened.append(args))  # never open File Explorer
    app_module.opened_in_explorer = opened
    return app_module


def _phone(app_module) -> TestClient:
    return TestClient(app_module.app, client=PHONE)


def _upload(client, path, **form):
    with open(path, "rb") as f:
        return client.post("/api/import", files={"file": (path.name, f)}, data=form)


def _sign_in(client, name, pin):
    people = {p["name"]: p["id"] for p in client.get("/api/auth/state").json()["people"]}
    return client.post("/api/auth/signin", json={"profile_id": people[name], "pin": pin})


def test_nothing_without_signing_in(app_module):
    c = TestClient(app_module.app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8765")
    assert c.get("/").status_code == 200  # the page itself shows the sign-in screen
    for path in ("/api/meta", "/api/transactions", "/api/where", "/api/accounts", "/api/openapi.json"):
        r = c.get(path)
        assert r.status_code == 401 and r.json()["signin"], path
    state = c.get("/api/auth/state").json()
    assert state["setup_needed"] and state["can_setup"] and state["me"] is None


def test_setup_only_on_this_computer(app_module):
    assert _phone(app_module).post("/api/auth/setup", json={"name": "Phone", "pin": "1234"}).status_code == 403
    relayed = TestClient(app_module.app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8765", headers={"X-Forwarded-For": "100.64.0.9"})
    assert relayed.post("/api/auth/setup", json={"name": "Relay", "pin": "1234"}).status_code == 403
    c = TestClient(app_module.app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8765")
    assert c.post("/api/auth/setup", json={"name": "Hema", "pin": "12"}).status_code == 400  # PIN too short
    r = c.post("/api/auth/setup", json={"name": "Hema", "pin": OWNER_PIN})
    assert r.status_code == 200 and r.json()["me"]["is_owner"]
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie
    assert c.get("/api/meta").status_code == 200
    assert c.post("/api/auth/setup", json={"name": "Again", "pin": "9999"}).status_code == 400


def test_each_person_sees_only_their_own_data(app_module, tmp_path):
    owner = signed_in_client(app_module)
    owner.post("/api/accounts", json={"name": "HDFC Savings", "bank": "HDFC", "last4": "1234"}).raise_for_status()
    assert _upload(owner, hdfc_xlsx(tmp_path / "mine.xlsx", MONTH1)).status_code == 200
    amma = owner.post("/api/people", json={"name": "Amma", "pin": "4321"}).json()
    assert not amma["is_owner"]

    phone = _phone(app_module)
    assert {p["name"] for p in phone.get("/api/auth/state").json()["people"]} == {"Test User", "Amma"}
    assert _sign_in(phone, "Amma", "4321").status_code == 200
    assert phone.get("/api/accounts").json() == [] and phone.get("/api/transactions").json()["total"] == 0
    phone.post("/api/accounts", json={"name": "Amma HDFC", "bank": "HDFC", "last4": "1234"}).raise_for_status()
    assert _upload(phone, hdfc_xlsx(tmp_path / "amma.xlsx", MONTH2)).status_code == 200

    mine = {t["txn_date"][:7] for t in owner.get("/api/transactions").json()["items"]}
    hers = {t["txn_date"][:7] for t in phone.get("/api/transactions").json()["items"]}
    assert mine == {"2024-04"} and hers == {"2024-05"}
    assert [a["name"] for a in owner.get("/api/accounts").json()] == ["HDFC Savings"]
    assert (profiles.base_dir() / "profiles" / "amma" / "expenses.db").exists()
    assert any((profiles.base_dir() / "profiles" / "amma" / "inbox" / "uploads").iterdir())

    # Only the owner adds people; everyone else sees just themselves.
    assert phone.post("/api/people", json={"name": "Appa", "pin": "5555"}).status_code == 403
    assert [p["name"] for p in phone.get("/api/people").json()] == ["Amma"]
    assert phone.patch(f"/api/people/{owner.get('/api/people').json()[0]['id']}", json={"pin": "0000"}).status_code == 403


def test_wrong_pins_lock_you_out(app_module):
    signed_in_client(app_module).post("/api/people", json={"name": "Appa", "pin": "2468"}).raise_for_status()
    phone = _phone(app_module)
    for left in (4, 3, 2, 1):
        r = _sign_in(phone, "Appa", "0000")
        assert r.status_code == 401 and f"{left} tr" in r.json()["error"]
    assert "10 minutes" in _sign_in(phone, "Appa", "0000").json()["error"]
    assert _sign_in(phone, "Appa", "2468").status_code == 401  # even the right PIN, until the lock ends
    assert phone.get("/api/meta").status_code == 401


def test_new_pin_signs_out_other_devices(app_module):
    signed_in_client(app_module).post("/api/people", json={"name": "Amma", "pin": "4321"}).raise_for_status()
    phone, tablet = _phone(app_module), _phone(app_module)
    _sign_in(phone, "Amma", "4321").raise_for_status()
    _sign_in(tablet, "Amma", "4321").raise_for_status()
    me = phone.get("/api/people").json()[0]
    assert phone.patch(f"/api/people/{me['id']}", json={"pin": "7777", "current_pin": "1111"}).status_code == 400
    assert phone.patch(f"/api/people/{me['id']}", json={"pin": "7777", "current_pin": "4321"}).status_code == 200
    assert phone.get("/api/meta").status_code == 200
    assert tablet.get("/api/meta").status_code == 401
    phone.post("/api/auth/signout")
    assert phone.get("/api/meta").status_code == 401


def test_claude_subscription_is_shared_with_everyone_for_now(app_module):
    assert config.SHARE_SUBSCRIPTION  # on until the app serves anyone beyond the owner's family
    signed_in_client(app_module).post("/api/people", json={"name": "Amma", "pin": "4321"}).raise_for_status()
    phone = _phone(app_module)
    _sign_in(phone, "Amma", "4321").raise_for_status()
    assert phone.get("/api/settings/categorizer").json()["subscription_allowed"]
    r = phone.put("/api/settings/categorizer", json={"mode": "claude_code"})
    assert r.status_code == 200 and r.json()["mode"] == "claude_code"
    amma = next(p for p in profiles.list_profiles() if p.name == "Amma")
    with profiles.use(amma):
        assert llm.subscription_allowed()


def test_claude_subscription_is_only_for_the_owner_when_not_shared(app_module, monkeypatch):
    monkeypatch.setattr(config, "SHARE_SUBSCRIPTION", False)
    owner = signed_in_client(app_module)
    assert owner.get("/api/settings/categorizer").json()["subscription_allowed"]
    owner.post("/api/people", json={"name": "Amma", "pin": "4321"}).raise_for_status()
    phone = _phone(app_module)
    _sign_in(phone, "Amma", "4321").raise_for_status()
    assert not phone.get("/api/settings/categorizer").json()["subscription_allowed"]
    assert phone.put("/api/settings/categorizer", json={"mode": "claude_code"}).status_code == 400
    amma = next(p for p in profiles.list_profiles() if p.name == "Amma")
    with profiles.use(amma):
        assert llm.build_classifier("claude_code") is None


def test_pdf_passwords_and_net_banking_are_per_person(app_module):
    signed_in_client(app_module).post("/api/people", json={"name": "Amma", "pin": "4321"}).raise_for_status()
    owner, amma = profiles.list_profiles()
    assert owner.is_owner and secrets._key(3) == "pdf-password:3"  # outside a request: the owner, unchanged
    with profiles.use(amma):
        assert secrets._key(3) == "pdf-password:amma:3"
        assert profiles.inbox_dir() == profiles.base_dir() / "profiles" / "amma" / "inbox"
    window = SimpleNamespace(profile_user=amma)
    with profiles.use(amma):
        assert netbanking._mine(window)
    with profiles.use(owner):
        assert not netbanking._mine(window)  # someone else's bank window is invisible to you


def _local(app_module) -> TestClient:
    return TestClient(app_module.app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8765")


def _code() -> str:
    import re

    return re.search(r"^\s+(\d{6})\s*$", profiles.reset_file().read_text(encoding="utf-8"), re.M).group(1)


def test_forgot_pin_on_this_computer(app_module):
    old_session = signed_in_client(app_module)
    owner_id = old_session.get("/api/auth/state").json()["people"][0]["id"]
    c = _local(app_module)
    r = c.post("/api/auth/forgot", json={"profile_id": owner_id})
    assert r.status_code == 200 and r.json()["method"] == "file" and r.json()["file"] == profiles.RESET_FILE
    assert profiles.reset_file().exists() and app_module.opened_in_explorer  # the folder was shown on this computer
    code = _code()
    bad = c.post("/api/auth/reset", json={"profile_id": owner_id, "code": "000000" if code != "000000" else "111111", "pin": "654321"})
    assert bad.status_code == 400 and "isn't right" in bad.json()["error"]
    assert c.post("/api/auth/reset", json={"profile_id": owner_id, "code": code, "pin": "12"}).status_code == 400  # PIN too short
    ok = c.post("/api/auth/reset", json={"profile_id": owner_id, "code": code, "pin": "654321"})
    assert ok.status_code == 200 and ok.json()["me"]["id"] == owner_id
    assert c.get("/api/meta").status_code == 200  # signed in straight away
    assert not profiles.reset_file().exists()
    assert old_session.get("/api/meta").status_code == 401  # every other device signed out
    assert _sign_in(_local(app_module), "Test User", OWNER_PIN).status_code == 401
    assert _sign_in(_local(app_module), "Test User", "654321").status_code == 200


def test_reset_codes_expire_and_wrong_codes_cancel_them(app_module):
    signed_in_client(app_module)
    owner = profiles.list_profiles()[0]
    profiles.start_reset(owner.id)
    with profiles._registry() as conn:
        conn.execute("UPDATE pin_resets SET expires = 0")
    with pytest.raises(profiles.AuthError, match="expired"):
        profiles.finish_reset(owner.id, _code(), "654321")
    profiles.start_reset(owner.id)
    code = _code()
    for _ in range(profiles.RESET_TRIES - 1):
        with pytest.raises(profiles.AuthError, match="isn't right"):
            profiles.finish_reset(owner.id, "999999" if code != "999999" else "888888", "654321")
    with pytest.raises(profiles.AuthError, match="Too many"):
        profiles.finish_reset(owner.id, "999999" if code != "999999" else "888888", "654321")
    with pytest.raises(profiles.AuthError, match="expired"):  # the right code no longer works either
        profiles.finish_reset(owner.id, code, "654321")


def test_forgot_pin_from_a_phone(app_module):
    owner = signed_in_client(app_module)
    owner.post("/api/people", json={"name": "Amma", "pin": "4321"}).raise_for_status()
    people = {p["name"]: p["id"] for p in owner.get("/api/auth/state").json()["people"]}
    phone = _phone(app_module)
    assert phone.post("/api/auth/forgot", json={"profile_id": people["Test User"]}).json() == {"method": "on_computer"}
    assert phone.post("/api/auth/forgot", json={"profile_id": people["Amma"]}).json() == {"method": "ask_owner", "owner": "Test User"}
    assert not profiles.reset_file().exists()  # nothing written for a phone
    profiles.start_reset(people["Amma"])
    r = phone.post("/api/auth/reset", json={"profile_id": people["Amma"], "code": _code(), "pin": "9999"})
    assert r.status_code == 403  # even with the right code: only on the computer


def test_add_a_person_from_the_sign_in_screen(app_module):
    signed_in_client(app_module)
    phone = _phone(app_module)
    state = phone.get("/api/auth/state").json()
    assert [p["is_owner"] for p in state["people"]] == [True]
    wrong = phone.post("/api/auth/add-person", json={"name": "Appa", "pin": "2468", "owner_pin": "000000"})
    assert wrong.status_code == 401 and wrong.json()["owner_pin"] and "Test User's PIN" in wrong.json()["error"]
    assert phone.post("/api/auth/add-person", json={"name": "Appa", "pin": "12", "owner_pin": OWNER_PIN}).status_code == 400
    ok = phone.post("/api/auth/add-person", json={"name": "Appa", "pin": "2468", "owner_pin": OWNER_PIN})
    assert ok.status_code == 200 and ok.json()["me"]["name"] == "Appa" and not ok.json()["me"]["is_owner"]
    assert [p["name"] for p in phone.get("/api/people").json()] == ["Appa"]  # signed in as the new person
    assert phone.get("/api/accounts").json() == []  # with an empty space of their own
    again = _phone(app_module).post("/api/auth/add-person", json={"name": "appa", "pin": "1357", "owner_pin": OWNER_PIN})
    assert again.status_code == 400  # names are unique, whatever the case


def test_adding_a_person_on_this_computer_needs_no_approval(app_module):
    signed_in_client(app_module)
    assert _phone(app_module).get("/api/auth/state").json()["on_this_computer"] is False
    assert _phone(app_module).post("/api/auth/add-person", json={"name": "Appa", "pin": "2468"}).status_code == 401
    relayed = TestClient(app_module.app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8765",
                         headers={"X-Forwarded-For": "100.64.0.9"})  # Tailscale serve relaying a phone
    assert relayed.post("/api/auth/add-person", json={"name": "Appa", "pin": "2468"}).status_code == 401
    here = _local(app_module)
    assert here.get("/api/auth/state").json()["on_this_computer"] is True
    ok = here.post("/api/auth/add-person", json={"name": "Appa", "pin": "2468"})
    assert ok.status_code == 200 and ok.json()["me"]["name"] == "Appa" and not ok.json()["me"]["is_owner"]
    assert [p["name"] for p in here.get("/api/people").json()] == ["Appa"]  # signed in as the new person


def test_pin_reset_logs_hold_no_code_or_name(app_module, caplog):
    import logging

    signed_in_client(app_module)
    owner = profiles.list_profiles()[0]
    with caplog.at_level(logging.INFO):
        profiles.start_reset(owner.id)
        code = _code()
        with pytest.raises(profiles.AuthError):
            profiles.finish_reset(owner.id, "000000" if code != "000000" else "111111", "654321")
        profiles.finish_reset(owner.id, code, "654321")
    assert "PIN reset started" in caplog.text and "PIN reset done" in caplog.text
    assert code not in caplog.text and "Test User" not in caplog.text and "654321" not in caplog.text
