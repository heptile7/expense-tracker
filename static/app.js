"use strict";

// ── Helpers ──────────────────────────────────────────────────────────────────
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const state = { meta: null, txnOffset: 0, txnMerchant: null, txnMerchantLabel: "", rulesSource: "user", dash: null };
const PAGE = 100;

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inr0 = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 });
const money = (v, whole = false) => (whole ? inr0 : inr).format(v || 0);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Dates and month names follow the chosen language (I18N.locale: en-IN or ta-IN); amounts stay ₹1,23,456.
const fmtDate = (iso) => new Date(iso + "T00:00:00").toLocaleDateString(I18N.locale, { day: "2-digit", month: "short", year: "numeric" });
const monthLabel = (m) => { const [y, mo] = m.split("-"); return new Date(+y, +mo - 1, 1).toLocaleDateString(I18N.locale, { month: "long", year: "numeric" }); };
const monthShort = (m) => { const [y, mo] = m.split("-"); return new Date(+y, +mo - 1, 1).toLocaleDateString(I18N.locale, { month: "short" }); };
const plural = (n, word) => `${n.toLocaleString("en-IN")} ${t(n === 1 ? word : `${word}s`)}`;
// ₹10.15 lakh for big totals, ₹23,300 below a lakh.
const lakh = (v) => (Math.abs(v) >= 100000 ? `${v < 0 ? "−" : ""}₹${(Math.abs(v) / 100000).toFixed(2).replace(/\.?0+$/, "")} ${t("lakh")}` : money(v, true));

async function api(method, url, body, isForm = false) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    if (isForm) opts.body = body;
    else { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  }
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && data?.signin) {
    showGate().catch(() => {});  // signed out elsewhere, or the session expired
  }
  if (!res.ok) {
    const detail = Array.isArray(data?.detail) ? data.detail.map((d) => d.msg).join("; ") : data?.detail;
    const err = new Error(data?.error || detail || res.statusText);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, ms = 4000) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const fail = (err) => toast(err.message || String(err), 6000);

function showTip(html, x, y) {
  const tip = $("#tooltip");
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
  if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
  tip.style.left = `${Math.max(8, left)}px`; tip.style.top = `${Math.max(8, top)}px`;
}
const hideTip = () => { $("#tooltip").hidden = true; };

function ask(dialog) {
  return new Promise((resolve) => {
    dialog.returnValue = "";
    dialog.addEventListener("close", () => resolve(dialog.returnValue || "cancel"), { once: true });
    dialog.showModal();
  });
}

// ── Meta & selects ───────────────────────────────────────────────────────────
const KIND_LABEL = { expense: "Expenses", income: "Income", transfer: "Transfers (not counted)" };

function categoryOptions(selectedId, { includeBlank = false, blankLabel = "" } = {}) {
  const cats = state.meta?.categories || [];
  let html = includeBlank ? `<option value="">${esc(blankLabel)}</option>` : "";
  for (const kind of ["expense", "income", "transfer"]) {
    const group = cats.filter((c) => c.kind === kind && (c.is_active || c.id === selectedId));
    if (!group.length) continue;
    html += `<optgroup label="${KIND_LABEL[kind]}">`;
    for (const c of group) html += `<option value="${c.id}"${c.id === selectedId ? " selected" : ""}>${c.parent_id ? "\u2003↳ " : ""}${esc(c.name)}</option>`;
    html += "</optgroup>";
  }
  return html;
}

function fillSelect(sel, options, keepFirst = true) {
  const current = sel.value;
  const first = keepFirst ? sel.options[0]?.outerHTML || "" : "";
  sel.innerHTML = first + options;
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
}

async function loadMeta() {
  state.meta = await api("GET", "/api/meta");
  const { accounts, months } = state.meta;
  const acctOpts = accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
  const monthOpts = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join("");
  ["#dash-account", "#f-account", "#imp-account"].forEach((s) => fillSelect($(s), acctOpts));
  fillSelect($("#f-month"), monthOpts);
  fillSelect($("#dash-month"), monthOpts, false);
  fillSelect($("#f-category"), categoryOptions(null));
  $("#rf-cat").innerHTML = categoryOptions(null);
}

