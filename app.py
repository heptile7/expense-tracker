"""Expense tracker web app (FastAPI). Run: python app.py  ->  http://127.0.0.1:8765"""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))

import logging
import re
import subprocess
import time
import uuid

from fastapi import Body, FastAPI, File, Form, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.requests import HTTPConnection

import config
from tracker import advisor, backup, db, flow, insights, logs, profiles, projects, remote, service
from tracker.fetch import gmail, netbanking, secrets
from tracker.importer import AccountMismatch, NeedsAccount
from tracker.parsers import SUPPORTED, PasswordRequired, StatementError

LOG_FILE = logs.setup("app")
log = logging.getLogger("app")
access = logging.getLogger("app.requests")

db.init_db()
profiles.init_all()
app = FastAPI(title="Expense Tracker", docs_url="/api/docs", redoc_url=None, openapi_url="/api/openapi.json")
app.mount("/static", StaticFiles(directory=config.BASE_DIR / "static"), name="static")
templates = Jinja2Templates(directory=config.BASE_DIR / "templates")
log.info("Started: database %s, log %s", db.get_db_path().name, LOG_FILE)


class SignInMiddleware:
    """Every /api call except sign-in itself needs a signed-in person, and runs against their data only.

    The page and static files are open (they hold no data); the page shows the sign-in screen.
    """

    def __init__(self, asgi_app):
        self.app = asgi_app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        person = profiles.from_session(HTTPConnection(scope).cookies.get(profiles.COOKIE))
        path = scope["path"]
        if person is None and path.startswith("/api/") and not path.startswith("/api/auth/"):
            return await JSONResponse({"error": "Please sign in.", "signin": True}, status_code=401)(scope, receive, send)
        scope.setdefault("state", {})["profile"] = person
        with profiles.use(person):
            await self.app(scope, receive, send)


app.add_middleware(SignInMiddleware)  # added before the logging middleware, so it runs inside it and 401s are logged

# Polled every couple of seconds while a net banking window is open: keep it out of the log.
_QUIET_PATHS = {"/api/netbanking/session"}


@app.middleware("http")
async def _log_requests(request: Request, call_next):
    """One line per request: method, path, status and time. Never the query string (it can hold search text)."""
    started = time.perf_counter()
    path = request.url.path
    try:
        response = await call_next(request)
    except Exception:
        access.error("%s %s -> failed after %.0f ms", request.method, path, (time.perf_counter() - started) * 1000)
        raise
    if path.startswith("/static") or (path in _QUIET_PATHS and request.method == "GET"):
        return response
    ms = (time.perf_counter() - started) * 1000
    level = logging.ERROR if response.status_code >= 500 else logging.WARNING if response.status_code >= 400 else logging.INFO
    access.log(level, "%s %s -> %d (%.0f ms)", request.method, path, response.status_code, ms)
    return response


# ── Error mapping ─────────────────────────────────────────────────────────────


@app.exception_handler(service.NotFound)
async def _not_found(_: Request, exc: service.NotFound):
    return JSONResponse({"error": str(exc)}, status_code=404)


@app.exception_handler(ValueError)
async def _bad_request(_: Request, exc: ValueError):
    return JSONResponse({"error": str(exc)}, status_code=400)


@app.exception_handler(Exception)
async def _unexpected(request: Request, exc: Exception):
    log.exception("Unhandled error in %s %s", request.method, request.url.path)
    return JSONResponse({"error": f"Something went wrong ({type(exc).__name__}). Details are in data/logs/app.log."}, status_code=500)


# ── Page ──────────────────────────────────────────────────────────────────────


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return Response(status_code=204)  # the page has an inline icon; keeps 404s out of the log


# ── Home-screen app (PWA) ─────────────────────────────────────────────────────


@app.get("/manifest.webmanifest", include_in_schema=False)
def manifest():
    return FileResponse(config.BASE_DIR / "static" / "manifest.webmanifest", media_type="application/manifest+json")


