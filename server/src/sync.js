// Scheduled sync of every connected source, one at a time. A failing source is recorded and never breaks the others or the app.
// A refused login twice in a row locks a source (no more attempts) so an account is never locked by a retry loop.
// Website trouble makes the automatic sync wait a day before trying that source again (connections.js has the rules).
import cron from "node-cron";
import crypto from "node:crypto";
import { q, tx, audit, bumpRev } from "./db.js";
import { refreshRates, normCur } from "./fx.js";
import { ilDate } from "./autodetect.js";
import { logError } from "./errlog.js";
import { ingest } from "./sources/ingest.js";
import { fetchWise } from "./sources/wise.js";
import { scrape } from "./sources/scraper.js";
import { recordSnapshot, detectTransfers, GAP_WAIT_HOURS } from "./engine.js";
import { getCreds, isLocked, isResting, recordResult, markTested, LABELS, KINDS, baseOf, validId, connName } from "./connections.js";
import { scrub } from "./secrets.js";
import { notifyOnce, clearNotified, remindOldGaps } from "./notify.js";
import { failNotice, personLang } from "./syncFailNotice.js";
import { fillJars } from "./jars.js";
import { pushNewAlerts } from "./alertPush.js";

const HISTORY_DAYS = +process.env.HISTORY_DAYS || 365; // default for the first import of a source, changeable in Settings
const getSet = async (k, d) => { const r = await q("SELECT value FROM settings WHERE key=$1", [k]); return r.rowCount ? r.rows[0].value : d; };
const putSet = (k, v) => q("INSERT INTO settings (key,value) VALUES ($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=$2::jsonb", [k, JSON.stringify(v)]);
// Settings → Connections: how often the server syncs by itself (hours, 0 = never), how much the first import reads, and the routine window.
// The automatic sync runs at fixed times of day: the first at "at" (HH:MM), then every "hours" hours, in the time zone the app was
// last saved from. A tick every few minutes runs the latest slot that has passed and has not run yet, so a restart or a missed
// tick never skips one.
const validTz = (z) => { try { new Intl.DateTimeFormat("en-GB", { timeZone: z }); return true; } catch { return false; } };
const localMinutes = (tz, d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, +x.value]));
  return p.hour * 60 + p.minute + p.second / 60;
};
const slotMinutes = (at, hours) => {
  const [h, m] = String(at).split(":").map(Number), start = h * 60 + m, out = [];
  for (let k = 0; k * hours * 60 < 1440; k++) out.push((start + k * hours * 60) % 1440);
  return out.sort((a, b) => a - b);
};
// timestamps of the latest slot that has passed and of the next one
export function slotsAround(at, hours, tz, now = new Date()) {
  const slots = slotMinutes(at, hours), n = localMinutes(tz, now), at0 = now.getTime();
  const past = slots.filter((s) => s <= n), prev = past.length ? past[past.length - 1] - n : slots[slots.length - 1] - 1440 - n;
  const fut = slots.filter((s) => s > n), nxt = fut.length ? fut[0] - n : slots[0] + 1440 - n;
  // on the minute: "now" carries milliseconds the clock above does not, so an unrounded slot moved with each 5-minute tick and the
  // same slot ran twice (a second bank login 5 minutes after the first, most days)
  const minute = (ms) => new Date(Math.round(ms / 60000) * 60000);
  return { prev: minute(at0 + prev * 60000), next: minute(at0 + nxt * 60000) };
}
export async function getSyncSettings() {
  const hours = await getSet("sync_hours", 8), at = await getSet("sync_at", "06:00"), tz = await getSet("sync_tz", Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  return { hours, at, tz, next: hours ? slotsAround(at, hours, tz).next.toISOString() : null, firstDays: await getSet("sync_first_days", HISTORY_DAYS), routineDays: await getSet("sync_routine_days", 30), lastAuto: await getSet("sync_last_auto", null) };
}
export async function putSyncSettings(b) {
  const pick = (v, ok) => (ok.includes(+v) ? +v : undefined);
  const h = pick(b.hours, [0, 4, 6, 8, 12, 24]), f = pick(b.firstDays, [90, 180, 365, 730, 1825]), r = pick(b.routineDays, [14, 30, 60, 90]);
  if (h !== undefined) await putSet("sync_hours", h);
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(b.at || "")) await putSet("sync_at", b.at);
  if (typeof b.tz === "string" && validTz(b.tz)) await putSet("sync_tz", b.tz);
  if (f !== undefined) await putSet("sync_first_days", f);
  if (r !== undefined) await putSet("sync_routine_days", r);
  return getSyncSettings();
}