async function refreshBadge() {
  try {
    const { total } = await api("GET", "/api/transactions?needs_review=true&limit=1");
    for (const b of [$("#review-badge"), $("#review-badge-m")]) { b.textContent = total; b.hidden = !total; }
  } catch { /* ignore */ }
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
const LOADERS = {
  dashboard: () => loadDashboard(),
  plan: () => loadPlan(),
  transactions: () => loadTxns(true),
  review: () => loadReview(),
  import: () => Promise.all([loadStatements(), loadNetbanking()]),
  rules: () => loadRules(),
  categories: () => loadCategories(),
  settings: () => Promise.all([loadPeople(), loadRemote(), loadBackup(), loadAccounts(), loadGmail(), loadUsage()]),
};

function showTab(name) {
  if (!LOADERS[name]) name = "dashboard";
  $$("#tabs button, #bottom-nav [data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${name}`));
  if (location.hash !== `#${name}`) history.replaceState(null, "", `#${name}`);
  hideTip();
  LOADERS[name]().catch(fail);
}
const currentTab = () => location.hash.slice(1) || "dashboard";
const reloadCurrent = () => LOADERS[currentTab()]?.().catch(fail);

// ── Dashboard ────────────────────────────────────────────────────────────────
state.period = "month";
const pct = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const signed = (v) => `${v < 0 ? "−" : ""}${money(Math.abs(v), true)}`;

async function loadDashboard() {
  const params = new URLSearchParams({ period: state.period });
  // Until you pick a month, let the server choose (the last full month, not one still in progress).
  if (state.dashMonthPicked && $("#dash-month").value) params.set("month", $("#dash-month").value);
  if ($("#dash-account").value) params.set("account_id", $("#dash-account").value);
  const [d, w] = await Promise.all([api("GET", `/api/overview?${params}`), api("GET", `/api/where?${params}`)]);
  state.dash = d;
  $("#dash-empty").hidden = d.has_data;
  $("#dash-body").hidden = !d.has_data;
  if (!d.has_data) return;
  $("#dash-month").value = d.period.end.slice(0, 7);
  $("#dash-month").hidden = d.period.kind === "all";  // everything: no month to pick
  const p = d.period;
  const soFar = p.in_progress ? t(" so far") : "";
  $("#t-spent").textContent = money(d.spent, true);
  $("#t-spent-sub").textContent = t("{period}{so_far} · {amount} a day", { period: p.label, so_far: soFar, amount: money(d.daily_average, true) }) +
    (d.projected_spend ? t(" · on pace for {amount}", { amount: money(d.projected_spend, true) }) : "") +
    (d.project_spent > 0 ? t(" · not counting {amount} on projects", { amount: money(d.project_spent, true) }) : "");
  $("#t-income").textContent = money(d.income, true);
  $("#t-income-sub").textContent = d.income_sources.slice(0, 2).map((x) => tc(x.name)).join(", ");
  $("#t-saved").textContent = signed(d.saved);
  $("#t-saved-sub").textContent = d.savings_rate == null ? t("No income recorded")
    : d.savings_rate < 0 ? t(p.in_progress ? "Spending is ahead of income so far" : "Spent more than came in")
    : t("{pct} of income", { pct: pct(d.savings_rate) }) + (d.project_spent > 0 ? t(" · before projects") : "");
  $("#t-invested").textContent = money(d.invested, true);
  $("#t-invested-sub").textContent = d.invest_rate == null || d.invest_rate > 1 ? t("Not counted as spending")
    : t("{pct} of income · not counted as spending", { pct: pct(d.invest_rate) });
  renderWhere(w);
  renderSplit(d);
  renderFacts(d.facts);
  renderCards(d.cards || []);
  renderProjects(d);
  renderCategoryTable(d);
  renderRecurring(d);
  renderMerchants(d.top_merchants);
  renderPeople(d);
  renderUnusual(d.unusual);
  $("#trend-title").textContent = p.kind === "all" ? t("Every month") : t("Last 12 months");
  renderTrend($("#chart-trend"), d.trend);
  renderYears(d.trend);
  const chain = state.meta?.categorizer?.chain || [];
  $("#dash-foot").textContent = t("Spending is net of refunds booked to the same category; transfers between your accounts and card bill payments aren't counted. ") +
    t("New payees are categorized by: {chain}.", { chain: chain.join(" → ") }) +
    (d.needs_review ? t(" {count} need a look in Review.", { count: plural(d.needs_review, "transaction") }) : "");
}

// ── Where the money went ─────────────────────────────────────────────────────
const WHERE_TOP = 10;

function whereRange(w) {
  return { start_date: w.period.start, end_date: w.period.end, range_label: w.period.label, account_id: $("#dash-account").value };
}

function categoryIdByName(name) {
  return (state.meta?.categories || []).find((c) => c.name === name)?.id;
}

function whereOpen(w, row) {
  if (row.kind === "card_bills") return showTab("import");
  const id = row.kind === "category" ? row.category_id
    : row.kind === "investments" ? categoryIdByName("Investments")
    : row.kind === "own_accounts" ? categoryIdByName("Self Transfer") : categoryIdByName("Credit Card Payment");
  openTxns({ ...whereRange(w), category_id: id, sort: "amount_desc" });
}

function renderWhere(w) {
  const p = w.period, several = p.months > 1;
  $("#where-period").textContent = p.label + (p.in_progress ? t(" so far") : "") +
    (p.months_in_period > 1 && Math.round(p.months) < p.months_in_period
      ? t(" · statements cover {n} of the {m} months", { n: Math.round(p.months), m: p.months_in_period }) : "");
  if (!w.money_out && !w.money_in) {
    $("#where-lead").textContent = t("Nothing came in or went out in this period.");
    ["#where-rows", "#where-unknown", "#where-oneoffs", "#where-from"].forEach((s) => { $(s).innerHTML = ""; });
    return;
  }
  const perMonth = (v) => (several && v != null ? t(" ({amount} a month)", { amount: lakh(v) }) : "");
  let lead = t("{out} went out{per_month} and {in} came in.", { out: `<b>${lakh(w.money_out)}</b>`, per_month: perMonth(w.out_per_month), in: `<b>${lakh(w.money_in)}</b>` });
  if (w.balance) {
    const ch = w.balance.change;
    lead += t(ch < 0 ? " Your bank balance went down by {amount}, from {from} to {to}" : " Your bank balance went up by {amount}, from {from} to {to}",
      { amount: `<b>${money(Math.abs(ch), true)}</b>`, from: money(w.balance.opening, true), to: money(w.balance.closing, true) });
    lead += w.check?.matches ? `<span class="ok">${t(": every rupee is accounted for.")}</span>`
      : t(". {amount} of that isn't accounted for: usually card spending not paid off yet, or a gap between statements.", { amount: money(Math.abs(w.check.gap), true) });
  }
  $("#where-lead").innerHTML = lead;

  const max = Math.max(...w.rows.map((r) => r.amount), 1);
  const rowHtml = (r, i) => {
    const subs = [r.unexplained ? t("not explained yet") : r.group === "project" ? t("project") : "",
      ...r.top_children.map((c) => `${tc(c.name)} ${money(c.amount, true)}`)].filter(Boolean).join(" · ");
    const cls = r.unexplained ? "unknown" : r.kind === "investments" ? "savings" : r.group === "project" ? "project" : "";
    return `<div class="where-row ${cls}" data-i="${i}"${i >= WHERE_TOP ? " hidden" : ""}>
      <button class="name" data-where="${i}" title="${esc(r.name)}"><span>${esc(r.name)}</span>
        ${subs ? `<span class="sub">${esc(subs)}</span>` : ""}</button>
      <div class="bar-cell"><div class="bar" style="width:${(r.amount / max) * 100}%"></div></div>
      <div class="num">${money(r.amount, true)}</div>
      <div class="num pm">${several && r.per_month != null ? money(r.per_month, true) : ""}</div>
      <div class="share">${pct(r.share)}</div></div>`;
  };
  $("#where-rows").innerHTML = `<div class="where-row head"><span>Went to</span><span class="bar-cell"></span><span class="num">Total</span>` +
    `<span class="num pm">${several ? "A month" : ""}</span><span class="share">Share</span></div>` + w.rows.map(rowHtml).join("") +
    (w.rows.length > WHERE_TOP ? `<button class="link where-toggle" id="where-all">${t("Show {n} more", { n: w.rows.length - WHERE_TOP })}</button>` : "");
  $$("[data-where]", $("#where-rows")).forEach((b) => b.addEventListener("click", () => whereOpen(w, w.rows[+b.dataset.where])));
  $("#where-all")?.addEventListener("click", (e) => {
    $$(".where-row[hidden]", $("#where-rows")).forEach((r) => { r.hidden = false; });
    e.target.remove();
  });

  // Not explained yet
  const u = w.unexplained;
  const fixButton = (it, i) => `<button class="link fix" data-fix="${i}">${esc(it.fix)} →</button>`;
  $("#where-unknown").innerHTML = u.items.length
    ? `<h3><span>Not explained yet</span><span class="hint">${t("{amount} · {pct} of what went out", { amount: money(u.amount, true), pct: pct(u.share) })}</span></h3>
       <div class="where-meter" role="img" aria-label="${pct(u.share)} not explained"><i style="width:${Math.min(100, (u.share || 0) * 100)}%"></i></div>
       <ul class="where-list">${u.items.map((it, i) => `<li><span>${esc(it.text)}</span><span class="amt">${money(it.amount, true)}</span>
         ${it.items ? `<ul>${it.items.map((m) => `<li><span class="payee" data-open="${m.id}" tabindex="0">${esc(m.payee)}</span>
           <span class="amt">${money(m.amount, true)}</span><span class="sub">${fmtDate(m.date)} · ${esc(tc(m.category))}: ${esc(m.why)}. ${t("Click to change it.")}</span></li>`).join("")}</ul>`
           : fixButton(it, i)}</li>`).join("")}</ul>`
    : `<h3><span>Not explained yet</span><span class="hint">nothing</span></h3><p class="hint">Everything that went out has a category.</p>`;
  $$("[data-fix]", $("#where-unknown")).forEach((b) => b.addEventListener("click", () => {
    const it = u.items[+b.dataset.fix];
    if (it.kind === "card_bills") showTab("import");
    else openTxns({ ...whereRange(w), category_id: it.category_id, sort: "amount_desc" });
  }));

  // One-off payments
  const regular = several && w.regular_per_month != null ? t("{amount} a month", { amount: money(w.regular_per_month, true) }) : money(w.regular_out, true);
  $("#where-oneoffs").innerHTML = w.one_offs.length
    ? `<h3><span>One-off payments</span><span class="hint">${t(w.project_out > 0 ? "{amount} · without them and projects, {regular} went out"
      : "{amount} · without them, {regular} went out", { amount: money(w.one_off_total, true), regular })}</span></h3>
       <ul class="where-list">${w.one_offs.map((o) => `<li><span class="payee" data-open="${o.id}" tabindex="0">${esc(o.payee)}</span>
         <span class="amt">${money(o.amount, true)}</span><span class="sub">${esc(tc(o.category))} · ${fmtDate(o.date)} · ${esc(o.why)}</span></li>`).join("")}</ul>`
    : `<h3><span>One-off payments</span><span class="hint">none</span></h3><p class="hint">No large payments outside your usual pattern (₹10,000 or more).</p>`;

  $("#where-from").textContent = w.came_from.length
    ? t("Came in: {list}.", { list: w.came_from.map((c) => `${tc(c.name)} ${lakh(c.amount)}`).join(" · ") }) : "";
}

function renderSplit(d) {
  const inc = d.income || 0;
  const overspent = d.saved < 0 || inc <= 0;
  const total = overspent ? d.needs + d.wants : inc;
  const parts = [["needs", t("Needs"), d.needs], ["wants", t("Wants"), d.wants]];
  if (!overspent) parts.push(["saved", t("Saved"), d.saved]);
  const bar = $("#split-bar");
  bar.setAttribute("aria-label", parts.map(([, l, v]) => `${l} ${money(v, true)}`).join(", "));
  bar.innerHTML = parts.filter(([, , v]) => v > 0).map(([k, l, v]) => {
    const share = total ? v / total : 0;
    return `<div class="part ${k}" style="flex: ${v} 1 0" data-k="${k}">${share >= 0.12 ? `${l} ${Math.round(share * 100)}%` : ""}</div>`;
  }).join("");
  $$(".part", bar).forEach((el) => {
    const [, l, v] = parts.find(([k]) => k === el.dataset.k);
    el.addEventListener("mousemove", (e) => showTip(`<div class="tt-title">${l}</div><div class="tt-row">${t("Amount")}<b>${money(v, true)}</b></div>` +
      (inc ? `<div class="tt-row">${t("Share of income")}<b>${pct(v / inc)}</b></div>` : ""), e.clientX, e.clientY));
    el.addEventListener("mouseleave", hideTip);
  });
  // Shares of income normally; of spending when more went out than came in.
  const share = (v) => (total ? ` (${pct(v / total)}${overspent ? t(" of spending") : ""})` : "");
  $("#split-legend").innerHTML =
    `<span class="key s1"></span>${t("Needs")} <b>${money(d.needs, true)}</b>${share(d.needs)}` +
    `<span class="key s2"></span>${t("Wants")} <b>${money(d.wants, true)}</b>${share(d.wants)}` +
    (overspent && inc > 0
      ? `<span class="key over"></span>${t("Overspent")} <b>${money(-d.saved, true)}</b> ${t("more than came in")}`
      : `<span class="key s3"></span>${t("Saved")} <b>${money(Math.max(d.saved, 0), true)}</b>${share(d.saved)}`);
}

function renderFacts(facts) {
  const icon = { good: "✓", warn: "!", info: "i" };
  $("#facts").innerHTML = facts.length
    ? facts.map((f) => `<li class="${f.tone}"><span class="icon" aria-label="${f.tone}">${icon[f.tone]}</span><span>${esc(f.text)}</span></li>`).join("")
    : `<li class="info"><span class="icon">i</span><span>Nothing unusual. Import more months to compare against your usual spending.</span></li>`;
}

const CARD_STATUS = {
  paid: ["Paid", "good"], due: ["To pay", ""], part_paid: ["Minimum paid", "medium"], overdue: ["Overdue", "high"],
  unknown: ["Amount due not found", ""], no_statement: ["No statement yet", ""],
};

function renderCards(cards) {
  $("#cards-card").hidden = !cards.length;
  if (!cards.length) return;
  const due = (c) => {
    if (!c.due_date) return "—";
    const when = c.status === "paid" ? "" : c.days_left > 1 ? t("in {n} days", { n: c.days_left }) : c.days_left === 1 ? t("tomorrow")
      : c.days_left === 0 ? t("today") : t("{n} days ago", { n: -c.days_left });
    return `${fmtDate(c.due_date)}${when ? `<div class="sub">${when}</div>` : ""}`;
  };
  $("#cards").innerHTML = miniTable(cards, [
    { h: "Card", f: (c) => nameCell(c.name, c.statement_date ? t("Statement {date} · {amount} spent", { date: fmtDate(c.statement_date), amount: money(c.spent, true) })
      : t("Import a card statement to see its bill")) },
    { h: "Bill", num: true, f: (c) => c.total_due == null ? "—"
      : `${money(c.total_due, true)}${c.min_due ? `<div class="sub">${t("minimum {amount}", { amount: money(c.min_due, true) })}</div>` : ""}` },
    { h: "Paid since", num: true, f: (c) => (c.statement_date ? money(c.paid, true) : "—") },
    { h: "Due", num: true, f: due },
    { h: "Status", f: (c) => { const [label, cls] = CARD_STATUS[c.status] || [c.status, ""]; return `<span class="pill ${cls}">${label}</span>`; } },
  ], "");
}

// ── Projects: one-off spending (building a house), kept apart from everyday spending ──
const projectCategories = () => (state.meta?.categories || []).filter((c) => !c.parent_id && c.grp === "project");

function renderProjects(d) {
  const list = d.projects || [];
  $("#projects-card").hidden = !list.length;
  if (!list.length) return;
  $("#projects").innerHTML = list.map((pr, i) => {
    const name = esc(tc(pr.name));
    if (!pr.payments) {
      return `<div class="project"><div class="project-head"><div class="project-name">${name}</div></div>
        <p class="hint">${t("No payments marked yet.")}</p>
        <div class="project-actions"><button class="link" data-proj-mark="${i}">${t("Mark its payments")} →</button></div></div>`;
    }
    const max = Math.max(...pr.parts.map((x) => x.amount), 1);
    const split = pr.parts.some((x) => !x.is_project);
    const parts = split ? pr.parts.map((x) => `<div class="where-row">
        <button class="name" data-proj-part="${x.id}"><span>${esc(x.is_project ? t("{name} (other)", { name: tc(pr.name) }) : tc(x.name))}</span></button>
        <div class="bar-cell"><div class="bar" style="width:${(Math.max(x.amount, 0) / max) * 100}%"></div></div>
        <div class="num">${money(x.amount, true)}</div><div class="share">${plural(x.count, "payment")}</div></div>`).join("") : "";
    const inPeriod = d.period.kind === "all" || pr.in_period === pr.total ? ""
      : `<div class="hint">${pr.in_period > 0 ? t("{amount} in {period}", { amount: money(pr.in_period, true), period: d.period.label })
        : t("Nothing in {period}", { period: d.period.label })}</div>`;
    const payees = pr.payees.length ? `<div class="project-payees">${t("Paid most to: {list}", {
      list: pr.payees.map((x) => `<span data-noi18n>${esc(x.name)}</span> ${money(x.amount, true)}`).join(" · ") })}</div>` : "";
    return `<div class="project">
      <div class="project-head"><div><div class="project-name">${name}</div>
        <div class="hint">${fmtDate(pr.first_date)} – ${fmtDate(pr.last_date)} · ${plural(pr.payments, "payment")}</div></div>
        <div class="project-total">${money(pr.total, true)}${inPeriod}</div></div>
      ${parts}${payees}
      <div class="project-actions"><button class="link" data-proj-see="${i}">${t("See its payments")} →</button>
        <button class="link" data-proj-mark="${i}">${t("Change which payments are in it")} →</button></div></div>`;
  }).join("");
  $$("[data-proj-see]", $("#projects")).forEach((b) => b.addEventListener("click", () => openTxns({ category_id: list[+b.dataset.projSee].id })));
  $$("[data-proj-part]", $("#projects")).forEach((b) => b.addEventListener("click", () => openTxns({ category_id: b.dataset.projPart })));
  $$("[data-proj-mark]", $("#projects")).forEach((b) => b.addEventListener("click", () => {
    const pr = list[+b.dataset.projMark];
    openProjectPanel({ id: pr.id, start: pr.first_date, end: pr.last_date, find: !!pr.first_date });
  }));
}

const proj = { data: null, account: "" };
const WHY = {
  in_project: () => t("in the project"),
  word: (it) => t("says {word}", { word: it.word }),
  large: () => t("₹10,000 or more"),
  only_here: () => t("paid only in these dates"),
};

function fillProjectSelect(selectedId) {
  const list = projectCategories();
  const isNew = !list.length || selectedId === "new";
  $("#pj-project").innerHTML = list.map((c) => `<option value="${c.id}"${c.id === selectedId ? " selected" : ""}>${esc(tc(c.name))}</option>`).join("") +
    `<option value="new"${isNew ? " selected" : ""}>${t("New project…")}</option>`;
  onProjectSelect();
}

function onProjectSelect() {
  const isNew = $("#pj-project").value === "new";
  $("#pj-name").hidden = $("#pj-parts").hidden = !isNew;
  $("#pj-name").required = isNew;
  if (isNew && !$("#pj-name").value) {
    $("#pj-name").value = t("House construction");
    $("#pj-parts").value = (state.meta?.project_parts || []).map((x) => tc(x)).join(", ");
  }
  $("#pj-results").hidden = true;
}

function openProjectPanel({ id = null, start = "", end = "", find = false } = {}) {
  if (currentTab() !== "transactions") showTab("transactions");
  $("#proj-card").hidden = false;
  const keep = $("#pj-account").value;
  fillSelect($("#pj-account"), (state.meta?.accounts || []).map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join(""));
  $("#pj-account").value = id ? "" : keep;
  fillProjectSelect(id);
  if (start) $("#pj-start").value = start;
  if (end) $("#pj-end").value = end;
  $("#proj-card").scrollIntoView({ block: "start" });
  if (find) findProjectPayments().catch(fail);
}

async function findProjectPayments() {
  const start = $("#pj-start").value, end = $("#pj-end").value;
  if (!start || !end || start > end) { toast(t("Pick the project's first and last dates")); return; }
  let id = $("#pj-project").value;
  if (id === "new") {
    const parts = $("#pj-parts").value.split(",").map((x) => x.trim()).filter(Boolean);
    const made = await api("POST", "/api/projects", { name: $("#pj-name").value.trim(), parts });
    await loadMeta();
    $("#pj-name").value = "";
    fillProjectSelect(made.id);
    id = String(made.id);
  }
  proj.account = $("#pj-account").value;
  const p = new URLSearchParams({ start_date: start, end_date: end });
  if (proj.account) p.set("account_id", proj.account);
  proj.data = await api("GET", `/api/projects/${id}/candidates?${p}`);
  renderProjectCandidates();
}

function renderProjectCandidates() {
  const d = proj.data, name = tc(d.project.name);
  $("#pj-results").hidden = false;
  $("#pj-part").innerHTML = `<option value="">${esc(name)}</option>` + d.parts.map((x) => `<option value="${x.id}">${esc(tc(x.name))}</option>`).join("");
  $("#pj-part").closest("label").hidden = !d.parts.length;
  const lead = [t("{n} payments from {start} to {end}.", { n: d.items.length.toLocaleString("en-IN"), start: fmtDate(d.start_date), end: fmtDate(d.end_date) })];
  if (d.in_project) lead.push(t("{n} are already in {name}.", { n: d.in_project.toLocaleString("en-IN"), name }));
  if (d.items.length) lead.push(t("The likely ones are ticked. Untick any that weren't for {name}, tick any that were, then Save.", { name }));
  if (d.other_projects) lead.push(t("{n} payments in another project aren't shown.", { n: d.other_projects }));
  $("#pj-lead").textContent = lead.join(" ");
  $("#pj-body").innerHTML = d.items.length ? d.items.map((it) => `<tr data-id="${it.id}">
      <td class="cb"><input type="checkbox" class="pj-cb" value="${it.id}"${it.suggested ? " checked" : ""} aria-label="${esc(t("In the project"))}"></td>
      <td class="date">${fmtDate(it.date)}</td>
      <td><div class="payee" data-open="${it.id}" tabindex="0">${esc(it.payee)}</div><div class="narr" title="${esc(it.narration)}">${esc(it.narration)}</div></td>
      <td class="num">−${money(it.amount)}<div class="acct">${esc(it.account)}</div></td>
      <td class="cat-cell"><span class="pill">${esc(tc(it.category || "Uncategorized"))}</span></td>
      <td class="how"><span class="why">${it.reasons.map((r) => `<span class="pill">${esc(WHY[r](it))}</span>`).join("")}</span></td></tr>`).join("")
    : `<tr><td colspan="6" class="empty">${t("No payments in these dates.")}</td></tr>`;
  $("#pj-save").disabled = !d.items.length;
  updateProjectCount();
}

function updateProjectCount() {
  const ticked = new Set($$(".pj-cb:checked").map((c) => +c.value));
  const amount = (proj.data?.items || []).filter((it) => ticked.has(it.id)).reduce((sum, it) => sum + it.amount, 0);
  $("#pj-count").textContent = t("{n} ticked · {amount}", { n: ticked.size.toLocaleString("en-IN"), amount: money(amount, true) });
  $$("#pj-body tr[data-id]").forEach((tr) => tr.classList.toggle("off", !ticked.has(+tr.dataset.id)));
}

async function saveProject() {
  const d = proj.data;
  const button = $("#pj-save");
  button.disabled = true;
  try {
    const r = await api("POST", `/api/projects/${d.project.id}/apply`, {
      start_date: d.start_date, end_date: d.end_date, account_id: proj.account || null,
      ids: $$(".pj-cb:checked").map((c) => +c.value), part_id: $("#pj-part").value || null,
    });
    toast(t("{name}: {added} added, {removed} taken out.", { name: tc(r.project), added: r.added, removed: r.removed }));
    await Promise.all([refreshBadge(), findProjectPayments(), loadTxns(true)]);
  } finally {
    button.disabled = !proj.data?.items.length;
  }
}

function bindProjects() {
  $("#proj-toggle").addEventListener("click", () => { if ($("#proj-card").hidden) openProjectPanel(); else $("#proj-card").hidden = true; });
  $("#pj-close").addEventListener("click", () => { $("#proj-card").hidden = true; });
  $("#pj-project").addEventListener("change", onProjectSelect);
  $("#pj-form").addEventListener("submit", (e) => { e.preventDefault(); findProjectPayments().catch(fail); });
  const tickAll = (on) => { $$(".pj-cb").forEach((c) => { c.checked = on; }); updateProjectCount(); };
  $("#pj-all").addEventListener("click", () => tickAll(true));
  $("#pj-none").addEventListener("click", () => tickAll(false));
  $("#pj-body").addEventListener("change", (e) => { if (e.target.matches(".pj-cb")) updateProjectCount(); });
  $("#pj-save").addEventListener("click", () => saveProject().catch(fail));
}

function renderCategoryTable(d) {
  const el = $("#cat-table");
  if (!d.categories.length) { el.innerHTML = `<div class="none">No spending in this period</div>`; return; }
  const max = d.categories[0].amount;
  const month = d.period.kind === "month" ? d.period.start.slice(0, 7) : "";
  let html = `<div class="cat-row head"><span>Category</span><span class="bar-cell"></span><span class="amt">Spent</span><span class="chg">vs usual</span><span class="budget-cell">Budget</span></div>`;
  d.categories.forEach((c, i) => {
    const subs = c.children.filter((ch) => !ch.is_parent);
    const expandable = subs.length > 0;
    let chg = `<span class="chg">—</span>`;
    if (c.change_pct != null) {
      const cls = c.change_pct > 0.1 ? "up" : c.change_pct < -0.1 ? "down" : "";
      const arrow = c.change_pct > 0.005 ? "▲" : c.change_pct < -0.005 ? "▼" : "";
      chg = `<span class="chg ${cls}" title="Usual for this point: ${money(c.usual, true)}">${arrow} ${Math.abs(Math.round(c.change_pct * 100))}%</span>`;
    }
    const budget = c.budget
      ? `<div class="budget">${t("{pct} of {amount}", { pct: pct(c.budget_used), amount: money(c.budget, true) })}<div class="meter${c.budget_used > 1 ? " over" : ""}"><i style="width:${Math.min(100, c.budget_used * 100)}%"></i></div></div>`
      : `<div class="budget"></div>`;
    html += `<div class="cat-row top" data-i="${i}">
      <button class="name" data-toggle="${expandable ? i : ""}" data-cat="${c.id}" aria-expanded="false">
        <span class="caret">${expandable ? "▸" : ""}</span><span>${esc(c.name)}</span></button>
      <div class="bar-cell"><div class="bar" style="width:${(c.amount / max) * 100}%"></div></div>
      <div class="amt">${money(c.amount, true)}</div>${chg}<div class="budget-cell">${budget}</div></div>`;
    for (const ch of c.children) {
      if (!expandable) break;
      html += `<div class="cat-row child" data-parent="${i}" hidden>
        <button class="name" data-cat="${ch.id}" data-month="${month}"><span>${esc(ch.is_parent ? t("{name} (other)", { name: tc(c.name) }) : ch.name)}</span></button>
        <div class="bar-cell"><div class="bar" style="width:${(ch.amount / max) * 100}%"></div></div>
        <div class="amt">${money(ch.amount, true)}</div><span class="chg">${plural(ch.count, "payment")}</span><span class="budget-cell"></span></div>`;
    }
  });
  el.innerHTML = html;
  $$(".cat-row.top .name", el).forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.toggle === "") { openTxns({ month, category_id: b.dataset.cat }); return; }
    const row = b.closest(".cat-row");
    const open = !row.classList.contains("open");
    row.classList.toggle("open", open);
    b.setAttribute("aria-expanded", open);
    $$(`.cat-row.child[data-parent="${b.dataset.toggle}"]`, el).forEach((r) => { r.hidden = !open; });
  }));
  $$(".cat-row.child .name", el).forEach((b) => b.addEventListener("click", () => openTxns({ month: b.dataset.month, category_id: b.dataset.cat })));
}