@app.get("/sw.js", include_in_schema=False)
def service_worker():
    # At the site root, so it covers the whole app; never cached, so updates arrive straight away.
    return FileResponse(config.BASE_DIR / "static" / "sw.js", media_type="text/javascript",
                        headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


@app.get("/offline.html", include_in_schema=False)
def offline_page():
    return FileResponse(config.BASE_DIR / "static" / "offline.html", media_type="text/html")


@app.post("/share", include_in_schema=False)
def share_without_service_worker():
    """Statements shared from another app are normally caught by the service worker on the phone. If it
    isn't running yet, nothing is stored here: the page asks to open the app once and share again."""
    return RedirectResponse("/?shared=none#import", status_code=303)


@app.api_route("/", methods=["GET", "HEAD"], response_class=HTMLResponse)
def index(request: Request):
    # Version stamp so the browser fetches app.js/style.css again whenever they change.
    static = config.BASE_DIR / "static"
    version = int(max((static / f).stat().st_mtime for f in ("app.js", "style.css", "i18n.js", "i18n/ta.json")))
    return templates.TemplateResponse(request, "index.html", {"model": config.MODEL_ID, "v": version})


# ── Sign-in and people ────────────────────────────────────────────────────────


def _https(request: Request) -> bool:
    host = (request.headers.get("host") or "").split(":")[0]
    return request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https" or host.endswith(".ts.net")


def _direct_local(request: Request) -> bool:
    """A request made on this computer itself, not relayed by a proxy (Tailscale serve, a tunnel...)."""
    host = request.client.host if request.client else ""
    relayed = any(h in request.headers for h in ("x-forwarded-for", "x-forwarded-host", "forwarded", "tailscale-user-login"))
    # Opened as http://127.0.0.1:8765 or localhost, not by the computer's Tailscale name (*.ts.net).
    addressed = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]") in ("127.0.0.1", "localhost", "::1")
    return host in ("127.0.0.1", "::1", "localhost") and not relayed and addressed


def _signed_in(person: profiles.Profile) -> JSONResponse:
    response = JSONResponse({"me": person.public()})
    return response


def _with_session(response: JSONResponse, request: Request, person: profiles.Profile) -> JSONResponse:
    response.set_cookie(profiles.COOKIE, profiles.start_session(person), max_age=profiles.SESSION_DAYS * 86400,
                        httponly=True, samesite="lax", secure=_https(request), path="/")
    return response


def _me(request: Request) -> profiles.Profile:
    return request.state.profile


def _require_owner(request: Request) -> None:
    if not _me(request).is_owner:
        raise PermissionError("Only the person who set up the app can do this.")


@app.exception_handler(PermissionError)
async def _forbidden(_: Request, exc: PermissionError):
    return JSONResponse({"error": str(exc)}, status_code=403)


@app.get("/api/auth/state")
def auth_state(request: Request):
    me = _me(request)
    return {
        "setup_needed": profiles.setup_needed(),
        "can_setup": _direct_local(request),
        "on_this_computer": _direct_local(request),
        "me": me.public() if me else None,
        "people": [{"id": p.id, "name": p.name, "is_owner": p.is_owner} for p in profiles.list_profiles()],
    }


@app.post("/api/auth/setup")
def auth_setup(request: Request, body: dict = Body(...)):
    """First run: whoever sits at this computer names themselves and picks a PIN; the existing data becomes theirs."""
    if not profiles.setup_needed():
        raise ValueError("Sign-in is already set up.")
    if not _direct_local(request):
        raise PermissionError("Set up sign-in on the computer that runs the app first.")
    person = profiles.create_owner(str(body.get("name") or ""), str(body.get("pin") or ""))
    return _with_session(_signed_in(person), request, person)


@app.post("/api/auth/signin")
def auth_signin(request: Request, body: dict = Body(...)):
    try:
        person = profiles.check_pin(int(body.get("profile_id") or 0), str(body.get("pin") or ""))
    except profiles.AuthError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    return _with_session(_signed_in(person), request, person)


@app.post("/api/auth/signout")
def auth_signout(request: Request):
    profiles.end_session(request.cookies.get(profiles.COOKIE))
    response = JSONResponse({"ok": True})
    response.delete_cookie(profiles.COOKIE, path="/")
    return response


def _owner() -> profiles.Profile | None:
    return next((p for p in profiles.list_profiles() if p.is_owner), None)


