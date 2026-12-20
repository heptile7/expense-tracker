"""Projects: one-off spending (building a house) marked over a range of dates and kept apart from everyday spending."""

import logging
from datetime import date

import pytest
from conftest import FakeClassifier
from helpers import hdfc_xlsx, signed_in_client

from tracker import db, flow, insights, projects, service
from tracker.categorizer import _active_categories
from tracker.importer import import_file
from tracker.local_classifier import build_model

CLAUDE = FakeClassifier({
    "ACME TECHNOLOGIES": ("Salary", 0.9),
    "SRI BALAJI CEMENTS": ("Shopping", 0.9),
    "MURUGAN K": ("Payments to People", 0.9),
    "RAVI KUMAR": ("Payments to People", 0.9),
    "LIC OF INDIA": ("Insurance", 0.9),
})
START, END = "2024-02-01", "2024-04-30"


def _rows() -> list[tuple]:
    """Six synthetic months; February to April also pay for building a house."""
    rows, n = [], 0

    def add(day: date, narration: str, out: float | None = None, inn: float | None = None) -> None:
        nonlocal n
        n += 1
        ref = f"4{n:011d}"
        rows.append((day, narration.format(ref=ref), ref, out, inn))

    for m in range(1, 7):
        add(date(2024, m, 1), "NEFT CR-SBIN0001234-ACME TECHNOLOGIES PVT LTD-TEST USER-SBINN5{ref}", inn=100000.00)
        add(date(2024, m, 8), "UPI-SWIGGY-SWIGGY@ICICI-ICIC0DC0099-{ref}-UPI", out=600.00)
    add(date(2024, 2, 5), "UPI-SRI BALAJI CEMENTS-BALAJICEMENTS@OKSBI-SBIN0001234-{ref}-UPI", out=45000.00)
    add(date(2024, 2, 20), "UPI-MURUGAN K-9876500001@YBL-SBIN0001234-{ref}-MASON WORK", out=12000.00)
    add(date(2024, 3, 20), "UPI-MURUGAN K-9876500001@YBL-SBIN0001234-{ref}-UPI", out=8000.00)
    add(date(2024, 3, 10), "UPI-RAVI KUMAR-9876500002@YBL-SBIN0001234-{ref}-UPI", out=15000.00)
    add(date(2024, 3, 15), "UPI-LIC OF INDIA-LICOFINDIA@HDFCBANK-HDFC0MERUPI-{ref}-PREMIUM", out=15000.00)
    add(date(2024, 6, 12), "UPI-RAVI KUMAR-9876500002@YBL-SBIN0001234-{ref}-UPI", out=2000.00)
    rows.sort(key=lambda r: r[0])
    bal, out = 50000.0, []
    for day, narr, ref, wd, dep in rows:
        bal += (dep or 0) - (wd or 0)
        out.append((day.strftime("%d/%m/%y"), narr, ref, wd, dep, round(bal, 2)))
    return out


@pytest.fixture
def house(tmp_path):
    service.create_account(name="HDFC Savings", bank="HDFC", last4="1234", holder_name="Test User")
    import_file(hdfc_xlsx(tmp_path / "bank.xlsx", _rows()), classifier=CLAUDE)
    return projects.create("House construction", ["Materials", "Labour & Contractors"])


def _ids(payee: str) -> list[int]:
    with db.session() as conn:
        return [r[0] for r in conn.execute("SELECT id FROM transactions WHERE merchant_key = ? ORDER BY txn_date", (f"D:{payee}",))]


def _txn(txn_id: int) -> dict:
    with db.session() as conn:
        return dict(conn.execute("SELECT * FROM transactions WHERE id = ?", (txn_id,)).fetchone())


def test_the_likely_payments_are_suggested(house):
    c = projects.candidates(house["id"], START, END)
    by_id = {i["id"]: i for i in c["items"]}
    cement, = _ids("SRI BALAJI CEMENTS")
    mason, mason2 = _ids("MURUGAN K")
    ravi_big, ravi_later = _ids("RAVI KUMAR")
    lic, = _ids("LIC OF")
    assert {i["id"] for i in c["items"] if i["suggested"]} == {cement, mason, mason2, ravi_big}
    assert by_id[cement]["reasons"] == ["word", "large", "only_here"] and by_id[cement]["word"] == "CEMENTS"
    assert by_id[mason]["word"] == "MASON"  # from the payment note
    assert by_id[mason2]["reasons"] == ["only_here"]
    assert by_id[ravi_big]["reasons"] == ["large"]  # paid again in June, so not "only in these dates"
    assert not by_id[lic]["suggested"]  # insurance is never a project, however large
    assert ravi_later not in by_id  # outside the dates
    assert all(not i["in_project"] for i in c["items"])
    assert [p["name"] for p in c["parts"]] == ["Labour & Contractors", "Materials"]
    assert c["items"][0]["suggested"] and not c["items"][-1]["suggested"]  # likely ones first