function miniTable(rows, cols, empty) {
  if (!rows.length) return `<div class="none">${empty}</div>`;
  return `<table class="mini"><thead><tr>${cols.map((c) => `<th class="${c.num ? "num" : ""}">${c.h}</th>`).join("")}</tr></thead><tbody>` +
    rows.map((r) => `<tr class="${r._cls || ""}">${cols.map((c) => `<td class="${c.num ? "num" : ""}">${c.f(r)}</td>`).join("")}</tr>`).join("") +
    "</tbody></table>";
}
const nameCell = (name, sub) => `<div class="name" data-noi18n title="${esc(name)}">${esc(name)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}`;

function renderRecurring(d) {
  const rows = d.recurring.map((r) => ({ ...r, _cls: r.active ? "" : "inactive" }));
  $("#recurring-total").textContent = d.recurring_monthly
    ? (d.recurring_share_of_income
      ? t("≈ {amount} a month · {pct} of usual income", { amount: money(d.recurring_monthly, true), pct: pct(d.recurring_share_of_income) })
      : t("≈ {amount} a month", { amount: money(d.recurring_monthly, true) })) : "";
  $("#recurring").innerHTML = miniTable(rows, [
    { h: "Payee", f: (r) => nameCell(r.payee, r.active ? r.category : t("{category} · not seen recently", { category: tc(r.category) })) },
    { h: "Per month", num: true, f: (r) => money(r.monthly, true) },
    { h: "Last paid", num: true, f: (r) => fmtDate(r.last_date) },
  ], "No regular payments spotted yet (needs about 3 months of statements).");
}

function renderMerchants(list) {
  $("#merchants").innerHTML = miniTable(list, [
    { h: "Merchant", f: (m) => nameCell(m.name, m.category) },
    { h: "Visits", num: true, f: (m) => m.count },
    { h: "Average", num: true, f: (m) => money(m.average, true) },
    { h: "Total", num: true, f: (m) => money(m.amount, true) },
  ], "No merchant spending in this period");
}

function renderPeople(d) {
  $("#people-total").textContent = d.people_total ? t("{amount} in total", { amount: money(d.people_total, true) }) : "";
  $("#people").innerHTML = miniTable(d.people, [
    { h: "Person", f: (m) => nameCell(m.name) },
    { h: "Times paid", num: true, f: (m) => m.count },
    { h: "Total", num: true, f: (m) => money(m.amount, true) },
  ], "No payments to individuals in this period");
}

function renderUnusual(list) {
  $("#unusual").innerHTML = miniTable(list, [
    { h: "Payment", f: (u) => `<div class="name payee" data-open="${u.id}" tabindex="0">${esc(u.payee || "Unknown")}</div><div class="sub">${esc(tc(u.category))} · ${t("{times}× the usual payment", { times: u.times_usual })}</div>` },
    { h: "Date", num: true, f: (u) => fmtDate(u.date) },
    { h: "Amount", num: true, f: (u) => money(u.amount, true) },
  ], "Nothing out of the ordinary");
}