async function account(c, name, currency, patch = {}) {
  const r = await c.query("SELECT * FROM accounts WHERE name=$1 AND currency=$2", [name, currency]);
  if (r.rowCount) return r.rows[0];
  const kind = patch.kind || "bank";
  const n = await c.query(
    "INSERT INTO accounts (name,currency,kind,source,subtitle,in_net_worth,sort) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    [name, currency, kind, patch.source || "manual", patch.subtitle || "", kind !== "card", { bank: 0, card: 1, wallet: 3, pension: 4 }[kind] ?? 50]);
  return n.rows[0];
}

async function setBalance(a, value) {
  await tx(async (c) => {
    await c.query("UPDATE accounts SET balance=$2, balance_at=now() WHERE id=$1", [a.id, value]);
    await recordSnapshot(c, a, value);
    await bumpRev(c);
  });
}

const firstTime = async (source) => (await q("SELECT 1 FROM transactions WHERE source=$1 LIMIT 1", [source])).rowCount === 0;

// "payment 3 of 10": the bank reports it for card purchases in instalments; some banks only put it in the description
const instFromText = (s = "") => {
  const m = String(s).match(/תשלום\s*(\d{1,2})\s*(?:\/|מתוך)\s*(\d{1,2})/) || String(s).match(/payment\s*(\d{1,2})\s*(?:\/|of)\s*(\d{1,2})/i) || String(s).match(/(\d{1,2})\s*מתוך\s*(\d{1,2})/);
  return m && +m[2] >= 2 && +m[2] <= 60 && +m[1] >= 1 && +m[1] <= +m[2] ? { n: +m[1], total: +m[2] } : null;
};
const instOf = (t) => {
  const n = Number(t.installments && t.installments.number), tot = Number(t.installments && t.installments.total);
  // the bank sometimes sends the total without the number ("null/3"): then read it from the text, or leave the instalment out
  const i = tot >= 2 && n >= 1 && n <= tot ? { n, total: tot } : instFromText(t.memo) || instFromText(t.description);
  return i ? { instN: i.n, instTotal: i.total } : {};
};
// A card purchase is often listed with a charged amount of 0 until the bank has processed it. The amount you spent is the original one, so show that
// (in shekels only: a foreign amount cannot be converted until the bank has charged it).
export const shownAmount = (t) => (t.chargedAmount === 0 && t.originalAmount && (!t.originalCurrency || t.originalCurrency === "ILS") ? t.originalAmount : (t.chargedAmount ?? t.originalAmount));
// Map one scraped account to the rows the importer takes
export const toRows = (acc) => (acc.txns || []).map((t) => ({
  date: ilDate(t.date), description: t.description, amount: shownAmount(t),
  currency: normCur(t.chargedCurrency) || "ILS",
  // A bank reference number repeats for recurring items (a monthly salary, a standing order), so it is only part of the id:
  // account + reference + date + amount. legacyId is the id older versions used, so earlier imports are recognised.
  externalId: t.identifier ? `${acc.accountNumber}:${t.identifier}:${String(t.date).slice(0, 10)}:${t.chargedAmount ?? t.originalAmount}` : undefined,
  stableKey: t.identifier ? `${acc.accountNumber}:${t.identifier}:${String(t.date).slice(0, 10)}` : undefined,
  legacyId: t.identifier ? `${acc.accountNumber}:${t.identifier}` : undefined,
  pending: t.status === "pending", bankCategory: t.category,
  ...instOf(t),
  details: { ...t, account: acc.accountNumber ?? null }, // everything the bank returned for it
})).filter((r) => typeof r.amount === "number");

// What a sync really read, not just what was asked for. Banks only keep about a year of history online: when the oldest row they returned
// is much newer than the start date requested, say so, instead of implying the whole range was read.
function readNote(days, seen, oldest, added, today = new Date()) {
  if (!seen || !oldest) return `asked for the last ${days} days, the bank returned no transactions`;
  const asked = new Date(today.getTime() - days * 864e5), gotFrom = new Date(oldest);
  const short = (gotFrom - asked) / 864e5 > 45;
  return `read ${seen} transactions back to ${oldest}, ${added} new` + (short ? `. You asked for ${days} days, but the bank only returned history back to ${oldest}. Banks usually keep about 12 months online. For older history, import their statement export (Settings → App and data)` : "");
}

const BANKS = Object.fromEntries(Object.keys(KINDS).filter((k) => k !== "wise").map((k) => [k, [LABELS[k], KINDS[k]]]));

const RUN = {
  async wise(creds, opts = {}, ctx = { id: "wise", name: "Wise" }) {
    const days = opts.days || ((await firstTime(ctx.id)) ? await getSet("sync_first_days", HISTORY_DAYS) : await getSet("sync_routine_days", 30));
    const w = await fetchWise(creds.token, { days });
    ctx.fetched = true; // the login worked: a failure from here on is the app's own, never a refused login
    let added = 0;
    for (const b of w.balances) {
      const a = await tx((c) => account(c, ctx.name, b.currency, { kind: "wallet", source: ctx.id, subtitle: `${b.currency} balance` }));
      const rows = w.transactions.filter((t) => t.currency === b.currency);
      if (rows.length) added += (await ingest({ name: ctx.name, currency: b.currency, source: ctx.id }, rows, { mergeManual: true })).added;
      await setBalance(a, b.value);
    }
    const dates = w.transactions.map((t) => ilDate(t.date || "")).filter(Boolean).sort();
    return { added, message: w.note, days, seen: w.transactions.length, oldest: dates[0] || null };
  },
  ...Object.fromEntries(Object.entries(BANKS).map(([key, [name, kind]]) => [key, async (creds, opts = {}, ctx = { id: key, name: name }) => {
    const flag = `backfill:${ctx.id}`;
    const backfill = (await q("SELECT 1 FROM settings WHERE key=$1", [flag])).rowCount > 0;
    const days = opts.days || ((await firstTime(ctx.id)) || backfill ? await getSet("sync_first_days", HISTORY_DAYS) : await getSet("sync_routine_days", 30));
    const res = await scrape(key, creds, days, ctx.id);
    ctx.fetched = true; // the login worked: a failure from here on is the app's own, never a refused login
    let added = 0, seen = 0, oldest = null;
    const accs = res.accounts || [], split = accs.length > 1; // one login can hold several cards or accounts: each gets its own
    const taken = new Set();
    for (const [i, acc] of accs.entries()) {
      const rows = toRows(acc);
      seen += rows.length;
      for (const r of rows) if (!oldest || r.date < oldest) oldest = r.date;
      let accName = ctx.name;
      if (split) { // "Max ·· 1234"; two with the same last digits get a number
        const tail = String(acc.accountNumber ?? "").replace(/\s/g, "").slice(-4) || String(i + 1);
        accName = `${ctx.name} ·· ${tail}`;
        for (let n = 2; taken.has(accName); n++) accName = `${ctx.name} ·· ${tail}-${n}`;
        taken.add(accName);
      }
      const a = await tx(async (c) => {
        const row = await account(c, accName, "ILS", { kind, source: ctx.id, subtitle: split ? `${kind === "card" ? "Card" : "Account"} ending ${accName.slice(-4)}` : undefined });
        if (split && acc.accountNumber != null) { // this login used to be one combined account: move what belongs to this one across
          const num = String(acc.accountNumber);
          for (const col of ["from_name", "to_name"]) // rows keep the card number in their details, and older ones in their id ("1234:reference:date:amount")
            await c.query(`UPDATE transactions SET ${col}=$3 WHERE source=$1 AND ${col}=$2 AND (details->>'account'=$4 OR external_id LIKE $5)`, [ctx.id, ctx.name, accName, num, num.replace(/[\\%_]/g, "\\$&") + ":%"]);
        }
        return row;
      });
      added += (await ingest({ name: accName, currency: "ILS", source: ctx.id }, rows)).added;
      if (typeof acc.balance === "number") await setBalance(a, acc.balance);
    }
    if (split) await tx(async (c) => { // the old combined account goes: whatever could not be matched to a card moves to the busiest one
      const left = (await c.query("SELECT 1 FROM transactions WHERE from_name=$1 OR to_name=$1 LIMIT 1", [ctx.name])).rowCount;
      if (left && taken.size) {
        const busiest = (await c.query("SELECT n FROM (SELECT name AS n, (SELECT count(*) FROM transactions t WHERE t.from_name=a.name OR t.to_name=a.name) AS k FROM accounts a WHERE a.source=$1 AND a.name = ANY($2)) x ORDER BY k DESC LIMIT 1", [ctx.id, [...taken]])).rows[0]?.n;
        if (busiest) for (const col of ["from_name", "to_name"]) await c.query(`UPDATE transactions SET ${col}=$2 WHERE ${col}=$1`, [ctx.name, busiest]);
      }
      await c.query("DELETE FROM accounts WHERE source=$1 AND name=$2", [ctx.id, ctx.name]);
    });
    await q("DELETE FROM settings WHERE key=$1", [flag]); // the one-off history re-read is done
    return { added, message: readNote(days, seen, oldest, added), days, seen, oldest };
  }])),
};

export const SOURCE_NAMES = Object.keys(RUN);
const labelOf = (id) => connName(id).catch(() => LABELS[baseOf(id)] || id);
// every connection that can sync: each provider, plus the extra logins that have credentials
const allIds = async () => [...SOURCE_NAMES, ...(await q("SELECT source FROM credentials")).rows.map((r) => r.source).filter((x) => x.includes("~") && validId(x))];

// Only one connection job (test, sync or device verification) runs at a time, so a bank is never hit twice at once,
// the scraper is never overloaded, and the browser profile is never opened twice. Each job has its own id: a verification
// window sends it with every request, so a stale window can never drive, close or "verify" the one that replaced it.
let job = null;
export const activeJob = () => {
  if (job?.expires && Date.now() > job.expires) job = null; // a verification window nobody closed
  return job ? { id: job.id, source: job.source, kind: job.kind, since: job.since, items: job.items || {} } : null;
};
const KIND = { test: "A test", sync: "A sync", assist: "A device verification" };
const busyResult = () => ({ ok: false, busy: true, job: activeJob(), error: `${KIND[job.kind]} is already running (${job.source === "all" ? "all sources" : LABELS[baseOf(job.source)] || job.source}). Wait for it to finish.` });
export function acquireJob(source, kind, ttlMs = 0) {
  if (activeJob()) return busyResult();
  job = { id: crypto.randomUUID(), source, kind, since: Date.now(), expires: ttlMs ? Date.now() + ttlMs : null, items: {} };
  return null;
}
// what each connection of the running job is doing: waiting, syncing, done or failed (shown live in the app)
const setItem = (name, patch) => { if (job) job.items[name] = { ...(job.items[name] || {}), ...patch }; };
export const extendJob = (ttlMs) => { if (job?.expires) job.expires = Date.now() + ttlMs; };
export const releaseJob = (kind) => { if (job && (!kind || job.kind === kind)) job = null; };
async function withJob(source, kind, fn) {
  const busy = acquireJob(source, kind);
  if (busy) return busy;
  try { return await fn(); } finally { releaseJob(kind); }
}

export const syncSource = (name, opts = {}) => {
  if (!RUN[baseOf(name)] || !validId(name)) throw new Error("unknown source " + name);
  return withJob(name, "sync", () => syncInner(name, opts));
};
async function syncInner(name, opts = {}) {
  const creds = await getCreds(name);
  if (!creds) { setItem(name, { state: "skipped" }); return { ok: false, skipped: true, error: "not connected" }; }
  const label = await labelOf(name);
  if (await isLocked(name)) { setItem(name, { state: "failed", msg: "locked after failed attempts" }); return { ok: false, locked: true, error: `${label} is locked after failed attempts. Check the credentials, then unlock it in Settings.` }; }
  setItem(name, { state: "syncing", at: Date.now() });
  const run = await q("INSERT INTO sync_runs (source,origin) VALUES ($1,$2) RETURNING id", [name, opts.origin || "manual"]);
  const ctx = { id: name, name: label };
  try {
    const res = await RUN[baseOf(name)](creds, opts, ctx);
    await q("UPDATE sync_runs SET finished_at=now(), ok=true, added=$2, message=$3, days=$4, seen=$5, oldest=$6 WHERE id=$1", [run.rows[0].id, res.added, res.message || "", res.days ?? null, res.seen ?? null, res.oldest || null]);
    await recordResult(name, true);
    await clearNotified(`fail:${name}`);
    if (res.added) await audit(null, "Sync", `${label} synced · ${res.added} new transactions`);
    await q("UPDATE app_meta SET value=(value::int+1)::text WHERE key='rev'");
    setItem(name, { state: "done", added: res.added || 0 });
    return { ok: true, ...res };
  } catch (e) {
    const msg = (ctx.fetched ? "AFTER_LOGIN: " : "") + scrub(e.message || e, Object.values(creds)); // never include credentials
    await q("UPDATE sync_runs SET finished_at=now(), ok=false, message=$2 WHERE id=$1", [run.rows[0].id, msg]);
    await logError({ source: "sync", action: `Sync ${label} (${opts.origin || "manual"})`, error: e, message: msg, scrub: Object.values(creds), context: { connection: name, origin: opts.origin || "manual", days: opts.days || null } });
    const locked = await recordResult(name, false, msg, creds);
    const note = failNotice({ source: name, label, msg, locked, lang: await personLang() }); // plain words; the raw error stays in the logs above
    await notifyOnce(`fail:${name}`, note.title, note.body, "high");
    setItem(name, { state: "failed", msg: String(msg).slice(0, 160) });
    return { ok: false, error: msg, locked };
  }
}

// Dry run for the "Test connection" button (spec section 9): last 30 days, summary only, nothing saved.
export const testSource = (name) => {
  if (!RUN[baseOf(name)] || !validId(name)) throw new Error("unknown source " + name);
  return withJob(name, "test", () => testInner(name));
};
async function testInner(name) {
  const creds = await getCreds(name);
  if (!creds) return { ok: false, error: "not connected" };
  if (await isLocked(name)) return { ok: false, locked: true, error: "Locked after failed attempts. Unlock it first." };
  setItem(name, { state: "syncing", at: Date.now() });
  try {
    let out;
    if (baseOf(name) === "wise") {
      const w = await fetchWise(creds.token, { days: 30 });
      out = { balances: w.balances.map((b) => ({ currency: b.currency, value: b.value })), transactions: w.transactions.length, note: w.note || "Statements are available" };
    } else {
      const res = await scrape(baseOf(name), creds, 30, name);
      out = { accounts: (res.accounts || []).map((a) => ({ balance: a.balance ?? null, transactions: (a.txns || []).length, first: toRows(a).slice(0, 3).map((r) => ({ date: r.date, description: r.description, amount: r.amount })) })) };
    }
    await recordResult(name, true);
    await markTested(name);
    setItem(name, { state: "done" });
    return { ok: true, ...out };
  } catch (e) {
    const msg = scrub(e.message || e, Object.values(creds));
    await logError({ source: "test", action: `Test connection: ${await labelOf(name)}`, error: e, message: msg, scrub: Object.values(creds), context: { connection: name } });
    const locked = await recordResult(name, false, msg, creds);
    setItem(name, { state: "failed", msg: String(msg).slice(0, 160) });
    return { ok: false, error: msg, locked };
  }
}

export const syncAll = (origin = "manual") => withJob("all", "sync", () => syncAllInner(origin));
async function syncAllInner(origin) {
  await refreshRates(7).catch((e) => console.error("rates:", e.message));
  const out = {}, ids = [];
  // the automatic sync leaves a source alone for a day after website trouble twice in a row; "Sync now" still tries it
  for (const s of await allIds()) if (origin !== "auto" || !(await isResting(s))) ids.push(s);
  for (const s of ids) if (await getCreds(s)) setItem(s, { state: "waiting" }); // only connected sources count, so the total does not change while it runs
  for (const s of ids) out[s] = await syncInner(s, { origin });
  await fillJars().catch((e) => console.error("jars:", e.message));
  const open = (await q("SELECT count(*)::int AS n FROM balance_gaps WHERE status='open' AND created_at <= now() - make_interval(hours => $1)", [GAP_WAIT_HOURS])).rows[0].n;
  if (open) await notifyOnce(`gaps:${open}`, "Money · missing money", `${open} balance gap${open > 1 ? "s" : ""} to explain in Activity → Needs review`);
  await pushNewAlerts().catch((e) => console.error("alerts:", e.message)); // new urgent alerts from the fresh data reach the phone now
  return out;
}

// Month-end net worth snapshot, so history does not move with exchange rates.
export async function snapshotNetWorth() {
  const month = new Date().toISOString().slice(0, 7);
  const rates = Object.fromEntries((await q("SELECT DISTINCT ON (base) base,rate FROM exchange_rates WHERE quote='ILS' ORDER BY base,date DESC")).rows.map((r) => [r.base, r.rate]));
  rates.ILS = 1;
  const acc = (await q("SELECT currency,kind,balance,in_net_worth FROM accounts")).rows;
  const sum = (f) => acc.filter(f).reduce((s, a) => s + a.balance * (rates[a.currency] || 1), 0);
  await q(
    `INSERT INTO net_worth_snapshots (month,bank,wise,pension,other) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (month) DO UPDATE SET bank=$2,wise=$3,pension=$4,other=$5,taken_at=now()`,
    [month, sum((a) => a.kind === "bank"), sum((a) => a.kind === "wallet"), sum((a) => a.kind === "pension"), sum((a) => a.kind === "custom" && a.in_net_worth)]);
}

export function startScheduler() {
  // A tick every 5 minutes checks the schedule (times of day), so it can be changed in the app without a restart.
  cron.schedule("*/5 * * * *", async () => {
    try {
      const { hours, at, tz, lastAuto } = await getSyncSettings();
      if (!hours || activeJob()) return;
      const { prev } = slotsAround(at, hours, tz);
      if (lastAuto && new Date(lastAuto) >= prev) return;
      await putSet("sync_last_auto", new Date().toISOString());
      await syncAll("auto").then(snapshotNetWorth);
    } catch (e) { console.error("sync:", e.message); }
  });
  cron.schedule("30 3 * * *", () => refreshRates(7).catch((e) => console.error("rates:", e.message)));
  cron.schedule("10 */6 * * *", () => fillJars().catch((e) => console.error("jars:", e.message))); // retried through the day: a jar waiting for money takes it when it arrives
  fillJars().catch((e) => console.error("jars:", e.message));
  cron.schedule("0 9 * * *", () => remindOldGaps().catch((e) => console.error("remind:", e.message)));
  cron.schedule("20 * * * *", () => pushNewAlerts().catch((e) => console.error("alerts:", e.message))); // every hour: an alert that comes with the date (a bill is late, a limit is passed) reaches the phone with the app closed
  console.log("scheduler on");
}

// Newest first, for the Sync log in Settings.
export async function syncLog(limit = 200) {
  const r = await q("SELECT id,source,started_at,finished_at,ok,added,message,days,seen,oldest,origin FROM sync_runs ORDER BY id DESC LIMIT $1", [limit]);
  return r.rows.map((x) => ({ ...x, label: LABELS[baseOf(x.source)] || x.source, oldest: x.oldest ? new Date(x.oldest).toISOString().slice(0, 10) : null }));
}
