from decimal import Decimal

import pytest
from helpers import MONTH1, MONTH2, cub_csv, hdfc_xlsx

from tracker import service
from tracker.importer import NeedsAccount, import_file
from tracker.parsers import parse_statement
from tracker.parsers.base import parse_amount, parse_date
from tracker.parsers.pdf_text import parse_text


def test_hdfc_xlsx_layout_is_detected(tmp_path):
    parsed = parse_statement(hdfc_xlsx(tmp_path / "s.xlsx", MONTH1))
    assert parsed.bank == "HDFC"
    assert parsed.account_last4 == "1234"
    assert len(parsed.rows) == len(MONTH1)
    first = parsed.rows[0]
    assert (first.direction, first.amount, first.balance) == ("debit", Decimal("450.0"), Decimal("49550.0"))
    salary = parsed.rows[2]
    assert (salary.direction, salary.amount) == ("credit", Decimal("85000.0"))
    assert parsed.rows[6].ref_no is None  # all-zero ref treated as missing


def test_cub_amount_plus_drcr_layout(tmp_path):
    path = cub_csv(
        tmp_path / "cub.csv",
        [
            ("01-04-2024", "UPI/DR/412345678901/SWIGGY/YESB/swiggy@yesbank/Pay", "1,250.00", "Dr", "20,000.00 Cr"),
            ("02-04-2024", "NEFT/N123456789/ACME TECH/SALARY", "50,000.00", "Cr", "70,000.00 Cr"),
        ],
    )
    parsed = parse_statement(path)
    assert parsed.bank == "CUB"
    assert parsed.account_last4 == "9876"
    assert [(r.direction, r.amount) for r in parsed.rows] == [("debit", Decimal("1250.00")), ("credit", Decimal("50000.00"))]


def test_account_auto_matched_by_last4(tmp_path):
    service.create_account(name="CUB", bank="CUB", last4="9876")
    hdfc = service.create_account(name="HDFC", bank="HDFC", last4="1234")
    result = import_file(hdfc_xlsx(tmp_path / "s.xlsx", MONTH1), use_llm=False)
    assert result.account_id == hdfc["id"]


def test_unknown_account_asks(tmp_path):
    service.create_account(name="A", bank="HDFC", last4="1111")
    service.create_account(name="B", bank="HDFC", last4="2222")
    with pytest.raises(NeedsAccount):
        import_file(hdfc_xlsx(tmp_path / "s.xlsx", MONTH1), use_llm=False)


def test_same_file_twice_is_rejected(tmp_path):
    service.create_account(name="HDFC", bank="HDFC", last4="1234")
    path = hdfc_xlsx(tmp_path / "s.xlsx", MONTH1)
    first = import_file(path, use_llm=False)
    second = import_file(path, use_llm=False)
    assert first.n_new == len(MONTH1)
    assert second.duplicate_file
    assert service.list_transactions()["total"] == len(MONTH1)


def test_overlapping_statements_dedupe_rows(tmp_path):
    service.create_account(name="HDFC", bank="HDFC", last4="1234")
    import_file(hdfc_xlsx(tmp_path / "apr.xlsx", MONTH1), use_llm=False)
    overlap = import_file(hdfc_xlsx(tmp_path / "apr_may.xlsx", MONTH1[-2:] + MONTH2), use_llm=False)
    assert overlap.n_new == len(MONTH2)
    assert overlap.n_duplicates == 2
    assert service.list_transactions()["total"] == len(MONTH1) + len(MONTH2)


def test_delete_statement_undoes_import(tmp_path):
    service.create_account(name="HDFC", bank="HDFC", last4="1234")
    result = import_file(hdfc_xlsx(tmp_path / "apr.xlsx", MONTH1), use_llm=False)
    service.delete_statement(result.statement_id)
    assert service.list_transactions()["total"] == 0


def test_parse_amount_and_date():
    assert parse_amount("1,234.50") == Decimal("1234.50")
    assert parse_amount("250.00 Dr") == Decimal("-250.00")
    assert parse_amount("(99.00)") == Decimal("-99.00")
    assert parse_amount("") is None and parse_amount("-") is None
    assert parse_date("01/04/24").isoformat() == "2024-04-01"
    assert parse_date("01-Apr-2024").isoformat() == "2024-04-01"
    assert parse_date("2024-04-01 10:15:00").isoformat() == "2024-04-01"
    assert parse_date("Opening Balance") is None