function niceMax(v) {
  if (v <= 0) return 1000;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function roundedTop(x, y, w, h, r = 4) {
  if (h <= 0) return "";
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function renderTrend(el, trend) {
  const W = Math.max(el.clientWidth, 300), H = 240;
  const m = { l: 52, r: 8, t: 12, b: 28 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = niceMax(Math.max(...trend.map((t) => Math.max(t.expense + (t.project || 0), t.income))));
  const anyProject = trend.some((x) => x.project > 0);
  $("#trend-proj-key").hidden = !anyProject;
  const y = (v) => m.t + ih - (v / max) * ih;
  const band = iw / trend.length;
  const colW = Math.max(1.5, Math.min(24, (band - Math.min(10, band * 0.3)) / 2 - 1));
  const long = trend.length > 12;  // "All": label each January with its year
  const hasJan = trend.some((x) => x.month.endsWith("-01"));
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Spent and income per month">`;
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i, yy = y(v);
    svg += `<line class="${i ? "gridline" : "baseline"}" x1="${m.l}" x2="${W - m.r}" y1="${yy}" y2="${yy}"/>`;
    svg += `<text class="tick" x="${m.l - 8}" y="${yy + 4}" text-anchor="end">${v === 0 ? "0" : compact.format(v)}</text>`;
  }
  trend.forEach((t, i) => {
    const cx = m.l + band * i + band / 2;
    svg += `<path class="col-1" d="${roundedTop(cx - colW - 1, y(t.expense), colW, m.t + ih - y(t.expense), t.project > 0 ? 0 : 4)}"/>`;
    if (t.project > 0) svg += `<path class="col-3" d="${roundedTop(cx - colW - 1, y(t.expense + t.project), colW, y(t.expense) - y(t.expense + t.project))}"/>`;
    svg += `<path class="col-2" d="${roundedTop(cx + 1, y(t.income), colW, m.t + ih - y(t.income))}"/>`;
    if (long) {
      if (t.month.endsWith("-01") || (i === 0 && !hasJan)) {
        const x0 = m.l + band * i;
        svg += `<line class="gridline" x1="${x0}" x2="${x0}" y1="${m.t}" y2="${m.t + ih}"/>`;
        svg += `<text class="tick" x="${x0 + 2}" y="${H - 8}" text-anchor="start">${t.month.slice(0, 4)}</text>`;
      }
    } else if (band > 34 || i % 2 === 0) {
      svg += `<text class="tick" x="${cx}" y="${H - 8}" text-anchor="middle">${monthShort(t.month)}</text>`;
    }
    svg += `<rect class="hit" data-i="${i}" x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ih}" rx="4"/>`;
  });
  el.innerHTML = svg + "</svg>";
  $$(".hit", el).forEach((r) => {
    const t = trend[+r.dataset.i];
    r.addEventListener("mousemove", (e) => showTip(
      `<div class="tt-title">${monthLabel(t.month)}</div>
       <div class="tt-row"><span class="legend"><span class="key s1"></span></span>Spent<b>${money(t.expense, true)}</b></div>
       ${t.project > 0 ? `<div class="tt-row"><span class="legend"><span class="key s4"></span></span>Projects<b>${money(t.project, true)}</b></div>` : ""}
       <div class="tt-row"><span class="legend"><span class="key s2"></span></span>Income<b>${money(t.income, true)}</b></div>
       <div class="tt-row">Kept<b>${t.savings_rate == null ? "—" : pct(t.savings_rate)}</b></div>`, e.clientX, e.clientY));
    r.addEventListener("mouseleave", hideTip);
    r.addEventListener("click", () => {
      $("#dash-month").value = t.month;
      if ($("#dash-month").value !== t.month) return;
      state.dashMonthPicked = true;
      state.period = "month";
      $$("#dash-period button").forEach((b) => b.classList.toggle("active", b.dataset.p === "month"));
      loadDashboard().catch(fail);
    });
  });
}

// Totals for each calendar year, under the "All" chart when it spans more than one year.
function renderYears(trend) {
  const el = $("#trend-years");
  const years = new Map();
  for (const m of trend) {
    const y = m.month.slice(0, 4);
    const v = years.get(y) || { income: 0, expense: 0, invested: 0, project: 0, months: 0 };
    v.income += m.income; v.expense += m.expense; v.invested += m.invested || 0; v.project += m.project || 0; v.months += m.has_data ? 1 : 0;
    years.set(y, v);
  }
  if (trend.length <= 12 || years.size < 2) { el.innerHTML = ""; return; }
  const projects = [...years.values()].some((v) => v.project > 0);
  const rows = [...years].reverse().map(([y, v]) => {
    const kept = v.income > 0 ? (v.income - v.expense) / v.income : null;
    return `<tr><td>${y}</td><td class="num opt">${v.months}</td><td class="num">${money(v.income, true)}</td><td class="num">${money(v.expense, true)}</td>
      ${projects ? `<td class="num">${money(v.project, true)}</td>` : ""}<td class="num opt">${money(v.invested, true)}</td><td class="num">${kept == null ? "—" : pct(kept)}</td></tr>`;
  }).join("");
  el.innerHTML = `<h3>${t("By year")}</h3><div class="table-wrap"><table class="years"><thead><tr><th>${t("Year")}</th>
    <th class="num opt">${t("Months with data")}</th><th class="num">${t("Income")}</th><th class="num">${t("Spent")}</th>${projects ? `<th class="num">${t("Projects")}</th>` : ""}<th class="num opt">${t("Invested")}</th>
    <th class="num">${t("Kept")}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// ── Transactions ─────────────────────────────────────────────────────────────
const HOW = {
  manual: () => "You, one-off",
  rule: () => "Your rule",
  seed: () => "Built-in rule",
  llm: (t) => `Claude · ${Math.round((t.confidence || 0) * 100)}%`,
  local: (t) => `Offline guess · ${Math.round((t.confidence || 0) * 100)}%`,
  transfer: () => "Transfer detection",
  fallback: () => "Not yet",
};

function txnRow(t, withCheckbox = false) {
  const sign = t.direction === "debit" ? "−" : "+";
  return `<tr data-id="${t.id}">
    ${withCheckbox ? `<td class="cb"><input type="checkbox" class="rv-cb" value="${t.id}" aria-label="Select"></td>` : ""}
    <td class="date">${fmtDate(t.txn_date)}</td>
    <td><div class="payee" data-open="${t.id}" tabindex="0">${esc(t.counterparty || "Unknown")}</div>
        <div class="narr" title="${esc(t.narration_raw)}">${esc(t.narration_raw)}</div></td>
    <td class="num ${t.direction === "credit" ? "amt-credit" : ""}">${sign}${money(t.amount)}<div class="acct">${esc(t.account_name)}</div></td>
    <td class="cat-cell"><select class="cat-select" data-id="${t.id}" data-current="${t.category_id}" aria-label="Category">${categoryOptions(t.category_id)}</select>
        <button type="button" class="cat-chip${t.needs_review ? " unsure" : ""}" data-pick="${t.id}">${esc(tc(t.category || "Uncategorized"))}<span aria-hidden="true">▾</span></button></td>
    <td class="how">${t.needs_review ? '<span class="dot" title="Needs review"></span>' : ""}${(HOW[t.category_source] || (() => ""))(t)}</td>
  </tr>`;
}

function txnParams() {
  const p = new URLSearchParams();
  const v = (id) => $(id).value;
  if (v("#f-q")) p.set("q", v("#f-q"));
  if (v("#f-month")) p.set("month", v("#f-month"));
  if (v("#f-account")) p.set("account_id", v("#f-account"));
  if (v("#f-category")) p.set("category_id", v("#f-category"));
  if (v("#f-source")) p.set("source", v("#f-source"));
  if ($("#f-review").checked) p.set("needs_review", "true");
  if (state.txnMerchant) p.set("merchant_key", state.txnMerchant);
  if (state.txnRange) { p.set("start_date", state.txnRange.start); p.set("end_date", state.txnRange.end); }
  if (state.txnSort) p.set("sort", state.txnSort);
  return p;
}

async function loadTxns(reset = true) {
  if (reset) state.txnOffset = 0;
  const p = txnParams();
  p.set("limit", PAGE); p.set("offset", state.txnOffset);
  const data = await api("GET", `/api/transactions?${p}`);
  const body = $("#txn-body");
  const html = data.items.map((t) => txnRow(t)).join("");
  body.innerHTML = reset ? html : body.innerHTML + html;
  if (!data.total) body.innerHTML = `<tr><td colspan="5" class="empty">${t("No transactions match.")}</td></tr>`;
  state.txnOffset += data.items.length;
  $("#txn-more").hidden = state.txnOffset >= data.total;
  const chip = state.txnMerchant ? ` · ${t("payee")} <span class="pill">${esc(state.txnMerchantLabel)} <button class="link" id="clear-merchant" aria-label="Clear payee filter">✕</button></span>` : "";
  const range = state.txnRange ? ` · <span class="pill">${esc(state.txnRange.label)}${state.txnSort === "amount_desc" ? t(", largest first") : ""} <button class="link" id="clear-range" aria-label="Clear period filter">✕</button></span>` : "";
  $("#txn-summary").innerHTML = `${plural(data.total, "transaction")}${chip}${range}`;
  $("#clear-merchant")?.addEventListener("click", () => { state.txnMerchant = null; loadTxns(true).catch(fail); });
  $("#clear-range")?.addEventListener("click", () => { state.txnRange = null; state.txnSort = null; loadTxns(true).catch(fail); });
}

function openTxns(filters = {}) {
  $("#f-q").value = filters.q || "";
  $("#f-month").value = filters.month || "";
  $("#f-account").value = filters.account_id || "";
  $("#f-category").value = filters.category_id || "";
  $("#f-source").value = filters.source || "";
  $("#f-review").checked = !!filters.needs_review;
  state.txnMerchant = filters.merchant_key || null;
  state.txnMerchantLabel = filters.merchant_label || "";
  state.txnRange = filters.start_date ? { start: filters.start_date, end: filters.end_date, label: filters.range_label || "" } : null;
  state.txnSort = filters.sort || null;
  showTab("transactions");
}

// ── Category picker (phones): a big, searchable list instead of a tiny dropdown ──
const RECENT_KEY = "et.recentCategories";
const recentCategories = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; } };
function rememberCategory(id) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentCategories().filter((x) => x !== id)].slice(0, 6))); } catch { /* private mode */ }
}
const PICK_GROUPS = { expense: "Spending", income: "Money in", transfer: "Not counted (your own money moving)" };

function openPicker(txnId) {
  const sel = $(`.cat-select[data-id="${txnId}"]`);
  const row = sel?.closest("tr");
  if (!sel) return;
  const cats = (state.meta?.categories || []).filter((c) => c.is_active);
  const byId = new Map(cats.map((c) => [c.id, c]));
  $("#pk-title").textContent = row?.querySelector(".payee")?.textContent || t("Choose a category");
  $("#pk-sub").textContent = [row?.querySelector(".num")?.firstChild?.textContent, row?.querySelector(".date")?.textContent].filter(Boolean).join(" · ");
  const item = (c) => `<button type="button" class="pick-item${c.parent_id ? " sub" : ""}${String(c.id) === sel.value ? " current" : ""}" data-cat="${c.id}" data-en="${esc(c.name.toLowerCase())}">${esc(c.name)}</button>`;
  const recent = recentCategories().map((id) => byId.get(id)).filter(Boolean);
  $("#pk-recent").innerHTML = recent.length ? `<div class="pick-label">${t("Recently used")}</div><div class="chips">${recent.map((c) =>
    `<button type="button" class="chip" data-cat="${c.id}">${esc(c.name)}</button>`).join("")}</div>` : "";
  $("#pk-list").innerHTML = Object.entries(PICK_GROUPS).map(([kind, label]) => {
    const group = cats.filter((c) => c.kind === kind);
    return group.length ? `<div class="pick-label">${label}</div>${group.map(item).join("")}` : "";
  }).join("");
  $("#pk-search").value = "";
  const dlg = $("#dlg-pick");
  dlg.dataset.txn = txnId;
  dlg.showModal();
}

function filterPicker() {
  const q = $("#pk-search").value.trim().toLowerCase();
  // Matches the shown name (Tamil or English) and the English name, so "rent" finds வாடகை too.
  $$("#pk-list .pick-item").forEach((b) => { b.hidden = q && !b.textContent.toLowerCase().includes(q) && !b.dataset.en.includes(q); });
  $$("#pk-list .pick-label").forEach((l) => {
    let n = l.nextElementSibling, any = false;
    while (n && !n.classList.contains("pick-label")) { if (!n.hidden) any = true; n = n.nextElementSibling; }
    l.hidden = !any;
  });
  $("#pk-recent").hidden = !!q;
}

function pickCategory(catId) {
  const dlg = $("#dlg-pick");
  const sel = $(`.cat-select[data-id="${dlg.dataset.txn}"]`);
  dlg.close();
  if (!sel || sel.value === String(catId)) return;
  rememberCategory(+catId);
  sel.value = String(catId);
  onCategoryChange(sel);  // same flow as the dropdown: "all from this payee" or "just this one"
}

async function onCategoryChange(sel) {
  const id = +sel.dataset.id, prev = sel.dataset.current, catId = +sel.value;
  const catName = sel.options[sel.selectedIndex].text.replace(/^[\s ]*↳\s*/, "");
  try {
    const txn = await api("GET", `/api/transactions/${id}`);
    const payee = txn.counterparty || "this payee";
    $("#dc-text").textContent = `${payee} → ${catName}`;
    $("#dc-merchant").textContent = txn.similar_count
      ? t("All {n} from {payee}, and future ones", { n: txn.similar_count + 1, payee })
      : t("This one and future payments to {payee}", { payee });
    const scope = await ask($("#dlg-category"));
    if (scope !== "merchant" && scope !== "single") { sel.value = prev; return; }
    const res = await api("PATCH", `/api/transactions/${id}`, { category_id: catId, scope });
    const c = res.category;
    toast(scope === "merchant"
      ? t("{payee}: {count} set to {category}. Future ones will follow.", { payee: c.counterparty, count: plural(c.updated, "transaction"), category: tc(c.category) })
      : t("Changed just this transaction to {category}.", { category: tc(c.category) }));
    sel.dataset.current = catId;
    refreshBadge();
    reloadCurrent();
  } catch (err) { sel.value = prev; fail(err); }
}

async function openDetails(id) {
  const t = await api("GET", `/api/transactions/${id}`);
  $("#dt-title").textContent = t.counterparty || "Transaction";
  const rows = [
    ["Date", fmtDate(t.txn_date)],
    ["Account", esc(t.account_name)],
    ["Amount", `${t.direction === "debit" ? "−" : "+"}${money(t.amount)} (${t.direction})`],
    ["Balance after", t.balance != null ? money(t.balance) : "—"],
    ["Narration", `<span class="mono">${esc(t.narration_raw)}</span>`],
    ["Channel", esc(t.channel || "—")],
    ["UPI ID", esc(t.vpa || "—")],
    ["Payee key", `<span class="mono">${esc(t.merchant_key)}</span>`],
    ["Category", `${esc(t.category)} · ${(HOW[t.category_source] || (() => ""))(t)}`],
    ["Same payee", plural(t.similar_count, "other transaction")],
  ];
  $("#dt-details").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  $("#dt-note").value = t.note || "";
  $("#dt-similar").hidden = !t.similar_count;
  const action = await ask($("#dlg-txn"));
  if (action === "save") {
    await api("PATCH", `/api/transactions/${id}`, { note: $("#dt-note").value });
    toast("Note saved");
  } else if (action === "similar") {
    openTxns({ merchant_key: t.merchant_key, merchant_label: t.counterparty });
  }
}

// ── Plan ─────────────────────────────────────────────────────────────────────
const HEALTH = { strong: "Doing well", okay: "Okay", needs_attention: "Needs attention" };

async function loadPlan() {
  renderPlan(await api("GET", "/api/plan"));
  await loadBudgets();
}

function compareBar(needs, wants, saved) {
  const parts = [["needs", needs], ["wants", wants], ["saved", Math.max(saved, 0)]];
  return `<div class="segbar">${parts.filter(([, v]) => v > 0).map(([k, v]) =>
    `<div class="part ${k}" style="flex: ${v} 1 0">${v >= 12 ? `${Math.round(v)}%` : ""}</div>`).join("")}</div>`;
}

function renderPlan(rec) {
  const body = $("#plan-body");
  $("#plan-disclaimer").textContent = rec?.disclaimer || "General budgeting guidance based only on your transactions; not professional financial advice.";
  if (!rec || !rec.plan) {
    $("#plan-meta").textContent = "";
    body.innerHTML = `<p class="none">No plan yet. Create one above; it takes about a minute.</p>`;
    return;
  }
  const p = rec.plan;
  const a = rec.averages || {};
  $("#plan-meta").textContent = `Made ${fmtDate(rec.created_at.slice(0, 10))} · ${rec.backend} · based on ${rec.based_on.map(monthShortYear).join(", ")}`;
  const fell = rec.errors?.length && rec.backend === "Offline rules"
    ? `<p class="hint">Claude wasn't available (${esc(rec.errors.join("; "))}), so this plan uses offline rules.</p>` : "";
  const now = a.income ? [a.needs / a.income * 100, a.wants / a.income * 100, a.saved / a.income * 100] : null;
  const total = p.actions.reduce((sum, x) => sum + (x.monthly_saving || 0), 0);
  body.innerHTML = `${fell}
    <div class="plan-head"><span class="health ${p.health.rating}">${HEALTH[p.health.rating] || p.health.rating}</span>
      <p class="plan-summary">${esc(p.summary)}</p></div>
    <p class="hint">${esc(p.health.comment)}</p>
    <div class="compare">
      ${now ? `<span>You now</span>${compareBar(...now)}` : ""}
      <span>Target</span>${compareBar(p.targets.needs_pct, p.targets.wants_pct, p.targets.savings_pct)}
    </div>
    <div class="legend split-legend"><span class="key s1"></span>Needs<span class="key s2"></span>Wants<span class="key s3"></span>Saved
      <span class="hint" style="margin-left:12px">${esc(p.targets.note)}</span></div>
    <div class="plan-section"><h3>What to do${total ? ` · could free up about ${money(total, true)} a month` : ""}</h3>
      <div class="actions">${p.actions.map((x) => `<div class="action">
        <div class="t">${esc(x.title)} <span class="pill ${x.priority}">${x.priority}</span></div>
        <div class="save">${x.monthly_saving ? `≈ ${money(x.monthly_saving, true)}/month` : ""}</div>
        <div class="d">${esc(x.detail)}</div></div>`).join("")}</div></div>
    <div class="plan-section"><h3>Suggested monthly budgets</h3>
      ${p.budgets.length ? `${miniTable(p.budgets, [
        { h: "Category", f: (b) => nameCell(b.category, b.reason) },
        { h: "Budget", num: true, f: (b) => money(b.monthly, true) },
      ], "")}<div class="toolbar" style="margin-top:10px"><button class="secondary" id="plan-apply">Use these as my budgets</button></div>` : `<p class="none">No budgets suggested.</p>`}
    </div>
    <div class="plan-section"><h3>Emergency fund</h3><p>${esc(p.emergency_fund)}</p></div>
    ${p.watch?.length ? `<div class="plan-section"><h3>Keep an eye on</h3><ul>${p.watch.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}`;
  $("#plan-apply")?.addEventListener("click", async () => {
    try {
      const r = await api("POST", `/api/plan/${rec.id}/apply-budgets`);
      toast(`Set ${plural(r.applied.length, "budget")}. The dashboard now tracks them.`);
      loadBudgets().catch(fail);
    } catch (err) { fail(err); }
  });
}

function monthShortYear(m) { const [y, mo] = m.split("-"); return new Date(+y, +mo - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "numeric" }); }

async function createPlan(useClaude) {
  const btns = [$("#plan-create"), $("#plan-offline")];
  btns.forEach((b) => { b.disabled = true; });
  $("#plan-body").innerHTML = `<p class="none">${useClaude ? "Asking Claude for a plan… this can take a minute." : "Building an offline plan…"}</p>`;
  try {
    renderPlan(await api("POST", "/api/plan", { use_claude: useClaude }));
  } catch (err) { fail(err); loadPlan().catch(fail); }
  finally { btns.forEach((b) => { b.disabled = false; }); }
}

async function loadBudgets() {
  const months = state.meta?.months || [];
  const thisMonth = new Date().toISOString().slice(0, 7);
  const anchor = months[0] === thisMonth ? months[1] : months[0];
  const [budgets, avg, cur] = await Promise.all([
    api("GET", "/api/budgets"),
    anchor ? api("GET", `/api/overview?period=3m&month=${anchor}`) : Promise.resolve(null),
    months[0] ? api("GET", `/api/overview?period=month&month=${months[0]}`) : Promise.resolve(null),
  ]);
  const byId = Object.fromEntries(budgets.map((b) => [b.category_id, b.monthly]));
  const amt = (o, id) => (o?.categories.find((c) => c.id === id)?.amount || 0);
  const tops = (state.meta?.categories || []).filter((c) => !c.parent_id && c.kind === "expense" && c.is_active && c.name !== "Uncategorized" && c.grp !== "project");
  const rows = tops.map((c) => ({ ...c, avg: amt(avg, c.id) / 3, now: amt(cur, c.id) })).sort((x, y) => y.avg - x.avg);
  $("#budget-body").innerHTML = rows.map((c) => `<tr>
    <td>${esc(c.name)}</td><td class="how">${esc(GROUP_LABEL[c.grp] || c.grp || "")}</td>
    <td class="num">${c.avg ? money(c.avg, true) : "—"}</td>
    <td class="num">${c.now ? money(c.now, true) : "—"}</td>
    <td><input type="number" min="0" step="100" class="budget-input" data-id="${c.id}" value="${byId[c.id] ?? ""}" placeholder="No budget" aria-label="Budget for ${esc(c.name)}" style="max-width:140px"></td></tr>`).join("");
}

// ── Review ───────────────────────────────────────────────────────────────────
async function loadReview() {
  const data = await api("GET", "/api/transactions?needs_review=true&sort=confidence&limit=500");
  $("#rv-body").innerHTML = data.items.length
    ? data.items.map((t) => txnRow(t, true)).join("")
    : `<tr><td colspan="6" class="empty">${t("Nothing to review. Everything has a confident category.")}</td></tr>`;
  $("#rv-all").checked = false;
  updateAcceptButton();
}
const updateAcceptButton = () => {
  const n = $$(".rv-cb:checked").length;
  $("#rv-accept").disabled = !n;
  $("#rv-accept").textContent = n ? t("Accept {n} selected", { n }) : t("Accept selected");
};

// ── Import ───────────────────────────────────────────────────────────────────
// kind: "credit_card" lists only card accounts, "bank" only bank accounts, null everything.
const accountsOfKind = (kind) => (state.meta?.accounts || []).filter((a) => !kind || (a.type === "credit_card") === (kind === "credit_card"));

function accountSelect(selected, kind = null) {
  return `<select class="ri-account"><option value="">Choose ${kind === "credit_card" ? "card" : "account"}…</option>${accountsOfKind(kind)
    .map((a) => `<option value="${a.id}"${a.id === selected ? " selected" : ""}>${esc(a.name)}</option>`).join("")}</select>`;
}

async function processFile(file, card, opts = {}) {
  card.className = "result";
  card.innerHTML = `<div class="title">${esc(file.name)}</div><div class="meta">Importing… new payees are sent to Claude for categorizing</div>`;
  const fd = new FormData();
  fd.append("file", file);
  const acct = opts.account_id ?? $("#imp-account").value;
  if (acct) fd.append("account_id", acct);
  if (opts.password) { fd.append("password", opts.password); fd.append("remember_password", opts.remember ? "true" : "false"); }
  if (opts.fix_last4) fd.append("fix_last4", "true");
  try {
    const r = await api("POST", "/api/import", fd, true);
    renderImportResult(card, file, r);
  } catch (err) {
    card.className = "result error";
    const head = `<div class="title">${esc(file.name)}</div><div class="meta">${esc(err.message)}</div>`;
    const retry = (o) => processFile(file, card, o).then(afterImport);  // a second try from this card
    if (err.status === 409 && err.data?.needs_password) {
      card.innerHTML = head + `<div class="form-row">
        <input type="password" class="ri-pw" placeholder="PDF password" autocomplete="off" aria-label="PDF password">
        <label class="check"><input type="checkbox" class="ri-remember" checked> Remember for this account</label>
        <button class="primary ri-go">Unlock and import</button></div>`;
      const go = () => retry({ password: $(".ri-pw", card).value, remember: $(".ri-remember", card).checked, account_id: acct });
      $(".ri-go", card).addEventListener("click", go);
      $(".ri-pw", card).addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
      $(".ri-pw", card).focus();
    } else if (err.status === 409 && err.data?.needs_account) {
      const kind = err.data.kind || null;
      const hasAccounts = accountsOfKind(kind).length;
      // You picked an account saved with other last 4 digits: offer the account that has the statement's digits,
      // or (if it really is this account) to correct the saved digits and import.
      const mm = err.data.mismatch;
      const fix = mm?.match
        ? `<div class="form-row"><button class="primary ri-match">${t("Import into {account}", { account: esc(mm.match.name) })}</button></div>`
        : mm && err.data.last4
          ? `<div class="meta" style="color: var(--text-2)">${t("{account} is saved with the last 4 digits {saved}. If it is this account, update them to {last4}.",
              { account: esc(mm.account), saved: esc(mm.saved_last4), last4: esc(err.data.last4) })}</div>
            <div class="form-row"><button class="primary ri-fix">${t("Update to {last4} and import", { last4: esc(err.data.last4) })}</button></div>`
          : "";
      card.innerHTML = head + fix + (hasAccounts
        ? `<div class="form-row">${accountSelect(null, kind)}<button class="${fix ? "secondary" : "primary"} ri-go">Import</button></div>`
        : `<div class="form-row"><button class="secondary" data-goto="settings">${kind === "credit_card" ? "Add a credit card account first" : "Add an account first"}</button></div>`);
      $(".ri-match", card)?.addEventListener("click", () => retry({ ...opts, account_id: mm.match.id, fix_last4: false }));
      $(".ri-fix", card)?.addEventListener("click", () => retry({ ...opts, account_id: mm.account_id, fix_last4: true }));
      $(".ri-go", card)?.addEventListener("click", () => {
        const id = $(".ri-account", card).value;
        if (id) retry({ ...opts, account_id: id, fix_last4: false });
      });
    } else {
      card.innerHTML = head;
    }
  }
}

function renderImportResult(card, file, r) {
  if (r.duplicate_file) {
    card.innerHTML = `<div class="title">${esc(file.name)}</div><div class="meta">${t("Already imported into {account}. Nothing changed.", { account: esc(r.account_name) })}</div>`;
    return;
  }
  const s = r.categorize?.by_source || {};
  const parts = [];
  if (s.rule) parts.push(t("{n} by your rules", { n: s.rule }));
  if (s.seed) parts.push(t("{n} by built-in rules", { n: s.seed }));
  if (s.llm) parts.push(t("{n} by Claude", { n: s.llm }));
  if (s.local) parts.push(t("{n} guessed offline", { n: s.local }));
  if (r.transfers) parts.push(r.kind === "credit_card" ? plural(r.transfers, "bill payment") : t("{n} transfers between your accounts", { n: r.transfers }));
  if (s.fallback) parts.push(t("{n} left uncategorized", { n: s.fallback }));
  const period = r.period_start ? `${fmtDate(r.period_start)} – ${fmtDate(r.period_end)}` : "";
  const c = r.categorize || {};
  const claude = c.llm_calls
    ? t("{backend} looked at {payees}.", { backend: esc(c.llm_backend || "Claude"),
      payees: plural(c.llm_merchants, "new payee") + (c.llm_cost_usd ? ` ($${c.llm_cost_usd.toFixed(4)})` : "") }) : "";
  const warn = c.llm_error
    ? `<div class="meta" style="color: var(--muted)">${t("Claude wasn't available ({error}), so new payees were guessed offline.", { error: esc(c.llm_error) })}</div>` : "";
  const b = r.card;
  const bill = b ? `<div class="meta">${t("Credit card statement")}${b.total_due != null ? t(" · bill {amount}", { amount: money(b.total_due, true) }) : ""}` +
    `${b.min_due ? t(" (minimum {amount})", { amount: money(b.min_due, true) }) : ""}${b.due_date ? t(", due {date}", { date: fmtDate(b.due_date) }) : ""}.` +
    `${r.account_created ? t(" Added it as a new account, “{name}”; rename it in Settings if you like.", { name: esc(r.account_name) }) : ""}</div>` : "";
  card.innerHTML = `<div class="title">${esc(file.name)} → ${esc(r.account_name)}</div>
    <div class="meta">${plural(r.n_new, "new transaction")}${r.n_duplicates ? t(", {n} already present", { n: r.n_duplicates }) : ""} · ${period}</div>
    ${bill}<div class="meta">${parts.join(" · ")}${parts.length ? ". " : ""}${claude}</div>${warn}`;
}

async function handleFiles(files) {
  const box = $("#imp-results");
  const jobs = [...files].map((file) => {
    const card = document.createElement("div");
    box.prepend(card);
    return [file, card];
  });
  for (const [file, card] of jobs) await processFile(file, card);
  await afterImport();
}

// After an import: accounts (a number may have been corrected), the statements list and the review badge.
async function afterImport() {
  await loadMeta();
  loadStatements().catch(fail);
  refreshBadge();
}

async function loadStatements() {
  const rows = await api("GET", "/api/statements");
  $("#stmt-body").innerHTML = rows.length ? rows.map((s) => `<tr>
      <td>${esc(s.filename)}</td><td>${esc(s.account_name)}</td>
      <td class="date">${s.period_start ? `${fmtDate(s.period_start)} – ${fmtDate(s.period_end)}` : "—"}</td>
      <td class="num">${s.n_rows ?? ""}</td><td class="num">${s.n_new ?? ""}</td><td>${esc(s.source)}</td>
      <td class="num"><button class="danger stmt-del" data-id="${s.id}" data-name="${esc(s.filename)}" data-n="${s.n_new}">Undo import</button></td></tr>`).join("")
    : `<tr><td colspan="7" class="empty">No statements imported yet.</td></tr>`;
}

// ── Net banking ──────────────────────────────────────────────────────────────
const nb = { banks: [], timer: null, importsSeen: 0 };

function nbAccount() {
  return (state.meta?.accounts || []).find((a) => String(a.id) === $("#nb-account").value);
}
function nbBank(acct = nbAccount()) {
  return nb.banks.find((b) => b.bank === (acct && ["HDFC", "CUB"].includes(acct.bank) ? acct.bank : "OTHER"));
}

async function loadNetbanking() {
  nb.banks = await api("GET", "/api/netbanking/banks");
  const accts = state.meta?.accounts || [];
  const current = $("#nb-account").value;
  $("#nb-account").innerHTML = accts.length
    ? accts.map((a) => `<option value="${a.id}">${esc(a.name)} (${esc(a.bank)})</option>`).join("")
    : `<option value="">Add an account in Settings first</option>`;
  if ([...$("#nb-account").options].some((o) => o.value === current)) $("#nb-account").value = current;
  $("#nb-open").disabled = !accts.length;
  renderNbBank();
  const s = await api("GET", "/api/netbanking/session");
  renderNbSession(s);
  if (s.state && !["none", "closed", "error"].includes(s.state)) startNbPolling();
}

function renderNbBank() {
  const b = nbBank();
  const card = nbAccount()?.type === "credit_card";  // cards have their own statement page, so their own steps
  const what = b ? `${esc(b.name)}${card ? " (credit card statements)" : ""}` : "";
  $("#nb-url").value = b?.login_url || "";
  const r = card ? b?.card_route : b?.route;
  $("#nb-route").innerHTML = r
    ? `Saved steps for ${what} (recorded ${fmtDate(r.recorded_at.slice(0, 10))}): ${r.steps.map(esc).join(" → ")}
       <button class="link" id="nb-forget">Forget these steps</button>`
    : b ? `No saved steps for ${what} yet. Use “Record my steps” once after logging in.` : "";
  $("#nb-forget")?.addEventListener("click", async () => {
    if (!confirm(`Forget the saved steps for ${b.name}${card ? " credit card statements" : ""}?`)) return;
    nb.banks = await api("DELETE", `/api/netbanking/banks/${b.bank}/route?kind=${card ? "credit_card" : "bank"}`).catch(fail) || nb.banks;
    renderNbBank();
  });
}

function renderNbSession(s) {
  const box = $("#nb-session");
  if (!s || s.state === "none") { box.hidden = true; return; }
  box.hidden = false;
  const live = !["closed", "error"].includes(s.state);
  $("#nb-message").textContent = s.message || "";
  $("#nb-message").style.color = s.state === "error" ? "var(--critical)" : "";
  $("#nb-progress").textContent = s.progress || "";
  $("#nb-fetch-row").hidden = !(live && s.has_route && s.state !== "recording");
  $("#nb-fetch").disabled = s.state === "replaying";
  $("#nb-record").hidden = !live;
  $("#nb-record").disabled = s.state === "replaying";
  $("#nb-record").textContent = s.recording ? "Stop recording" : (s.has_route ? "Record my steps again" : "Record my steps");
  $("#nb-record").dataset.recording = s.recording ? "1" : "";  // the label may be translated: don't compare it
  $("#nb-close").hidden = !live;
  $("#nb-close").textContent = s.logout_failed ? "Close anyway" : "Log out and close";
  $("#nb-close").dataset.force = s.logout_failed ? "1" : "";
  $("#nb-open").disabled = live;
  $("#nb-steps").innerHTML = (s.recording ? s.recorded_steps : []).map((t) => `<li>${esc(t)}</li>`).join("");
  $("#nb-imports").innerHTML = (s.imports || []).map((i) => i.ok
    ? `<div class="result"><div class="title">${esc(i.file)} → ${esc(i.account_name)}</div>
       <div class="meta">${i.duplicate_file ? "Already imported before." : `${plural(i.n_new, "new transaction")}${i.n_duplicates ? `, ${i.n_duplicates} already present` : ""}${i.period_start ? ` · ${fmtDate(i.period_start)} – ${fmtDate(i.period_end)}` : ""}`}</div></div>`
    : `<div class="result error"><div class="title">${esc(i.file)}</div><div class="meta">${esc(i.error)}</div></div>`).join("");
  const n = (s.imports || []).filter((i) => i.ok).length;
  if (n > nb.importsSeen) {
    nb.importsSeen = n;
    loadMeta().then(() => { loadStatements().catch(fail); refreshBadge(); }).catch(fail);
  }
  if (!live && nb.timer) {
    stopNbPolling();
    api("GET", "/api/netbanking/banks").then((b) => { nb.banks = b; renderNbBank(); }).catch(fail);
  }
}

function startNbPolling() {
  stopNbPolling();
  nb.timer = setInterval(async () => {
    try { renderNbSession(await api("GET", "/api/netbanking/session")); } catch (err) { stopNbPolling(); fail(err); }
  }, 1500);
}
function stopNbPolling() { clearInterval(nb.timer); nb.timer = null; }

async function nbAction(action, body = {}) {
  try { renderNbSession(await api("POST", `/api/netbanking/session/${action}`, body)); } catch (err) { fail(err); }
  if (action === "record_stop") { nb.banks = await api("GET", "/api/netbanking/banks"); renderNbBank(); }
}

function nbPeriod() {
  const v = $("#nb-period").value;
  if (v === "since") return {};
  const iso = (d) => d.toISOString().slice(0, 10);
  if (v === "custom") return { start: $("#nb-from").value, end: $("#nb-to").value };
  const end = new Date(), start = new Date(Date.now() - (+v) * 86400000);
  return { start: iso(start), end: iso(end) };
}

// ── Rules ────────────────────────────────────────────────────────────────────
const MATCH_LABEL = { exact: "Payee", contains: "Contains", regex: "Regex" };
const DIR_LABEL = { any: "Debits and credits", debit: "Debits", credit: "Credits" };

function rulePattern(r) {
  if (r.match_type === "exact") {
    const [d, ...rest] = r.pattern.split(":");
    return `<span class="pill">${d === "D" ? "paid to" : "received from"}</span> ${esc(rest.join(":"))}`;
  }
  return `<span class="mono">${esc(r.pattern)}</span>`;
}

async function loadRules() {
  const p = new URLSearchParams({ source: state.rulesSource });
  if ($("#rules-q").value) p.set("q", $("#rules-q").value);
  const rows = await api("GET", `/api/rules?${p}`);
  const empty = { user: "No rules yet. Correct a transaction's category or add a rule above.", llm: "Claude hasn't categorized anything yet.", seed: "No built-in rules." };
  $("#rules-body").innerHTML = rows.length ? rows.map((r) => `<tr>
      <td>${rulePattern(r)}${r.source === "llm" && r.confidence != null ? ` <span class="pill">${Math.round(r.confidence * 100)}%</span>` : ""}</td>
      <td>${MATCH_LABEL[r.match_type]}</td>
      <td>${r.match_type === "exact" ? "—" : DIR_LABEL[r.direction]}</td>
      <td><select class="rule-cat" data-id="${r.id}" aria-label="Category">${categoryOptions(r.category_id)}</select></td>
      <td class="num">${r.txn_count}</td>
      <td class="num"><button class="danger rule-del" data-id="${r.id}">Delete</button></td></tr>`).join("")
    : `<tr><td colspan="6" class="empty">${empty[state.rulesSource]}</td></tr>`;
}

// ── Categories ───────────────────────────────────────────────────────────────
const GROUP_LABEL = { needs: "Needs", wants: "Wants", savings: "Savings", income: "Income", transfer: "Transfer", project: "Project (one-off)" };

async function loadCategories() {
  const cats = await api("GET", "/api/categories");
  state.meta.categories = cats;
  const tops = cats.filter((c) => !c.parent_id);
  const hasKids = new Set(cats.filter((c) => c.parent_id).map((c) => c.parent_id));
  $("#cf-parent").innerHTML = `<option value="">Main category</option>` + tops.filter((t) => t.kind !== "transfer" || t.grp === "savings")
    .map((t) => `<option value="${t.id}">Sub-category of ${esc(t.name)}</option>`).join("");
  const mergeOpts = (c) => `<option value="">—</option>` + cats.filter((o) => o.id !== c.id).map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("");
  const parentOpts = (c) => `<option value="">—</option>` + tops.filter((t) => t.id !== c.id && t.kind === c.kind)
    .map((t) => `<option value="${t.id}"${t.id === c.parent_id ? " selected" : ""}>${esc(t.name)}</option>`).join("");
  const opt = (vals, cur) => vals.map((v) => `<option value="${v}"${v === cur ? " selected" : ""}>${GROUP_LABEL[v] || v[0].toUpperCase() + v.slice(1)}</option>`).join("");
  $("#cat-body").innerHTML = cats.map((c) => `<tr data-id="${c.id}">
      <td><input class="cat-field" data-field="name" value="${esc(c.name)}" ${c.is_system ? "disabled" : ""} aria-label="Name" style="${c.parent_id ? "margin-left:20px;width:calc(100% - 20px)" : ""}"></td>
      <td><select class="cat-field" data-field="parent_id" aria-label="Sub-category of" ${c.is_system || hasKids.has(c.id) ? "disabled" : ""}>${parentOpts(c)}</select></td>
      <td><select class="cat-field" data-field="kind" aria-label="Kind" ${c.parent_id ? "disabled" : ""}>${opt(["expense", "income", "transfer"], c.kind)}</select></td>
      <td><select class="cat-field" data-field="grp" aria-label="Group" ${c.parent_id ? "disabled title=\"Follows its main category\"" : ""}>${opt(["needs", "wants", "savings", "income", "transfer", ...(c.kind === "expense" ? ["project"] : [])], c.grp)}</select></td>
      <td><input class="cat-field" data-field="description" value="${esc(c.description || "")}" aria-label="Description"></td>
      <td class="num">${c.txn_count}</td>
      <td><input type="checkbox" class="cat-field" data-field="is_active" ${c.is_active ? "checked" : ""} ${c.is_system ? "disabled" : ""} aria-label="Shown"></td>
      <td>${c.is_system ? "" : `<select class="cat-merge" data-id="${c.id}" data-name="${esc(c.name)}" aria-label="Merge into">${mergeOpts(c)}</select>`}</td></tr>`).join("");
}

// ── Settings ─────────────────────────────────────────────────────────────────
async function loadAccounts() {
  const rows = await api("GET", "/api/accounts");
  const opt = (vals, cur) => vals.map(([v, l]) => `<option value="${v}"${v === cur ? " selected" : ""}>${l}</option>`).join("");
  $("#acct-body").innerHTML = rows.length ? rows.map((a) => `<tr data-id="${a.id}">
      <td><input class="acct-field" data-field="name" value="${esc(a.name)}" aria-label="Name"></td>
      <td><select class="acct-field" data-field="bank" aria-label="Bank">${opt([["HDFC", "HDFC"], ["CUB", "CUB"], ["IOB", "IOB"], ["OTHER", "Other"]], a.bank)}</select></td>
      <td><select class="acct-field" data-field="type" aria-label="Type">${opt([["savings", "Savings"], ["current", "Current"], ["credit_card", "Credit card"]], a.type)}</select></td>
      <td><input class="acct-field" data-field="last4" value="${esc(a.last4 || "")}" maxlength="4" style="width: 72px" aria-label="Last 4"></td>
      <td><input class="acct-field" data-field="holder_name" value="${esc(a.holder_name || "")}" aria-label="Holder name"></td>
      <td><input class="acct-field" data-field="gmail_query" value="${esc(a.gmail_query || "")}" placeholder="from:(bank) subject:(statement)" aria-label="Gmail search"></td>
      <td><button class="secondary acct-pw" data-id="${a.id}" data-name="${esc(a.name)}">${a.has_pdf_password ? "Saved · change" : "Set"}</button></td>
      <td class="num">${a.txn_count}</td>
      <td class="num"><button class="danger acct-del" data-id="${a.id}" data-name="${esc(a.name)}" data-n="${a.txn_count}">Delete</button></td></tr>`).join("")
    : `<tr><td colspan="9" class="empty">Add your bank and card accounts below.</td></tr>`;
}

async function loadGmail() {
  const s = await api("GET", "/api/gmail/status");
  let text;
  if (!s.credentials_file) text = "Not set up yet: save your Google OAuth client file as data/credentials.json (steps in the README), then connect.";
  else if (s.connected) text = `Connected as ${esc(s.email)} (read-only).`;
  else text = "Ready to connect. Clicking Connect opens Google's consent page in your browser.";
  if (s.error && s.credentials_file) text += ` <span style="color: var(--critical)">${esc(s.error)}</span>`;
  $("#gmail-status").innerHTML = text;
  $("#gm-connect").disabled = !s.credentials_file || s.connected;
  $("#gm-sync").disabled = !s.connected;
  $("#gm-disconnect").hidden = !s.connected;
}

async function loadUsage() {
  const [s, u] = await Promise.all([api("GET", "/api/settings/categorizer?check=true"), api("GET", "/api/llm/usage")]);
  $("#cat-mode").value = s.mode;
  const sub = $("#cat-mode option[value=claude_code]");
  sub.disabled = !s.subscription_allowed;
  sub.textContent = !s.subscription_allowed ? "Claude subscription (only for the person who set up the app)"
    : state.me?.is_owner ? "Claude via your subscription (Claude Code)" : "Claude via the owner's subscription (Claude Code)";
  const cli = s.claude_cli || {};
  const cliText = !cli.installed ? "Claude Code CLI not found"
    : cli.logged_in ? `Claude Code CLI signed in (${esc(cli.auth_method === "claude.ai" ? "your Claude subscription" : cli.auth_method || "signed in")})`
    : "Claude Code CLI installed but not signed in: run <span class=\"mono\">claude</span> once and log in";
  $("#cat-status").innerHTML = `
    <div>${s.api_key_set ? "✓" : "✗"} Claude API key ${s.api_key_set ? "set" : "not set (needs credits on console.anthropic.com)"}</div>
    <div>${cli.installed && cli.logged_in ? "✓" : "✗"} ${cliText}</div>
    <div>✓ Offline categorizer (always on as the last step)</div>
    <p class="hint">Order used now: ${s.chain.map(esc).join(" → ")}. ${esc(s.modes[s.mode])}.</p>`;
  $("#llm-usage").innerHTML = `<p>${plural(u.api_calls, "API call")} ($${u.cost_usd.toFixed(4)}) · ${plural(u.subscription_calls, "call")} through your subscription ·
    ${plural(u.local_guesses, "transaction")} currently guessed offline</p>
    <p class="hint">Claude only sees payee names, UPI IDs and narrations with every number masked. Amounts, balances and account numbers stay on this machine.
    Calls through your subscription run the official Claude Code CLI under your own sign-in and count toward your plan's usage limits; that's fine for your own use, but use an API key if you ever host this for other people.</p>`;
}

// ── Events ───────────────────────────────────────────────────────────────────
function bindPhone() {
  $$("#bottom-nav [data-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("#bottom-nav [data-more]").addEventListener("click", async () => {
    const choice = await ask($("#dlg-more"));
    if (choice === "lang") {
      changeLanguage(I18N.lang === "ta" ? "en" : "ta");
    } else if (choice === "signout" || choice === "switch") {
      signOut({ switching: choice === "switch" });
    } else if (LOADERS[choice]) showTab(choice);
  });
  document.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-pick]");
    if (chip) openPicker(chip.dataset.pick);
    const cat = e.target.closest("#dlg-pick [data-cat]");
    if (cat) pickCategory(cat.dataset.cat);
  });
  $("#pk-search").addEventListener("input", filterPicker);
  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* the app works without it; only sharing needs it */ });
  }
}

// Statements shared from WhatsApp/Gmail/Files: the service worker parked them; upload them now.
async function receiveSharedFiles() {
  const params = new URLSearchParams(location.search);
  const shared = params.get("shared");
  if (shared === null) return;
  history.replaceState(null, "", "/#import");
  showTab("import");
  if (shared === "none" || !("caches" in window)) {
    toast("To share statements into Expenses, open the app from your home screen once, then share again.", 8000);
    return;
  }
  const cache = await caches.open("expenses-shared");
  const files = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    const blob = await res.blob();
    files.push(new File([blob], decodeURIComponent(res.headers.get("X-Filename") || "statement.pdf"), { type: blob.type }));
    await cache.delete(req);
  }
  if (files.length) await handleFiles(files);
  else toast("Nothing arrived to import. Share a PDF or Excel statement.");
}

function bind() {
  bindProjects();
  $$("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  window.addEventListener("hashchange", () => showTab(currentTab()));
  document.addEventListener("click", (e) => {
    const go = e.target.closest("[data-goto]");
    if (go) showTab(go.dataset.goto);
    const open = e.target.closest("[data-open]");
    if (open) openDetails(+open.dataset.open).catch(fail);
  });
  document.addEventListener("keydown", (e) => {
    const open = e.target.closest?.("[data-open]");
    if (open && e.key === "Enter") openDetails(+open.dataset.open).catch(fail);
  });
  document.addEventListener("change", (e) => {
    if (e.target.matches(".cat-select")) onCategoryChange(e.target);
    if (e.target.matches(".rv-cb")) updateAcceptButton();
  });
  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.dash && currentTab() === "dashboard") renderTrend($("#chart-trend"), state.dash.trend); }, 150);
  });

  // Dashboard
  $$("#dash-period button").forEach((b) => b.addEventListener("click", () => {
    state.period = b.dataset.p;
    $$("#dash-period button").forEach((x) => x.classList.toggle("active", x === b));
    loadDashboard().catch(fail);
  }));
  $("#dash-month").addEventListener("change", () => { state.dashMonthPicked = true; loadDashboard().catch(fail); });

  // Plan & budgets
  $("#plan-create").addEventListener("click", () => createPlan(true));
  $("#plan-offline").addEventListener("click", () => createPlan(false));
  $("#budget-body").addEventListener("change", async (e) => {
    if (!e.target.matches(".budget-input")) return;
    try {
      const r = await api("PUT", `/api/budgets/${e.target.dataset.id}`, { monthly: e.target.value });
      toast(r.monthly ? `${r.category}: budget set to ${money(r.monthly, true)} a month` : `${r.category}: budget removed`);
    } catch (err) { fail(err); }
  });
  $("#dash-account").addEventListener("change", () => loadDashboard().catch(fail));

  // Transactions
  let qTimer;
  $("#f-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(() => loadTxns(true).catch(fail), 250); });
  ["#f-month", "#f-account", "#f-category", "#f-source", "#f-review"].forEach((s) => $(s).addEventListener("change", () => loadTxns(true).catch(fail)));
  $("#txn-more").addEventListener("click", () => loadTxns(false).catch(fail));

  // Review
  $("#rv-all").addEventListener("change", (e) => { $$(".rv-cb").forEach((c) => { c.checked = e.target.checked; }); updateAcceptButton(); });
  $("#rv-accept").addEventListener("click", async () => {
    const ids = $$(".rv-cb:checked").map((c) => +c.value);
    try {
      const r = await api("POST", "/api/transactions/accept", { ids });
      toast(`Accepted ${plural(r.accepted, "transaction")}. Those payees now follow your rules.`);
      refreshBadge(); loadReview();
    } catch (err) { fail(err); }
  });
  $("#rv-retry").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const r = await api("POST", "/api/recategorize", { scope: "uncategorized" });
      const bits = [];
      if (r.by_source.llm) bits.push(`${r.by_source.llm} by Claude`);
      if (r.by_source.local) bits.push(`${r.by_source.local} guessed offline`);
      if (r.by_source.fallback) bits.push(`${r.by_source.fallback} still uncategorized`);
      toast(`${plural(r.total, "transaction")} re-checked: ${bits.join(", ") || "no change"}.${r.llm_error ? ` Claude unavailable: ${r.llm_error}` : ""}`, 7000);
      refreshBadge(); loadReview();
    } catch (err) { fail(err); } finally { e.target.disabled = false; }
  });

  // Import
  const dz = $("#dropzone");
  $("#imp-file").addEventListener("change", (e) => { if (e.target.files.length) handleFiles(e.target.files).finally(() => { e.target.value = ""; }); });
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove("over")));
  dz.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files); });
  $("#stmt-body").addEventListener("click", async (e) => {
    const b = e.target.closest(".stmt-del");
    if (!b || !confirm(`Remove "${b.dataset.name}" and the ${b.dataset.n} transactions it added?`)) return;
    try { const r = await api("DELETE", `/api/statements/${b.dataset.id}`); toast(`Removed ${plural(r.deleted_transactions, "transaction")}`); await loadMeta(); loadStatements(); refreshBadge(); } catch (err) { fail(err); }
  });

  // Net banking
  $("#nb-account").addEventListener("change", renderNbBank);
  $("#nb-url").addEventListener("change", async (e) => {
    const b = nbBank();
    if (!b) return;
    try { nb.banks = await api("PUT", `/api/netbanking/banks/${b.bank}`, { login_url: e.target.value }); toast(`Login page saved for ${b.name}`); }
    catch (err) { fail(err); renderNbBank(); }
  });
  $("#nb-open").addEventListener("click", async () => {
    const acct = nbAccount();
    if (!acct) return;
    try {
      nb.importsSeen = 0;
      renderNbSession(await api("POST", "/api/netbanking/session", { account_id: acct.id }));
      startNbPolling();
    } catch (err) { fail(err); }
  });
  $("#nb-period").addEventListener("change", (e) => {
    const custom = e.target.value === "custom";
    $("#nb-from").hidden = !custom; $("#nb-to").hidden = !custom;
  });
  $("#nb-fetch").addEventListener("click", () => {
    const p = nbPeriod();
    if ($("#nb-period").value === "custom" && (!p.start || !p.end)) { toast("Pick both dates"); return; }
    nbAction("replay", p);
  });
  $("#nb-record").addEventListener("click", () => nbAction($("#nb-record").dataset.recording ? "record_stop" : "record_start"));
  // Logs out of the bank, then closes. If the app couldn't find Log out, the button becomes “Close anyway”.
  $("#nb-close").addEventListener("click", () => nbAction("close", { force: $("#nb-close").dataset.force === "1" }));

  // Rules
  $$("#rules-source button").forEach((b) => b.addEventListener("click", () => {
    state.rulesSource = b.dataset.source;
    $$("#rules-source button").forEach((x) => x.classList.toggle("active", x === b));
    loadRules().catch(fail);
  }));
  let rTimer;
  $("#rules-q").addEventListener("input", () => { clearTimeout(rTimer); rTimer = setTimeout(() => loadRules().catch(fail), 250); });
  $("#rule-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("POST", "/api/rules", { pattern: $("#rf-pattern").value, match_type: $("#rf-type").value, direction: $("#rf-dir").value, category_id: +$("#rf-cat").value });
      toast(`Rule added. It now categorizes ${plural(r.matched_transactions, "transaction")}.`);
      $("#rf-pattern").value = "";
      state.rulesSource = "user";
      $$("#rules-source button").forEach((x) => x.classList.toggle("active", x.dataset.source === "user"));
      loadRules(); refreshBadge();
    } catch (err) { fail(err); }
  });
  $("#rules-body").addEventListener("change", async (e) => {
    if (!e.target.matches(".rule-cat")) return;
    try { await api("PATCH", `/api/rules/${e.target.dataset.id}`, { category_id: +e.target.value }); toast("Rule updated and applied"); loadRules(); refreshBadge(); } catch (err) { fail(err); }
  });
  $("#rules-body").addEventListener("click", async (e) => {
    const b = e.target.closest(".rule-del");
    if (!b || !confirm("Delete this rule? Its transactions will be categorized again by the next matching rule or Claude.")) return;
    try { const r = await api("DELETE", `/api/rules/${b.dataset.id}`); toast(`Rule deleted. ${plural(r.recategorized, "transaction")} recategorized.`); loadRules(); refreshBadge(); } catch (err) { fail(err); }
  });

  // Categories
  $("#cat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("POST", "/api/categories", { name: $("#cf-name").value, kind: $("#cf-kind").value, description: $("#cf-desc").value, parent_id: $("#cf-parent").value || null });
      $("#cf-name").value = ""; $("#cf-desc").value = "";
      toast("Category added"); await loadMeta(); loadCategories();
    } catch (err) { fail(err); }
  });
  $("#cat-body").addEventListener("change", async (e) => {
    const el = e.target;
    const id = el.closest("tr")?.dataset.id;
    try {
      if (el.matches(".cat-field")) {
        const value = el.type === "checkbox" ? el.checked : el.value;
        await api("PATCH", `/api/categories/${id}`, { [el.dataset.field]: value });
        toast("Saved"); await loadMeta();
      } else if (el.matches(".cat-merge") && el.value) {
        const target = el.options[el.selectedIndex].text;
        if (!confirm(`Move everything in "${el.dataset.name}" to "${target}" and delete "${el.dataset.name}"?`)) { el.value = ""; return; }
        const r = await api("POST", `/api/categories/${id}/merge`, { target_id: +el.value });
        toast(`Merged: ${plural(r.moved_transactions, "transaction")} moved to ${r.into}`);
        await loadMeta(); loadCategories();
      }
    } catch (err) { fail(err); loadCategories(); }
  });

  // Accounts
  $("#acct-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("POST", "/api/accounts", { name: $("#af-name").value, bank: $("#af-bank").value, type: $("#af-type").value, last4: $("#af-last4").value, holder_name: $("#af-holder").value });
      ["#af-name", "#af-last4", "#af-holder"].forEach((s) => { $(s).value = ""; });
      toast("Account added"); await loadMeta(); loadAccounts();
    } catch (err) { fail(err); }
  });
  $("#acct-body").addEventListener("change", async (e) => {
    if (!e.target.matches(".acct-field")) return;
    const id = e.target.closest("tr").dataset.id;
    try { await api("PATCH", `/api/accounts/${id}`, { [e.target.dataset.field]: e.target.value }); toast("Saved"); await loadMeta(); } catch (err) { fail(err); loadAccounts(); }
  });
  $("#acct-body").addEventListener("click", async (e) => {
    const pw = e.target.closest(".acct-pw");
    if (pw) {
      $("#dp-text").textContent = `Used to open ${pw.dataset.name}'s PDF statements. Stored in Windows Credential Manager, not in the app's database.`;
      $("#dp-input").value = "";
      const action = await ask($("#dlg-password"));
      try {
        if (action === "save" && $("#dp-input").value) { await api("PUT", `/api/accounts/${pw.dataset.id}/pdf-password`, { password: $("#dp-input").value }); toast("Password saved"); }
        else if (action === "clear") { await api("PUT", `/api/accounts/${pw.dataset.id}/pdf-password`, { password: "" }); toast("Saved password removed"); }
        loadAccounts();
      } catch (err) { fail(err); }
      return;
    }
    const del = e.target.closest(".acct-del");
    if (del && confirm(`Delete ${del.dataset.name} and its ${del.dataset.n} transactions? This can't be undone.`)) {
      try { await api("DELETE", `/api/accounts/${del.dataset.id}`); toast("Account deleted"); await loadMeta(); loadAccounts(); } catch (err) { fail(err); }
    }
  });

  // Categorizer choice
  $("#cat-mode").addEventListener("change", async (e) => {
    try {
      await api("PUT", "/api/settings/categorizer", { mode: e.target.value });
      toast("Saved. Applies to the next import or re-check.");
      await loadMeta(); loadUsage().catch(fail);
    } catch (err) { fail(err); }
  });

  // Gmail
  $("#gm-connect").addEventListener("click", async (e) => {
    e.target.disabled = true;
    toast("Complete the Google sign-in in the browser window that just opened…", 10000);
    try { await api("POST", "/api/gmail/connect"); toast("Gmail connected"); } catch (err) { fail(err); }
    loadGmail().catch(fail);
  });
  $("#gm-disconnect").addEventListener("click", async () => { await api("POST", "/api/gmail/disconnect").catch(fail); loadGmail().catch(fail); });
  $("#gm-sync").addEventListener("click", async (e) => {
    e.target.disabled = true;
    $("#gm-result").innerHTML = `<div class="result"><div class="meta">Searching Gmail and importing…</div></div>`;
    try {
      const r = await api("POST", "/api/gmail/sync", {});
      $("#gm-result").innerHTML = r.accounts.map((a) => `<div class="result${a.problems.length ? " error" : ""}">
        <div class="title">${esc(a.account)}</div>
        <div class="meta" style="color: var(--text-2)">${plural(a.messages, "new email")} · ${plural(a.imported, "statement")} imported · ${plural(a.new_transactions, "new transaction")}${a.skipped ? ` · ${a.skipped} seen before` : ""}</div>
        ${a.problems.map((p) => `<div class="meta">${esc(p)}</div>`).join("")}</div>`).join("");
      await loadMeta(); refreshBadge();
    } catch (err) { $("#gm-result").innerHTML = ""; fail(err); } finally { e.target.disabled = false; }
  });
}

