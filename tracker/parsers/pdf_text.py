"""Fallback for PDF statements whose tables have no ruling lines.

Reads text lines that start with a date and end with "<amount> <balance>". Debit vs credit
comes from a Cr/Dr mark on the amount when there is one (IOB: "450.00Dr"), otherwise from how
the running balance moves, read oldest first (some banks list the newest transaction first).
"""

import re
from decimal import Decimal

from tracker.parsers.base import ParsedStatement, RawTxn, detect_account_last4, detect_bank, parse_amount, parse_date

_LINE_RE = re.compile(
    r"^(?P<date>\d{1,2}[/\-.](?:\d{1,2}|[A-Za-z]{3})[/\-.]\d{2,4})\s+(?P<rest>.*?)\s+"
    r"(?P<amount>-?[\d,]+\.\d{2})(?:\s*(?P<amt_flag>CR|DR|Cr|Dr))?\s+(?P<balance>-?[\d,]+\.\d{2})(?:\s*(?P<bal_flag>CR|DR|Cr|Dr))?\s*$"
)
_TRAILING_REF_DATE = re.compile(r"\s+(?P<ref>[A-Z0-9]{10,22})\s+\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}$")
_TRAILING_DATE = re.compile(r"\s+\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}$")
_OPENING_RE = re.compile(r"OPENING\s+BALANCE\s*:?\s*(?:INR|RS\.?|₹)?\s*(-?[\d,]+\.\d{2})", re.IGNORECASE)
_FOOTER_HINTS = ("PAGE ", "STATEMENT OF ACCOUNT", "OPENING BALANCE", "CLOSING BALANCE", "GENERATED ON", "REGISTERED OFFICE", "*")
_CREDIT_HINTS = (" CR-", "/CR/", "NEFT CR", "RTGS CR", "DEPOSIT", "SALARY", "INT.PD", "REFUND", "REVERSAL")


def parse_text(text: str) -> ParsedStatement | None:
    out = ParsedStatement(bank=detect_bank(text), account_last4=detect_account_last4(text), layout="pdf-text")
    m = _OPENING_RE.search(text)
    opening: Decimal | None = parse_amount(m.group(1)) if m else None
    marked: list[bool] = []  # per row: the amount carried a Cr/Dr mark, so its direction is certain
    last_was_txn = False

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _LINE_RE.match(line)
        txn_date = parse_date(match.group("date")) if match else None
        if not match or txn_date is None:
            upper = line.upper()
            if last_was_txn and out.rows and not upper.startswith(_FOOTER_HINTS) and not re.search(r"\d+\.\d{2}\s*$", line):
                out.rows[-1].narration = f"{out.rows[-1].narration} {line}"
            else:
                last_was_txn = False
            continue

        rest = match.group("rest")
        ref = None
        ref_match = _TRAILING_REF_DATE.search(rest)
        if ref_match:
            ref = ref_match.group("ref")
            rest = rest[: ref_match.start()]
        else:
            rest = _TRAILING_DATE.sub("", rest)

        amount = abs(parse_amount(match.group("amount")) or Decimal(0))
        balance = parse_amount(match.group("balance"))
        if balance is not None and (match.group("bal_flag") or "").upper() == "DR":
            balance = -balance
        if amount == 0:
            continue

        flag = (match.group("amt_flag") or "").upper()
        if flag:
            direction = "credit" if flag == "CR" else "debit"
        else:  # a guess from the words; the running balance decides below when there is one
            direction = "credit" if any(h in rest.upper() for h in _CREDIT_HINTS) else "debit"
        if ref and set(ref) <= {"0"}:
            ref = None
        out.rows.append(RawTxn(txn_date, rest.strip(), amount, direction, balance, ref))
        marked.append(bool(flag))
        last_was_txn = True

    if not out.rows:
        return None
    if not all(marked):
        _directions_from_balance(out.rows, marked, opening)
    return out.finalize()


def _fits(rows: list[RawTxn]) -> int:
    """Steps where the running balance moves by exactly the row's amount, reading the rows in this order."""
    return sum(
        p.balance is not None and r.balance is not None and abs(r.balance - p.balance) == r.amount
        for p, r in zip(rows, rows[1:], strict=False)
    )


def _directions_from_balance(rows: list[RawTxn], marked: list[bool], opening: Decimal | None) -> None:
    """Unmarked rows: credit if the balance went up since the transaction before it, in time order.
    Comparing with the line printed above would get every row wrong on a newest-first statement."""
    order = range(len(rows) - 1, -1, -1) if _fits(rows[::-1]) > _fits(rows) else range(len(rows))
    prev = opening  # the balance before the oldest transaction, if the statement prints it
    for i in order:
        row = rows[i]
        if not marked[i] and prev is not None and row.balance is not None:
            row.direction = "credit" if row.balance > prev else "debit"
        if row.balance is not None:
            prev = row.balance