@app.post("/api/auth/forgot")
def auth_forgot(request: Request, body: dict = Body(...)):
    """Forgot PIN. On this computer: a one-time code goes into RESET-PIN.txt in the data folder (which opens).
    On a phone: ask the owner, who can set a new PIN in Settings > People."""
    try:
        person = profiles.get(int(body.get("profile_id") or 0))
    except profiles.AuthError:
        raise service.NotFound("No such person") from None
    owner = _owner()
    if not _direct_local(request):
        if person.is_owner:
            return {"method": "on_computer"}
        return {"method": "ask_owner", "owner": owner.name if owner else None}
    path = profiles.start_reset(person.id)
    if sys.platform == "win32":
        try:  # show the file in File Explorer on this computer
            subprocess.Popen(["explorer", f"/select,{path}"])  # noqa: S603, S607
        except OSError:
            pass
    return {"method": "file", "file": path.name, "folder": str(path.parent)}


@app.post("/api/auth/reset")
def auth_reset(request: Request, body: dict = Body(...)):
    if not _direct_local(request):
        raise PermissionError("Reset a PIN with a code only on the computer that runs the app.")
    try:
        person = profiles.finish_reset(int(body.get("profile_id") or 0), str(body.get("code") or ""), str(body.get("pin") or ""))
    except profiles.AuthError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    return _with_session(_signed_in(person), request, person)


@app.post("/api/auth/add-person")
def auth_add_person(request: Request, body: dict = Body(...)):
    """Add someone from the sign-in screen, then sign them in. On the computer that runs the app no approval is
    needed (forgot-PIN trusts it the same way); from a phone the owner's PIN approves."""
    owner = _owner()
    if owner is None:
        raise ValueError("Set up sign-in first.")
    if not _direct_local(request):
        try:
            profiles.check_pin(owner.id, str(body.get("owner_pin") or ""))
        except profiles.AuthError as exc:
            return JSONResponse({"error": f"{owner.name}'s PIN: {exc}", "owner_pin": True}, status_code=401)
    person = profiles.create_profile(str(body.get("name") or ""), str(body.get("pin") or ""))
    return _with_session(_signed_in(person), request, person)


@app.get("/api/people")
def people(request: Request):
    me = _me(request)
    everyone = profiles.list_profiles() if me.is_owner else [me]
    return [{**p.public(), "you": p.id == me.id} for p in everyone]


@app.post("/api/people")
def add_person(request: Request, body: dict = Body(...)):
    _require_owner(request)
    person = profiles.create_profile(str(body.get("name") or ""), str(body.get("pin") or ""))
    return {**person.public(), "you": False}


@app.patch("/api/people/{profile_id}")
def update_person(profile_id: int, request: Request, body: dict = Body(...)):
    """You can change your own name, PIN and language; the owner can also rename someone or reset their PIN."""
    me = _me(request)
    if profile_id != me.id:
        _require_owner(request)
    elif body.get("pin") is not None:
        try:
            profiles.check_pin(me.id, str(body.get("current_pin") or ""))
        except profiles.AuthError as exc:
            return JSONResponse({"error": f"Current PIN: {exc}"}, status_code=400)
    person = profiles.update_profile(profile_id, name=body.get("name"), pin=body.get("pin"), language=body.get("language"))
    response = JSONResponse({**person.public(), "you": person.id == me.id})
    if profile_id == me.id and body.get("pin") is not None:
        _with_session(response, request, person)  # a new PIN signs out other devices, but keeps you signed in here
    return response


# ── Phone access and backups (the owner, and changes only on this computer) ───


def _on_this_computer(request: Request, what: str) -> None:
    _require_owner(request)
    if not _direct_local(request):
        raise PermissionError(f"{what} only on the computer that runs the app.")


@app.get("/api/remote")
def remote_status(request: Request):
    _require_owner(request)
    return {**remote.status(), "on_this_computer": _direct_local(request)}


@app.post("/api/remote/{action}")
def remote_switch(action: str, request: Request):
    _on_this_computer(request, "Phone access can be turned on or off")
    if action not in ("on", "off"):
        raise service.NotFound(f"Unknown action {action}")
    return remote.turn_on() if action == "on" else remote.turn_off()


@app.get("/api/backup")
def backup_settings(request: Request):
    _require_owner(request)
    return {**backup.settings(), "on_this_computer": _direct_local(request)}


@app.put("/api/backup")
def backup_folder(request: Request, body: dict = Body(...)):
    _on_this_computer(request, "The backup folder can be chosen")
    return backup.set_folder(body.get("folder"))


@app.post("/api/backup/run")
def backup_now(request: Request):
    _require_owner(request)
    return backup.run()