// ── Sign-in ──────────────────────────────────────────────────────────────────
const gate = { person: null, auth: null };
const LAST_PERSON_KEY = "et.lastPerson";  // who signed in on this device last: their PIN pad comes up first
const GATE_PARTS = ["#gate-setup", "#gate-remote", "#gate-people", "#gate-pin", "#gate-add", "#gate-reset"];

function lastPerson() { try { return localStorage.getItem(LAST_PERSON_KEY); } catch { return null; } }
function rememberPerson(id) { try { if (id) localStorage.setItem(LAST_PERSON_KEY, String(id)); else localStorage.removeItem(LAST_PERSON_KEY); } catch { /* private mode */ } }

function showGatePart(sel) { GATE_PARTS.forEach((s) => { $(s).hidden = s !== sel; }); }

async function showGate(auth, { list = false } = {}) {
  auth = auth || await api("GET", "/api/auth/state");
  gate.auth = auth;
  document.body.classList.add("signed-out");
  $("#gate").hidden = false;
  $("#who").hidden = true;
  if (auth.setup_needed) {
    showGatePart(auth.can_setup ? "#gate-setup" : "#gate-remote");
    if (auth.can_setup) $("#setup-name").focus();
    return;
  }
  $("#people-list").innerHTML = auth.people.map((p) => `<button class="person" data-id="${p.id}"><span class="initial">${esc(p.name[0].toUpperCase())}</span>${esc(p.name)}</button>`).join("");
  $$("#people-list .person").forEach((b) => b.addEventListener("click", () => askPin(auth.people.find((p) => String(p.id) === b.dataset.id))));
  const known = !list && auth.people.find((p) => String(p.id) === lastPerson());
  if (known) return askPin(known);
  showGatePart("#gate-people");
}