def test_pdf_text_fallback_infers_direction_from_balance():
    text = """HDFC BANK Ltd.
Account No : 50100123451234
Opening Balance : 10,000.00
Date Narration Chq./Ref.No. Value Dt Withdrawal Amt. Deposit Amt. Closing Balance
01/04/24 UPI-SWIGGY-SWIGGY@ICICI-ICIC0DC0099- 0000412345678901 01/04/24 450.00 9,550.00
412345678901-UPI
03/04/24 NEFT CR-SBIN0001234-ACME TECHNOLOGIES SBINN52024040312345 03/04/24 85,000.00 94,550.00
Page 1 of 2
"""
    parsed = parse_text(text)
    assert parsed.bank == "HDFC" and parsed.account_last4 == "1234"
    assert [(r.direction, r.amount) for r in parsed.rows] == [("debit", Decimal("450.00")), ("credit", Decimal("85000.00"))]
    assert parsed.rows[0].narration.endswith("412345678901-UPI")
    assert parsed.rows[0].ref_no == "0000412345678901"


def test_pdf_text_uses_cr_dr_marks_on_a_newest_first_statement():
    # IOB's other layout: newest first, "Dr"/"Cr" stuck to the amount, Indian digit grouping.
    text = """INDIAN OVERSEAS BANK
Account Number : 123401000005678
DATE PARTICULARS CHQ.NO. WITHDRAWALS DEPOSITS BALANCE
31-03-2024 UPI/412345678904/DR/UBER INDIA/UTIB/uber 200.00Dr 1,39,000.00
10-03-2024 IMPS/412345678902/FROM RAMESH KUMAR/rent share 300.00Cr 1,39,200.00
01-03-2024 NEFT/HDFC0001234/ACME TECHNOLOGIES PVT LTD/SALARY 50,000.00Cr 1,38,900.00
01-03-2024 UPI/412345678901/DR/KUMAR STORES/SBIN/kumar 500.00Dr 88,900.00
"""
    parsed = parse_text(text)
    assert parsed.bank == "IOB" and parsed.account_last4 == "5678"
    assert [(r.direction, r.amount, r.balance) for r in parsed.rows] == [  # oldest first
        ("debit", Decimal("500.00"), Decimal("88900.00")),
        ("credit", Decimal("50000.00"), Decimal("138900.00")),
        ("credit", Decimal("300.00"), Decimal("139200.00")),  # the mark wins over the words
        ("debit", Decimal("200.00"), Decimal("139000.00")),
    ]


def test_pdf_text_reads_the_balance_in_time_order_when_newest_first():
    # No Cr/Dr marks: each row's direction comes from the balance before it in time, not the line above it.
    text = """Statement of account
Date Narration Amount Balance
31/03/24 UPI-UBER INDIA SYSTEMS-UBER@AXISBANK 200.00 39,000.00
10/03/24 UPI-SWIGGY-SWIGGY@ICICI 300.00 39,200.00
01/03/24 IMPS-RAMESH KUMAR-RENT SHARE 30,000.00 39,500.00
01/03/24 UPI-KUMAR STORES-KUMARSTORES@OKSBI 500.00 9,500.00
"""
    parsed = parse_text(text)
    assert [(r.direction, r.amount) for r in parsed.rows] == [
        ("debit", Decimal("500.00")), ("credit", Decimal("30000.00")), ("debit", Decimal("300.00")), ("debit", Decimal("200.00")),
    ]


# ── Indian Overseas Bank: newest row first, account number before its label ───

IOB_ROWS = [  # oldest first: (date, particulars, debit, credit, balance)
    ("01-Mar-24", "UPI/412345678901/DR/KUMAR STORES/SBIN/kumarstores@oksbi", 500.00, None, 9500.00),
    ("01-Mar-24", "NEFT/HDFC0001234/ACME TECHNOLOGIES PVT LTD/SALARY", None, 50000.00, 59500.00),
    ("10-Mar-24", "UPI/412345678902/DR/SWIGGY/YESB/swiggy@yesbank", 300.00, None, 59200.00),
    ("31-Mar-24", "IMPS/412345678903/TO HDFC BANK/RENT", 20000.00, None, 39200.00),
    ("31-Mar-24", "UPI/412345678904/DR/UBER INDIA/UTIB/uber@axisbank", 200.00, None, 39000.00),
]