@app.get("/api/meta")
def meta():
    return {
        "categories": service.list_categories(include_inactive=True),
        "accounts": service.list_accounts(),
        "months": service.available_months(),
        "model": config.MODEL_ID,
        "claude_key_set": bool(os.getenv("ANTHROPIC_API_KEY")),
        "categorizer": service.categorizer_settings(),
        "project_parts": config.PROJECT_PARTS,
    }


@app.get("/api/dashboard")
def dashboard(month: str | None = None, account_id: int | None = None):
    return service.dashboard(month, account_id)


@app.get("/api/overview")
def overview(period: str = "month", month: str | None = None, account_id: int | None = None):
    return insights.overview(period, month, account_id)


# ── Money plan & budgets ─────────────────────────────────────────────────────


@app.get("/api/where")
def where(period: str = "month", month: str | None = None, account_id: int | None = None):
    """Where the money went: all money in and out for the period, one-offs, and what isn't explained yet."""
    return flow.where_it_went(period, month, account_id)


@app.get("/api/plan")
def get_plan():
    return advisor.latest_plan() or {}


@app.post("/api/plan")
def create_plan(body: dict = Body(default={})):
    return advisor.create_plan(use_claude=bool(body.get("use_claude", True)))


@app.post("/api/plan/{plan_id}/apply-budgets")
def apply_plan_budgets(plan_id: int):
    return {"applied": advisor.apply_budgets(plan_id)}


@app.get("/api/budgets")
def budgets():
    return service.list_budgets()


@app.put("/api/budgets/{category_id}")
def set_budget(category_id: int, body: dict = Body(...)):
    value = body.get("monthly")
    return service.set_budget(category_id, float(value) if value not in (None, "") else None)


# ── Projects ──────────────────────────────────────────────────────────────────


@app.post("/api/projects")
def create_project(body: dict = Body(...)):
    return projects.create(body.get("name", ""), body.get("parts") or [])


@app.get("/api/projects/{project_id}/candidates")
def project_candidates(project_id: int, start_date: str, end_date: str, account_id: int | None = None):
    return projects.candidates(project_id, start_date, end_date, account_id)


@app.post("/api/projects/{project_id}/apply")
def apply_project(project_id: int, body: dict = Body(...)):
    part, account = body.get("part_id"), body.get("account_id")
    return projects.apply(project_id, body.get("start_date") or "", body.get("end_date") or "",
                          [int(i) for i in body.get("ids", [])], int(part) if part else None, int(account) if account else None)


# ── Transactions ──────────────────────────────────────────────────────────────


@app.get("/api/transactions")
def transactions(
    q: str | None = None, month: str | None = None, account_id: int | None = None, category_id: int | None = None,
    source: str | None = None, direction: str | None = None, needs_review: bool = False, merchant_key: str | None = None,
    start_date: str | None = None, end_date: str | None = None, sort: str = "date_desc", limit: int = 100, offset: int = 0,
):
    return service.list_transactions(
        limit=min(limit, 1000), offset=offset, sort=sort, q=q, month=month, account_id=account_id,
        category_id=category_id, source=source, direction=direction, needs_review=needs_review, merchant_key=merchant_key,
        start_date=start_date, end_date=end_date,
    )


@app.get("/api/transactions/{txn_id}")
def transaction(txn_id: int):
    return service.get_transaction(txn_id)


@app.patch("/api/transactions/{txn_id}")
def update_transaction(txn_id: int, body: dict = Body(...)):
    out = {}
    if "note" in body:
        out["note"] = service.set_note(txn_id, body.get("note"))
    if body.get("category_id") is not None:
        out["category"] = service.set_category(txn_id, int(body["category_id"]), body.get("scope", "merchant"))
    return out


@app.post("/api/transactions/accept")
def accept(body: dict = Body(...)):
    return service.accept_categories([int(i) for i in body.get("ids", [])])


@app.post("/api/recategorize")
def recategorize(body: dict = Body(default={})):
    return service.recategorize(body.get("scope", "uncategorized"))


# ── Import ────────────────────────────────────────────────────────────────────