function askPin(person) {
  gate.person = person;
  showGatePart("#gate-pin");
  $("#pin-title").textContent = t("Hello {name}, enter your PIN", { name: person.name });
  $("#pin-input").value = ""; $("#pin-error").textContent = "";
  if (!matchMedia("(pointer: coarse)").matches) $("#pin-input").focus();  // phones use the keypad, no keyboard pop-up
}

function ownerName() { return (gate.auth?.people || []).find((p) => p.is_owner)?.name || ""; }

function openAddPerson() {
  showGatePart("#gate-add");
  const owner = ownerName();
  const here = !!gate.auth?.on_this_computer;  // on the computer that runs the app, no approval is needed
  $("#add-owner-hint").textContent = here ? t("No approval is needed on this computer.") : t("{owner} approves with their PIN.", { owner });
  $("#ga-owner-label").textContent = t("{owner}'s PIN, to approve", { owner });
  $("#ga-owner-pin").closest("label").hidden = here;
  $("#ga-owner-pin").required = !here;
  $("#gate-add-form").reset(); $("#ga-error").textContent = "";
  $("#ga-name").focus();
}

async function addPerson(e) {
  e.preventDefault();
  if ($("#ga-pin").value !== $("#ga-pin2").value) { $("#ga-error").textContent = t("The two PINs don't match."); return; }
  try {
    const body = { name: $("#ga-name").value, pin: $("#ga-pin").value };
    if (!gate.auth?.on_this_computer) body.owner_pin = $("#ga-owner-pin").value;
    const r = await api("POST", "/api/auth/add-person", body);
    rememberPerson(r.me.id);
    location.reload();
  } catch (err) {
    $("#ga-error").textContent = err.data?.owner_pin
      ? `${t("{owner}'s PIN:", { owner: ownerName() })} ${serverMessage(err.message.replace(/^.*?'s PIN: /, ""))}` : t(err.message);
    if (err.data?.owner_pin) $("#ga-owner-pin").value = "";
  }
}

