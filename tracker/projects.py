"""Projects: one-off spending, like building a house, kept apart from everyday spending.

A project is a main category in the group "project", with optional parts (sub-categories such as
Materials or Labour & Contractors). Reports leave it out of spending, savings, budgets and "usual"
figures and show its own total instead; Claude and the offline guesser never pick it.

You mark a project's payments yourself, over a range of dates: `candidates()` lists the payments
in those dates and suggests the likely ones, `apply()` makes the ticked ones the project's.

* A payee whose every payment is in the project gets a payee rule, so its payments in statements
  imported later join the project too.
* A payee also paid for other things gets only the ticked payments changed (one-off).
* Payments taken out of the project go back to the usual categorization (rules, Claude's cached
  answers, the offline guesser), without calling Claude.
"""

import logging
import re
import sqlite3

import config
from tracker import db
from tracker.categorizer import categorize
from tracker.insights import _classify, rupees
from tracker.service import NotFound, upsert_user_exact_rule

log = logging.getLogger(__name__)

_WORDS = re.compile(r"\b(" + "|".join(re.escape(w) for w in sorted(config.PROJECT_WORDS, key=len, reverse=True)) + r")\b")


def create(name: str, parts: list[str] | None = None) -> dict:
    """A new project, and its parts as sub-categories."""
    name = (name or "").strip()
    if not name:
        raise ValueError("Give the project a name")
    parts = [p.strip() for p in (parts or []) if p and p.strip()]
    with db.session() as conn:
        taken = [n for n in [name, *parts] if db.category_id_by_name(conn, n)]
        if taken:
            raise ValueError(f"There is already a category called {taken[0]!r}")
        if len({p.lower() for p in parts}) != len(parts) or name.lower() in {p.lower() for p in parts}:
            raise ValueError("Each part needs a different name")
        pid = conn.execute(
            "INSERT INTO categories (name, kind, color, description, grp) VALUES (?, 'expense', '#b08900', ?, 'project')",
            (name, "A project: one-off spending kept apart from everyday spending"),
        ).lastrowid
        for part in parts:
            conn.execute(
                "INSERT INTO categories (name, kind, color, description, parent_id, grp) VALUES (?, 'expense', '#b08900', ?, ?, 'project')",
                (part, f"Part of the project {name}", pid),
            )
    log.info("Project %s created with %d parts", pid, len(parts))
    return {"id": pid, "name": name, "parts": parts}


def _project(conn: sqlite3.Connection, project_id: int) -> tuple[dict, dict, set[int]]:
    tree = db.category_tree(conn)
    top = tree.get(project_id)
    if not top or top["parent_id"] or top["grp"] != "project":
        raise NotFound(f"Project {project_id} not found")
    return top, tree, {cid for cid, c in tree.items() if c["top_id"] == project_id}


def _in_range(conn, start: str, end: str, account_id: int | None) -> list[dict]:
    if not start or not end or start > end:
        raise ValueError("Pick the project's first and last dates")
    sql = """SELECT t.id, t.txn_date, t.amount_paise, t.direction, t.category_id, t.category_source, t.merchant_key,
                    t.counterparty, t.narration_raw, t.vpa, t.channel, t.linked_txn_id, t.rule_id, a.name AS account_name
             FROM transactions t JOIN accounts a ON a.id = t.account_id
             WHERE t.direction = 'debit' AND t.txn_date BETWEEN ? AND ?"""
    params: list = [start, end]
    if account_id:
        sql += " AND t.account_id = ?"
        params.append(account_id)
    return [dict(r) for r in conn.execute(sql + " ORDER BY t.amount_paise DESC, t.txn_date", params)]