@app.post("/api/import")
def import_statement(
    file: UploadFile = File(...),
    account_id: int | None = Form(None),
    password: str | None = Form(None),
    remember_password: bool = Form(False),
    fix_last4: bool = Form(False),
):
    """fix_last4: you confirmed account_id is this statement's account, so its saved last 4 digits are corrected."""
    name = os.path.basename(file.filename or "statement")
    if os.path.splitext(name)[1].lower() not in SUPPORTED:
        return JSONResponse({"error": "Unsupported file type. Use .xls, .xlsx, .csv or .pdf"}, status_code=400)
    upload_dir = profiles.inbox_dir() / "uploads"
    upload_dir.mkdir(parents=True, exist_ok=True)
    path = upload_dir / f"{uuid.uuid4().hex[:8]}_{re.sub(r'[^A-Za-z0-9._-]', '_', name)}"
    path.write_bytes(file.file.read())

    candidates: list[str | None] = [password] if password else []
    if not password:
        ids = [account_id] if account_id else [a["id"] for a in service.list_accounts()]
        candidates += [p for p in (secrets.get_pdf_password(i) for i in ids) if p]
        candidates.append(None)
    keep = False
    try:
        last_exc: Exception | None = None
        for pw in candidates:
            try:
                result = service.import_file(path, account_id, pw, name, fix_last4=fix_last4)
                break
            except PasswordRequired as exc:
                last_exc = exc
        else:
            log.warning("Upload (%s) needs a PDF password (%s)", path.suffix, "wrong one given" if password else "none given")
            return JSONResponse(
                {"error": str(last_exc), "needs_password": True, "wrong_password": bool(password)}, status_code=409
            )
        if password and remember_password and result.account_id:
            secrets.set_pdf_password(result.account_id, password)
            log.info("Saved a PDF password for account %s in the credential store", result.account_id)
        keep = not result.duplicate_file
        return result.as_dict()
    except NeedsAccount as exc:
        log.warning("Upload (%s) needs an account choice: %s", path.suffix, type(exc).__name__)
        body = {"error": str(exc), "needs_account": True, "bank": exc.bank, "last4": exc.last4, "kind": exc.kind}
        if isinstance(exc, AccountMismatch):  # the page offers to correct the account's number, or the account that has it
            body["mismatch"] = {
                "account_id": exc.account_id, "account": exc.account_name, "saved_last4": exc.saved_last4,
                "match": {"id": exc.match[0], "name": exc.match[1]} if exc.match else None,
            }
        return JSONResponse(body, status_code=409)
    except StatementError as exc:
        log.warning("Upload (%s) could not be read: %s", path.suffix, exc)
        return JSONResponse({"error": str(exc)}, status_code=422)
    finally:
        if not keep:
            path.unlink(missing_ok=True)


@app.get("/api/statements")
def statements():
    return service.list_statements()


@app.delete("/api/statements/{statement_id}")
def delete_statement(statement_id: int):
    return service.delete_statement(statement_id)


# ── Rules ─────────────────────────────────────────────────────────────────────


@app.get("/api/rules")
def rules(source: str | None = None, q: str | None = None):
    return service.list_rules(source, q)


@app.post("/api/rules")
def create_rule(body: dict = Body(...)):
    return service.create_rule(
        body.get("pattern", ""), int(body["category_id"]), body.get("match_type", "contains"), body.get("direction", "any")
    )


@app.patch("/api/rules/{rule_id}")
def update_rule(rule_id: int, body: dict = Body(...)):
    cat = body.get("category_id")
    return service.update_rule(
        rule_id, int(cat) if cat is not None else None, body.get("pattern"), body.get("match_type"), body.get("direction")
    )


@app.delete("/api/rules/{rule_id}")
def delete_rule(rule_id: int):
    return service.delete_rule(rule_id)


# ── Categories ────────────────────────────────────────────────────────────────


@app.get("/api/categories")
def categories():
    return service.list_categories(include_inactive=True)


@app.post("/api/categories")
def create_category(body: dict = Body(...)):
    parent = body.get("parent_id")
    return service.create_category(body.get("name", ""), body.get("kind", "expense"), None, body.get("description"),
                                   int(parent) if parent else None, body.get("grp") or None)


@app.patch("/api/categories/{category_id}")
def update_category(category_id: int, body: dict = Body(...)):
    return service.update_category(category_id, **body)


@app.post("/api/categories/{category_id}/merge")
def merge_category(category_id: int, body: dict = Body(...)):
    return service.merge_categories(category_id, int(body["target_id"]))


# ── Accounts ──────────────────────────────────────────────────────────────────