async function forgotPin() {
  const person = gate.person;
  showGatePart("#gate-reset");
  $("#reset-form").hidden = true; $("#reset-form").reset(); $("#rs-error").textContent = "";
  $("#reset-text").textContent = "";
  try {
    const r = await api("POST", "/api/auth/forgot", { profile_id: person.id });
    if (r.method === "file") {
      $("#reset-text").textContent = t("A code is in the file {file} in {folder}. It just opened in File Explorer. Type the code below and choose a new PIN.",
        { file: r.file, folder: r.folder });
      $("#reset-form").hidden = false;
      $("#rs-code").focus();
    } else if (r.method === "ask_owner") {
      $("#reset-text").textContent = t("Ask {owner} to give you a new PIN: Settings → People → Reset PIN. Or reset it on the computer that runs the app.", { owner: r.owner || "" });
    } else {
      $("#reset-text").textContent = t("Reset your PIN on the computer that runs the app: open Expenses there, tap your name, then “Forgot PIN?”.");
    }
  } catch (err) { $("#reset-text").textContent = t(err.message); }
}

async function resetPin(e) {
  e.preventDefault();
  if ($("#rs-pin").value !== $("#rs-pin2").value) { $("#rs-error").textContent = t("The two PINs don't match."); return; }
  try {
    const r = await api("POST", "/api/auth/reset", { profile_id: gate.person.id, code: $("#rs-code").value, pin: $("#rs-pin").value });
    rememberPerson(r.me.id);
    location.reload();
  } catch (err) { $("#rs-error").textContent = t(err.message); }
}