def test_iob_statement_is_read_oldest_first(tmp_path):
    from helpers import iob_csv

    parsed = parse_statement(iob_csv(tmp_path / "iob.csv", IOB_ROWS))
    # The header's IFSC (IOBA0...) wins over the HDFC0... IFSC in a narration further down.
    assert parsed.bank == "IOB"
    assert parsed.account_last4 == "5678"  # not the customer ID, not the phone number
    assert [r.balance for r in parsed.rows] == [Decimal(str(r[4])) for r in IOB_ROWS]
    assert [r.direction for r in parsed.rows] == ["debit", "credit", "debit", "debit", "debit"]
    assert (parsed.period_start.isoformat(), parsed.period_end.isoformat()) == ("2024-03-01", "2024-03-31")


def test_bank_is_the_one_named_first():
    from tracker.parsers.base import detect_account_last4, detect_bank

    assert detect_bank("HDFC BANK Ltd.\n... NEFT-CIUB0000123-CITY UNION BANK ...") == "HDFC"
    assert detect_bank("CITY UNION BANK LIMITED\n... UPI-HDFC0MERUPI ...") == "CUB"
    assert detect_bank("IFS Code : IOBA0001234\n... NEFT/HDFC0001234/... HDFC BANK") == "IOB"
    assert detect_bank("nothing here") is None
    assert detect_account_last4("Account No : 50100123451234") == "1234"
    assert detect_account_last4("Customer ID : 87654321\n: 123401000005678\nAccount No\n: A TEST USER") == "5678"
    assert detect_account_last4("Account No : A TEST USER, Customer ID 87654321") is None  # too short to be an account


def test_rows_without_a_balance_are_put_in_date_order():
    from datetime import date

    from tracker.parsers.base import ParsedStatement, RawTxn

    rows = [RawTxn(date(2024, 3, d), "X", Decimal("10"), "debit") for d in (20, 12, 3)]
    assert [r.txn_date.day for r in ParsedStatement(rows=rows).finalize().rows] == [3, 12, 20]


def test_a_wrong_saved_account_number_can_be_corrected(tmp_path, fake_llm):
    from helpers import iob_csv

    from tracker.importer import AccountMismatch

    # Saved with the last 4 digits of some other number on the statement (its account number ends 5678).
    acct = service.create_account(name="Savings IOB", bank="IOB", last4="9999")
    path = iob_csv(tmp_path / "iob.csv", IOB_ROWS)
    with pytest.raises(NeedsAccount):  # can't be matched on its own
        import_file(path, classifier=fake_llm)
    with pytest.raises(AccountMismatch) as exc:  # you chose it: refused, with what's needed to correct it
        import_file(path, account_id=acct["id"], classifier=fake_llm)
    e = exc.value
    assert (e.last4, e.account_id, e.account_name, e.saved_last4, e.match) == ("5678", acct["id"], "Savings IOB", "9999", None)
    r = import_file(path, account_id=acct["id"], classifier=fake_llm, fix_last4=True)
    assert r.account_id == acct["id"] and r.n_new == len(IOB_ROWS)
    assert next(a for a in service.list_accounts() if a["id"] == acct["id"])["last4"] == "5678"
    # A re-download (a different file, the same account) is now matched on its own.
    again = import_file(iob_csv(tmp_path / "again.csv", IOB_ROWS, account_no="999901000005678"), classifier=fake_llm)
    assert again.account_id == acct["id"] and again.n_duplicates == len(IOB_ROWS)


def test_correcting_never_gives_two_accounts_one_number(tmp_path, fake_llm):
    from helpers import iob_csv

    from tracker.importer import AccountMismatch

    right = service.create_account(name="IOB Savings", bank="IOB", last4="5678")
    wrong = service.create_account(name="Savings IOB", bank="IOB", last4="9999")
    with pytest.raises(AccountMismatch) as exc:  # the account that has the number is offered instead
        import_file(iob_csv(tmp_path / "iob.csv", IOB_ROWS), account_id=wrong["id"], classifier=fake_llm, fix_last4=True)
    assert exc.value.match == (right["id"], "IOB Savings")
    assert next(a for a in service.list_accounts() if a["id"] == wrong["id"])["last4"] == "9999"


def test_iob_import_balances_add_up(tmp_path, fake_llm):
    from helpers import iob_csv

    from tracker import flow

    acct = service.create_account(name="IOB Savings", bank="IOB", last4="5678")
    r = import_file(iob_csv(tmp_path / "iob.csv", IOB_ROWS), classifier=fake_llm)
    assert r.account_id == acct["id"] and r.bank == "IOB" and r.n_new == len(IOB_ROWS)
    w = flow.where_it_went("month", "2024-03")
    # Two rows on the first and last day: the opening is before the first one, the closing after the last one.
    assert (w["balance"]["opening"], w["balance"]["closing"]) == (10000.0, 39000.0)