@app.get("/api/accounts")
def accounts():
    out = service.list_accounts()
    for a in out:
        a["has_pdf_password"] = secrets.has_pdf_password(a["id"])
    return out


@app.post("/api/accounts")
def create_account(body: dict = Body(...)):
    return service.create_account(**body)


@app.patch("/api/accounts/{account_id}")
def update_account(account_id: int, body: dict = Body(...)):
    return service.update_account(account_id, **body)


@app.delete("/api/accounts/{account_id}")
def delete_account(account_id: int):
    secrets.delete_pdf_password(account_id)
    return service.delete_account(account_id)


@app.put("/api/accounts/{account_id}/pdf-password")
def set_pdf_password(account_id: int, body: dict = Body(...)):
    pw = (body.get("password") or "").strip()
    if not pw:
        secrets.delete_pdf_password(account_id)
        return {"saved": False}
    secrets.set_pdf_password(account_id, pw)
    return {"saved": True}


# ── Gmail & Claude usage ─────────────────────────────────────────────────────


@app.get("/api/gmail/status")
def gmail_status():
    return gmail.status()


@app.post("/api/gmail/connect")
def gmail_connect():
    try:
        return gmail.connect()
    except FileNotFoundError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


@app.post("/api/gmail/disconnect")
def gmail_disconnect():
    gmail.disconnect()
    return gmail.status()


@app.post("/api/gmail/sync")
def gmail_sync(body: dict = Body(default={})):
    try:
        return gmail.sync(body.get("account_id"))
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


# ── Assisted net banking ─────────────────────────────────────────────────────


@app.get("/api/netbanking/banks")
def netbanking_banks():
    return netbanking.banks_info()


@app.put("/api/netbanking/banks/{bank}")
def netbanking_set_bank(bank: str, body: dict = Body(...)):
    if bank not in netbanking.BANKS:
        raise service.NotFound(f"Unknown bank {bank}")
    netbanking.set_login_url(bank, body.get("login_url", ""))
    return netbanking.banks_info()


@app.delete("/api/netbanking/banks/{bank}/route")
def netbanking_forget_route(bank: str, kind: str = "bank"):
    netbanking.forget_route(netbanking.route_profile(bank, card=kind == "credit_card"))
    return netbanking.banks_info()


@app.post("/api/netbanking/session")
def netbanking_start(body: dict = Body(...)):
    return netbanking.start_session(int(body["account_id"]))


@app.get("/api/netbanking/session")
def netbanking_status():
    return netbanking.session_status() or {"state": "none"}


@app.post("/api/netbanking/session/{action}")
def netbanking_action(action: str, body: dict = Body(default={})):
    if action == "replay":
        return netbanking.session_command("replay", start=body.get("start"), end=body.get("end"))
    if action == "record_stop":
        return netbanking.session_command("record_stop", save=bool(body.get("save", True)))
    if action == "close":  # logs out of the bank first; force closes even if it couldn't
        return netbanking.session_command("close", force=bool(body.get("force")))
    if action == "record_start":
        return netbanking.session_command(action)
    raise service.NotFound(f"Unknown action {action}")


@app.get("/api/settings/categorizer")
def get_categorizer(check: bool = False):
    return service.categorizer_settings(check_cli_login=check)


@app.put("/api/settings/categorizer")
def put_categorizer(body: dict = Body(...)):
    return service.set_categorizer_mode(body.get("mode", "auto"))


@app.get("/api/llm/usage")
def llm_usage():
    return service.llm_usage()


if __name__ == "__main__":
    import uvicorn

    # Started in the background (pythonw.exe at Windows sign-in) there is no console: give prints somewhere to go.
    if sys.stdout is None or sys.stderr is None:
        sys.stdout = sys.stderr = open(os.devnull, "w", encoding="utf-8")  # noqa: SIM115
    backup.start_scheduler()  # a weekly copy of everyone's data, once a backup folder is chosen
    # log_config=None: keep our logging setup instead of uvicorn's own (requests are logged by the middleware).
    # Only this computer can connect (config.HOST); phones come through Tailscale's relay on this computer,
    # whose X-Forwarded-For / -Proto headers are trusted from 127.0.0.1 only.
    uvicorn.run(app, host=config.HOST, port=config.PORT, log_config=None, proxy_headers=True, forwarded_allow_ips="127.0.0.1")