async function signOut({ switching = false } = {}) {
  if (switching) rememberPerson(null);  // show everyone, not this device's last person
  await api("POST", "/api/auth/signout").catch(() => {});
  location.reload();
}

// Sign-in errors come from the server in English; show them in the chosen language.
function serverMessage(msg) {
  let m = msg.match(/^Wrong PIN\. (\d+) tr(?:ies|y) left\.$/);
  if (m) return t("Wrong PIN. {n} tries left.", { n: m[1] });
  m = msg.match(/^Too many wrong PINs\. Try again in (\d+) minutes?\.$/);
  if (m) return t("Too many wrong PINs. Try again in {n} minutes.", { n: m[1] });
  return t(msg);
}

async function signIn(e) {
  e.preventDefault();
  const pin = $("#pin-input").value;
  if (!pin) return;
  try {
    await api("POST", "/api/auth/signin", { profile_id: gate.person.id, pin });
    rememberPerson(gate.person.id);
    location.reload();
  } catch (err) {
    $("#pin-error").textContent = serverMessage(err.message);
    $("#pin-input").value = "";
  }
}

async function setUp(e) {
  e.preventDefault();
  const pin = $("#setup-pin").value;
  if (pin !== $("#setup-pin2").value) { $("#setup-error").textContent = "The two PINs don't match."; return; }
  try {
    const r = await api("POST", "/api/auth/setup", { name: $("#setup-name").value, pin });
    rememberPerson(r.me.id);
    location.reload();
  } catch (err) { $("#setup-error").textContent = err.message; }
}

function bindGate() {
  $("#pin-form").addEventListener("submit", signIn);
  $("#setup-form").addEventListener("submit", setUp);
  $("#pin-back").addEventListener("click", () => showGate(gate.auth, { list: true }).catch(fail));
  $$("[data-gate-back]").forEach((b) => b.addEventListener("click", () => (gate.person && !$("#gate-reset").hidden ? askPin(gate.person) : showGate(gate.auth, { list: true }))));
  $("#gate-add-open").addEventListener("click", openAddPerson);
  $("#gate-add-form").addEventListener("submit", addPerson);
  $("#pin-forgot").addEventListener("click", forgotPin);
  $("#reset-form").addEventListener("submit", resetPin);
  $("#switch-person").addEventListener("click", () => signOut({ switching: true }));
  $$("#keypad [data-k]").forEach((b) => b.addEventListener("click", () => {
    const input = $("#pin-input");
    input.value = b.dataset.k === "del" ? input.value.slice(0, -1) : (input.value + b.dataset.k).slice(0, 8);
  }));
  $("#sign-out").addEventListener("click", () => signOut());
}

// ── People (Settings) ────────────────────────────────────────────────────────
async function loadPeople() {
  $("#my-lang").value = I18N.lang;
  const list = await api("GET", "/api/people");
  const owner = !!state.me?.is_owner;
  $("#person-add").hidden = !owner;
  $("#people-body").innerHTML = `<table class="plain"><tbody>${list.map((p) => `<tr>
      <td><b>${esc(p.name)}</b>${p.you ? ` <span class="pill">you</span>` : ""}${p.is_owner ? ` <span class="pill">set up the app</span>` : ""}</td>
      <td class="num">${owner || p.you ? `<button class="link" data-rename="${p.id}">Rename</button>` : ""}
        ${owner && !p.you ? ` · <button class="link" data-resetpin="${p.id}">Reset PIN</button>` : ""}</td></tr>`).join("")}</tbody></table>`;
  $$("[data-rename]").forEach((b) => b.addEventListener("click", async () => {
    const name = prompt(t("New name"));
    if (!name) return;
    try { await api("PATCH", `/api/people/${b.dataset.rename}`, { name }); toast("Renamed"); loadPeople(); } catch (err) { fail(err); }
  }));
  $$("[data-resetpin]").forEach((b) => b.addEventListener("click", async () => {
    const pin = prompt(t("New PIN for them (4 to 8 digits). It signs them out on their devices."));
    if (!pin) return;
    try { await api("PATCH", `/api/people/${b.dataset.resetpin}`, { pin }); toast("PIN changed"); } catch (err) { fail(err); }
  }));
}

// Each person's language is saved with them, so their phone opens in it too.
async function changeLanguage(lang) {
  try {
    await api("PATCH", `/api/people/${state.me.id}`, { language: lang });
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* private mode */ }
    location.reload();
  } catch (err) { fail(err); }
}

// ── Phone access (Tailscale) and backups: the owner's Settings ──────────────
async function loadRemote() {
  $("#remote-card").hidden = !state.me?.is_owner;
  if (!state.me?.is_owner) return;
  renderRemote(await api("GET", "/api/remote"));
}

function renderRemote(s) {
  const step = (ok, text, todo = "") => `<li class="${ok ? "ok" : ""}"><span class="tick" aria-hidden="true">${ok ? "✓" : "○"}</span>
    <span>${text}${!ok && todo ? `<div class="hint">${todo}</div>` : ""}</span></li>`;
  $("#remote-steps").innerHTML = [
    step(s.installed, "Tailscale is installed on this computer", "Install it from tailscale.com/download (Windows), then sign in."),
    step(s.signed_in, "This computer is signed in to Tailscale", "Open Tailscale from the taskbar and sign in."),
    step(s.serving, "The app is shared on your private network",
      s.on_this_computer ? "Click “Turn on phone access” below." : "Turn it on from the computer that runs the app."),
  ].join("") + (s.serving && s.address ? `<li class="ok"><span class="tick" aria-hidden="true">✓</span><span>${t("Open this on the phones:")}
      <div class="address"><a href="${esc(s.address)}" data-noi18n>${esc(s.address)}</a>
      <button type="button" class="link" id="remote-copy">${t("Copy")}</button></div></span></li>` : "");
  const can = s.on_this_computer && s.installed && s.signed_in;
  $("#remote-actions").innerHTML = can
    ? (s.serving ? `<button class="ghost" data-remote="off">Turn off phone access</button>` : `<button class="primary" data-remote="on">Turn on phone access</button>`)
    : "";
  $$("[data-remote]").forEach((b) => b.addEventListener("click", () => switchRemote(b.dataset.remote, b)));
  $("#remote-copy")?.addEventListener("click", () => navigator.clipboard?.writeText(s.address).then(() => toast(t("Copied")), () => {}));
}

async function switchRemote(action, button) {
  button.disabled = true;
  $("#remote-output").hidden = true;
  try {
    const r = await api("POST", `/api/remote/${action}`);
    renderRemote({ ...r, on_this_computer: true });
    // The first time, Tailscale asks to turn on HTTPS for your network and prints the link to do that.
    if (!r.ok && r.output) { $("#remote-output").textContent = r.output; $("#remote-output").hidden = false; }
  } catch (err) { fail(err); } finally { button.disabled = false; }
}

async function loadBackup() {
  $("#backup-card").hidden = !state.me?.is_owner;
  if (!state.me?.is_owner) return;
  renderBackup(await api("GET", "/api/backup"));
}

function renderBackup(b) {
  if (document.activeElement !== $("#bk-folder")) $("#bk-folder").value = b.folder || "";
  $("#bk-folder").disabled = b.on_this_computer === false;
  $("#bk-suggest").hidden = !b.suggestion || b.folder === b.suggestion || b.on_this_computer === false;
  $("#bk-suggest").dataset.path = b.suggestion || "";
  $("#bk-run").disabled = !b.folder;
  $("#bk-status").textContent = !b.folder ? t("No backup folder yet.")
    : b.last ? t("Last backup {when}; next around {next}.", { when: fmtDateTime(b.last), next: fmtDateTime(b.next) })
    : t("No backup yet: the first one runs within the hour.");
}

const fmtDateTime = (iso) => new Date(iso).toLocaleString(I18N.locale, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

function bindBackup() {
  $("#backup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try { renderBackup({ ...(await api("PUT", "/api/backup", { folder: $("#bk-folder").value })), on_this_computer: true }); toast(t("Backup folder saved")); }
    catch (err) { fail(err); }
  });
  $("#bk-suggest").addEventListener("click", () => { $("#bk-folder").value = $("#bk-suggest").dataset.path; $("#backup-form").requestSubmit(); });
  $("#bk-run").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      const r = await api("POST", "/api/backup/run");
      renderBackup({ ...r, on_this_computer: true });
      toast(t("Backed up {n} databases.", { n: r.databases }));
    } catch (err) { fail(err); } finally { e.target.disabled = false; }
  });
}

function bindPeople() {
  $("#my-lang").addEventListener("change", (e) => changeLanguage(e.target.value));
  $("#person-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const p = await api("POST", "/api/people", { name: $("#pf-name").value, pin: $("#pf-pin").value });
      e.target.reset();
      toast(t("Added {name}. They sign in with their name and PIN.", { name: p.name }));
      loadPeople();
    } catch (err) { fail(err); }
  });
  $("#mypin-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("PATCH", `/api/people/${state.me.id}`, { current_pin: $("#mp-current").value, pin: $("#mp-new").value });
      e.target.reset();
      toast("PIN changed. Your other devices are signed out.");
    } catch (err) { fail(err); }
  });
}

(async function init() {
  bind();
  bindGate();
  bindPeople();
  bindBackup();
  bindPhone();
  const auth = await api("GET", "/api/auth/state").catch(() => null);
  await setLanguage(auth?.me?.language || storedLang());  // before signing in: this phone's last choice
  $("#more-lang").textContent = I18N.lang === "ta" ? "English" : "தமிழ்";
  if (!auth?.me) { await showGate(auth || undefined).catch(fail); return; }
  state.me = auth.me;
  $("#who-name").textContent = auth.me.name;
  $("#who").hidden = false;
  try { await loadMeta(); } catch (err) { fail(err); }
  refreshBadge();
  showTab(currentTab());
  receiveSharedFiles().catch(fail);
})();