def candidates(project_id: int, start: str, end: str, account_id: int | None = None) -> dict:
    """The payments between start and end that could be the project's, likely ones first.

    Leaves out transfers, investments and other projects' payments. Suggests a payment when a building
    word is in its payee or note, when it's ₹10,000 or more, or when its payee was paid only in these
    dates (₹2,000 or more); never one in a category like Insurance or EMI & Loans, and never one you
    already left out: between the project's first and last payment, what isn't in it was your choice.
    """
    with db.session() as conn:
        top, tree, mine = _project(conn, project_id)
        rows = _in_range(conn, start, end, account_id)
        keys = {r["merchant_key"] for r in rows}
        elsewhere = {r[0] for r in conn.execute(
            "SELECT DISTINCT merchant_key FROM transactions WHERE direction = 'debit' AND txn_date NOT BETWEEN ? AND ?", (start, end))}
    never = set(config.PROJECT_NEVER)
    marked = [r["txn_date"] for r in rows if r["category_id"] in mine]
    seen = (min(marked), max(marked)) if marked else None
    items, other_projects = [], 0
    for r in rows:
        bucket, cat = _classify(r, tree)
        in_project = r["category_id"] in mine
        if bucket == "project" and not in_project:
            other_projects += 1
            continue
        if bucket not in ("needs", "wants", "project"):
            continue  # transfers, investments, income
        reasons, word = [], None
        if in_project:
            reasons.append("in_project")
        else:
            m = _WORDS.search(f"{r['counterparty'] or ''} {r['narration_raw'] or ''}".upper())
            if m:
                word = m.group(1)
                reasons.append("word")
            if r["amount_paise"] >= config.PROJECT_LARGE:
                reasons.append("large")
            if r["merchant_key"] not in elsewhere and r["amount_paise"] >= config.PROJECT_ONLY_HERE_MIN:
                reasons.append("only_here")
        left_out = seen is not None and seen[0] <= r["txn_date"] <= seen[1]
        suggested = in_project or (bool(reasons) and cat.get("top_name") not in never and not left_out)
        items.append({
            "id": r["id"], "date": r["txn_date"], "payee": r["counterparty"] or r["merchant_key"].partition(":")[2],
            "narration": r["narration_raw"], "account": r["account_name"], "amount": rupees(r["amount_paise"]),
            "category_id": r["category_id"], "category": cat.get("name"), "in_project": in_project,
            "reasons": reasons, "word": word, "suggested": suggested,
        })
    items.sort(key=lambda i: (not i["in_project"], not i["suggested"], -i["amount"]))
    ticked = [i for i in items if i["suggested"]]
    log.info("Project %s: %d payments in range, %d suggested, %d payees", project_id, len(items), len(ticked), len(keys))
    return {
        "project": {"id": project_id, "name": top["name"]},
        "parts": [{"id": cid, "name": tree[cid]["name"]} for cid in sorted(mine - {project_id}, key=lambda c: tree[c]["name"])],
        "start_date": start, "end_date": end,
        "items": items,
        "suggested": len(ticked), "suggested_amount": round(sum(i["amount"] for i in ticked), 2),
        "in_project": sum(i["in_project"] for i in items),
        "other_projects": other_projects,
    }


def apply(project_id: int, start: str, end: str, ids: list[int], part_id: int | None = None,
          account_id: int | None = None) -> dict:
    """Make the ticked payments between start and end the project's, and take the unticked ones out.

    New payments go to `part_id` (a part of the project) or to the project itself; payments already in
    the project keep their part.
    """
    chosen = {int(i) for i in ids}
    with db.session() as conn:
        top, tree, mine = _project(conn, project_id)
        target = int(part_id) if part_id else project_id
        if target not in mine:
            raise ValueError("Pick one of this project's parts")
        rows = {r["id"]: r for r in _in_range(conn, start, end, account_id)}
        # Only payments that candidates() would show: in the dates, and not transfers or another project's.
        allowed = {i for i, r in rows.items() if _classify(r, tree)[0] in ("needs", "wants") or r["category_id"] in mine}
        add = (chosen & allowed) - {i for i in allowed if rows[i]["category_id"] in mine}
        remove = {i for i in allowed if rows[i]["category_id"] in mine} - chosen
        after = {i: rows[i]["category_id"] for i in allowed if rows[i]["category_id"] in mine and i not in remove}
        after.update({i: target for i in add})

        keys = {rows[i]["merchant_key"] for i in add | remove}
        payee_rules = one_off = 0
        for key in keys:
            every = {r[0]: r[1] for r in conn.execute("SELECT id, category_id FROM transactions WHERE merchant_key = ?", (key,))}
            # The payee's payments in the project after this: elsewhere as they are now, in these dates as just decided.
            members = {i: c for i, c in every.items() if i not in rows and c in mine}
            members.update({i: c for i, c in after.items() if rows[i]["merchant_key"] == key})
            rule = conn.execute(
                "SELECT id, category_id FROM merchant_rules WHERE match_type = 'exact' AND pattern = ? AND direction = 'any' AND source = 'user'",
                (key,)).fetchone()
            if members and set(members) == set(every) and len(set(members.values())) == 1:
                rule_id = upsert_user_exact_rule(conn, key, next(iter(members.values())))
                conn.executemany(
                    """UPDATE transactions SET category_id = ?, category_source = 'rule', rule_id = ?, confidence = NULL,
                       needs_review = 0 WHERE id = ?""", [(c, rule_id, i) for i, c in members.items()])
                payee_rules += 1
                continue
            if rule and rule["category_id"] in mine:
                conn.execute("DELETE FROM merchant_rules WHERE id = ?", (rule["id"],))  # it would pull in the rest too
            conn.executemany(
                """UPDATE transactions SET category_id = ?, category_source = 'manual', rule_id = NULL, confidence = NULL,
                   needs_review = 0 WHERE id = ?""", [(c, i) for i, c in members.items()])
            one_off += sum(1 for i in members if i in add)

        if remove:
            conn.executemany("UPDATE transactions SET category_source = 'fallback', rule_id = NULL WHERE id = ?", [(i,) for i in remove])
            categorize(conn, sorted(remove), use_llm=False)
    log.info("Project %s: %d payments added, %d taken out, %d payee rules, %d one-off", project_id, len(add), len(remove),
             payee_rules, one_off)
    return {"project": top["name"], "added": len(add), "removed": len(remove), "payee_rules": payee_rules, "one_off": one_off}