def test_marking_keeps_the_project_apart_from_everyday_spending(house):
    before = insights.overview("all")
    ids = [i["id"] for i in projects.candidates(house["id"], START, END)["items"] if i["suggested"]]
    r = projects.apply(house["id"], START, END, ids)
    assert (r["added"], r["removed"], r["payee_rules"], r["one_off"]) == (4, 0, 2, 1)

    cement, = _ids("SRI BALAJI CEMENTS")
    ravi_big, ravi_later = _ids("RAVI KUMAR")
    assert _txn(cement)["category_source"] == "rule"  # every payment to them is the project's: a payee rule
    assert _txn(ravi_big)["category_source"] == "manual"  # also paid for other things: just this one
    assert _txn(ravi_later)["category_id"] != house["id"]
    assert all(_txn(i)["needs_review"] == 0 for i in ids)

    o = insights.overview("all")
    assert o["project_spent"] == 80000.0
    assert o["spent"] == pytest.approx(before["spent"] - 80000.0)
    assert o["savings_rate"] == pytest.approx((o["income"] - o["spent"]) / o["income"], abs=0.001)
    assert "House construction" not in [c["name"] for c in o["categories"]]
    pr, = o["projects"]
    assert (pr["name"], pr["total"], pr["payments"], pr["first_date"], pr["last_date"]) == ("House construction", 80000.0, 4, "2024-02-05", "2024-03-20")
    assert pr["payees"][0] == {"name": "Sri Balaji Cements", "amount": 45000.0, "count": 1}
    assert {t["month"]: t["project"] for t in o["trend"] if t["project"]} == {"2024-02": 57000.0, "2024-03": 23000.0}
    assert any("House construction" in f["text"] and "project" in f["text"] for f in o["facts"])
    assert not [r for r in o["unusual"] if r["id"] in ids]
    assert insights.overview("month", "2024-06")["projects"][0]["in_period"] == 0
    again = {i["id"]: i for i in projects.candidates(house["id"], START, END)["items"]}
    assert all(again[i]["in_project"] and again[i]["suggested"] for i in ids)

    w = flow.where_it_went("all")
    row = next(x for x in w["rows"] if x["name"] == "House construction")
    assert row["group"] == "project" and row["amount"] == 80000.0 and not row["unexplained"]
    assert w["project_out"] == 80000.0
    assert not {o["id"] for o in w["one_offs"]} & set(ids)  # you marked them: not "one-off payments"
    assert w["regular_out"] == pytest.approx(w["money_out"] - w["one_off_total"] - 80000.0)
    assert w["check"]["matches"]  # still every rupee accounted for


def test_a_payment_you_left_out_isnt_ticked_again(house):
    cement, = _ids("SRI BALAJI CEMENTS")
    mason, mason2 = _ids("MURUGAN K")
    ravi_big, _ = _ids("RAVI KUMAR")
    projects.apply(house["id"], START, END, [cement, mason2])  # 5 Feb to 20 Mar; Ravi on 10 Mar wasn't for the house
    c = {i["id"]: i for i in projects.candidates(house["id"], START, END)["items"]}
    assert not c[ravi_big]["suggested"] and not c[mason]["suggested"]
    assert c[ravi_big]["reasons"] == ["large"]  # still shown with its reason, just not ticked


def test_new_payments_can_go_to_a_part_and_parts_stay_put(house):
    parts = {p["name"]: p["id"] for p in projects.candidates(house["id"], START, END)["parts"]}
    cement, = _ids("SRI BALAJI CEMENTS")
    mason, mason2 = _ids("MURUGAN K")
    projects.apply(house["id"], START, END, [cement], part_id=parts["Materials"])
    projects.apply(house["id"], START, END, [cement, mason, mason2], part_id=parts["Labour & Contractors"])
    assert _txn(cement)["category_id"] == parts["Materials"]  # already in the project: keeps its part
    assert _txn(mason)["category_id"] == _txn(mason2)["category_id"] == parts["Labour & Contractors"]
    pr = insights.overview("all")["projects"][0]
    assert {p["name"]: p["amount"] for p in pr["parts"]} == {"Materials": 45000.0, "Labour & Contractors": 20000.0}
    with pytest.raises(ValueError):
        projects.apply(house["id"], START, END, [cement], part_id=db_category("Shopping"))


def db_category(name: str) -> int:
    with db.session() as conn:
        return db.category_id_by_name(conn, name)


def test_unticked_payments_go_back_to_their_usual_category(house):
    mason, mason2 = _ids("MURUGAN K")
    cement, = _ids("SRI BALAJI CEMENTS")
    projects.apply(house["id"], START, END, [cement, mason, mason2])
    assert _txn(mason)["category_source"] == "rule"

    projects.apply(house["id"], START, END, [cement, mason])  # the second one wasn't for the house
    assert _txn(mason)["category_id"] == house["id"] and _txn(mason)["category_source"] == "manual"
    assert _txn(mason2)["category_id"] != house["id"]
    with db.session() as conn:  # the payee rule would have pulled it back in
        assert not conn.execute("SELECT 1 FROM merchant_rules WHERE pattern = ? AND source = 'user'",
                                (_txn(mason)["merchant_key"],)).fetchone()

    r = projects.apply(house["id"], START, END, [])
    assert r["removed"] == 2
    assert insights.overview("all")["project_spent"] == 0
    assert projects.candidates(house["id"], START, END)["in_project"] == 0


def test_a_project_payee_in_a_later_statement_joins_the_project(house, tmp_path):
    cement, = _ids("SRI BALAJI CEMENTS")
    projects.apply(house["id"], START, END, [cement])
    service.create_account(name="HDFC Second", bank="HDFC", last4="9876", holder_name="Test User")
    rows = [("10/02/24", "UPI-SRI BALAJI CEMENTS-BALAJICEMENTS@OKSBI-SBIN0001234-499999999999-UPI", "499999999999", 30000.00, None, 70000.00)]
    import_file(hdfc_xlsx(tmp_path / "second.xlsx", rows, account_no="50100999999876"), classifier=CLAUDE)
    later = _ids("SRI BALAJI CEMENTS")[-1]
    assert later != cement and _txn(later)["category_id"] == house["id"]


def test_claude_and_the_offline_guesser_never_pick_a_project(house, tmp_path):
    cement, = _ids("SRI BALAJI CEMENTS")
    projects.apply(house["id"], START, END, [cement])
    with db.session() as conn:
        names = {c["name"] for c in _active_categories(conn)}
        model = build_model(conn)
    assert not names & {"House construction", "Materials", "Labour & Contractors"}
    assert "House construction" not in model.categories
    claude = FakeClassifier()
    rows = [("11/07/24", "UPI-NEW TRADERS-NEWTRADERS@OKSBI-SBIN0001234-488888888888-UPI", "488888888888", 900.00, None, 1000.00)]
    import_file(hdfc_xlsx(tmp_path / "july.xlsx", rows), classifier=claude)
    offered = {c["name"] for call in claude.calls for c in call["categories"]}
    assert offered and "House construction" not in offered
    assert all(name != "House construction" for call in claude.calls for _, name in call["examples"])


def test_projects_are_expense_categories_without_budgets(house):
    with pytest.raises(ValueError):
        service.create_category("Wedding gifts", kind="income", grp="project")
    with pytest.raises(ValueError):
        service.update_category(db_category("Salary"), grp="project")
    with pytest.raises(ValueError):
        service.set_budget(house["id"], 50000)
    with pytest.raises(ValueError):
        projects.create("House construction")  # already there
    with pytest.raises(ValueError):
        projects.candidates(house["id"], END, START)
    with pytest.raises(service.NotFound):
        projects.candidates(db_category("Shopping"), START, END)
    wedding = service.create_category("Wedding", grp="project")
    assert wedding["grp"] == "project"


def test_marking_logs_no_names_or_amounts(house, caplog):
    caplog.set_level(logging.INFO)
    ids = [i["id"] for i in projects.candidates(house["id"], START, END)["items"] if i["suggested"]]
    projects.apply(house["id"], START, END, ids[:2])
    projects.apply(house["id"], START, END, ids)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "Project" in text
    for secret in ("BALAJI", "Balaji", "MURUGAN", "Murugan", "Ravi", "45000", "45,000", "House construction", START):
        assert secret not in text


def test_project_api(house):
    import app as app_module

    client = signed_in_client(app_module)
    made = client.post("/api/projects", json={"name": "Shop renovation", "parts": ["Paint", "Paint"]})
    assert made.status_code == 400  # two parts with one name
    c = client.get(f"/api/projects/{house['id']}/candidates", params={"start_date": START, "end_date": END}).json()
    ids = [i["id"] for i in c["items"] if i["suggested"]]
    r = client.post(f"/api/projects/{house['id']}/apply", json={"start_date": START, "end_date": END, "ids": ids, "part_id": ""}).json()
    assert r["added"] == 4
    o = client.get("/api/overview", params={"period": "all"}).json()
    assert o["projects"][0]["total"] == 80000.0
    assert client.get("/api/meta").json()["project_parts"][0] == "Materials"
