// Jars are informational (not linked to real accounts). Each month, in priority order, every jar takes what it is still
// entitled to from the money that is really available: cash (bank + Wise) minus what is already in jars, minus a buffer,
// minus what is still to be paid this month (unpaid bills, the unspent part of budgets and card purchases not paid yet).
//   fixed jar:  up to its monthly amount in total this month, never beyond its target (a jar with no target just keeps going)
//   bill jar:   topped up to its target
// How much the jars share follows the "Fill jars" setting (cfg.jarFill):
//   leftover (the usual): what was left free at the end of last month, shared on the first run of the month; money that
//                         comes in during the month waits for next month
//   asap:                 whatever is free now; a fill that could not happen yet (not enough money) is retried on the next
//                         run, so a jar that did not get its money this month takes it as soon as money is available
// Always in priority order. Every fill is recorded.
// "Fill jar" (one jar, asked for by the person) puts in exactly what was chosen: none of the rules above limit it.
import { tx, audit, bumpRev } from "./db.js";

export const thisMonth = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

// A jar with no target (0) has no goal: it simply puts its monthly amount aside. A jar with a deadline and "auto" on works out
// its own monthly amount: what is still missing (before this month's fill) spread over the months left, this one included.
const monthsLeft = (due, now = new Date()) => Math.max(1, Math.ceil((new Date(due) - now) / (864e5 * 30.44)));
export const capOf = (j, received = 0, now = new Date()) => {
  if (j.cap == null) return null;
  if (j.auto_cap && j.due && j.target > 0) return Math.max(0, Math.ceil((j.target - (j.balance - received)) / monthsLeft(j.due, now)));
  return j.cap;
};
export const wantOf = (j, received = 0, now = new Date()) => {
  const open = !(j.target > 0), cap = capOf(j, received, now);
  if (cap == null) return open ? 0 : Math.max(0, j.target - j.balance);
  return Math.max(0, Math.min(cap - received, open ? Infinity : Math.max(0, j.target - j.balance)));
};

// What "Fill jar" puts into one jar: "monthly" (its whole monthly amount, as often as asked, past the target too), "rest"
// (all it is missing to its target) or a typed amount.
export function askedOf(j, how, received = 0, now = new Date()) {
  const amount = how === "monthly" ? capOf(j, received, now) || 0 : how === "rest" ? (j.target > 0 ? j.target - j.balance : 0) : +how || 0;
  return Math.max(0, +amount.toFixed(2));
}

export function allocate(free, jars, received = {}) {
  let rem = Math.max(0, +free || 0);
  return [...jars].sort((a, b) => a.priority - b.priority).map((j) => {
    let give = Math.max(0, Math.min(rem, wantOf(j, received[j.id] || 0)));
    give = give < 0.01 ? 0 : +give.toFixed(2); // a fraction of an agora left over from adding up balances is not money: it must not count as a fill
    rem -= give;
    return { id: j.id, give, balance: j.target > 0 ? Math.min(j.target, j.balance + give) : j.balance + give };
  });
}

// cash in ILS: bank and Wise balances counted in net worth, at the latest exchange rate
export async function cashNow(c) {
  const rates = Object.fromEntries((await c.query("SELECT DISTINCT ON (base) base,rate FROM exchange_rates WHERE quote='ILS' ORDER BY base,date DESC")).rows.map((r) => [r.base, r.rate]));
  rates.ILS = 1;
  return (await c.query("SELECT currency,balance FROM accounts WHERE in_net_worth AND kind IN ('bank','wallet')")).rows.reduce((s, a) => s + a.balance * (rates[a.currency] ?? 1), 0);
}

// a jar's month in sums: s = money in (less money taken out by hand), p = paid out of it, r = taken out by "Reset jars"
const MONTH_SUMS = "GREATEST(COALESCE(sum(amount) FILTER (WHERE NOT paid AND NOT (reset AND amount < 0)),0),0)::float AS s, GREATEST(-COALESCE(sum(amount) FILTER (WHERE paid),0),0)::float AS p, GREATEST(-COALESCE(sum(amount) FILTER (WHERE reset AND amount < 0 AND NOT paid),0),0)::float AS r";

// What a fill may share now: the open jars, the free money, last month's leftover and the pool the jars take from.
// "leftover" (the usual): this month the jars only share what was left free at the end of last month, less what they
// already got this month, and never more than is free now. "asap": whatever is free now. Changes nothing.
export async function poolOf(c, month = thisMonth()) {
  const buffer = +((await c.query("SELECT value FROM settings WHERE key='jars_buffer'")).rows[0]?.value ?? 0);
  // what the app has set aside for bills still to pay, the unspent part of budgets and card purchases not paid yet
  // (worked out by the app, refreshed whenever it is open)
  const reserve = Math.max(0, +((await c.query("SELECT value FROM settings WHERE key='jars_reserve'")).rows[0]?.value ?? 0));
  const jars = (await c.query("SELECT id,priority,target,cap,balance,outside,due,auto_cap FROM jars WHERE done_at IS NULL")).rows;
  const cfg = (await c.query("SELECT value FROM settings WHERE key='cfg'")).rows[0]?.value || {};
  const free = (await cashNow(c)) - jars.reduce((t, j) => t + Math.max(0, j.balance - (j.outside || 0)), 0) - buffer - reserve; // only the part that sits in your accounts is set aside
  const left = await leftoverOf(c, month);
  const pool = Math.max(0, cfg.jarFill === "asap" ? free : Math.min(left.last - left.filled, free));
  return { jars, free, left, pool };
}

// what each jar received this month. It can never be more than what the jar holds now: money taken out again does not count
// as received. Payments out of a jar (paid) are spending, not money handed back: they never reopen the month's allowance;
// money taken out by "Reset jars" (reset) neither: a reset is the final result, the next fill does not top the jar up again
async function receivedOf(c, month, jars) {
  const held = Object.fromEntries(jars.map((j) => [j.id, j.balance]));
  return Object.fromEntries((await c.query(`SELECT jar_id, ${MONTH_SUMS} FROM jar_movements WHERE month=$1 GROUP BY jar_id`, [month])).rows.map((r) => [r.jar_id, Math.min(r.s, Math.max(0, held[r.jar_id] ?? 0) + r.p + r.r)]));
}
async function putIn(c, id, amount, balance, note, month) {
  await c.query("UPDATE jars SET balance=$2, last_filled=$3 WHERE id=$1", [id, balance, month]);
  await c.query("INSERT INTO jar_movements (jar_id,amount,note,month) VALUES ($1,$2,$3,$4)", [id, amount, note, month]);
}

export async function fillJarsTx(c, month = thisMonth()) {
  const { jars, free, left, pool } = await poolOf(c, month);
  if (!jars.length) { await saveLeftover(c, left, free); return { applied: 0, total: 0 }; }
  let applied = 0, total = 0;
  for (const p of allocate(pool, jars, await receivedOf(c, month, jars))) {
    if (p.give <= 0) continue;
    await putIn(c, p.id, p.give, p.balance, `Auto-fill ${month}`, month);
    applied++; total += p.give;
  }
  left.filled += total;
  await saveLeftover(c, left, free - total);
  return { applied, total };
}

// "Fill jar" ({ id, how: see askedOf }): puts exactly that into that jar, whatever money is free or left from last month.
// It counts as received this month, and against the leftover, so a later fill does not give the same money again. press:
// names one press of the button, so the same press arriving twice goes in once (the last 50 are remembered).
export async function fillOneTx(c, month, { id, how, press }) {
  const presses = (await c.query("SELECT value FROM settings WHERE key='jars_presses'")).rows[0]?.value || [];
  const seen = press && presses.find((x) => x[0] === press);
  if (seen) return { applied: 0, total: seen[1] };
  const { jars, free, left } = await poolOf(c, month);
  const j = jars.find((x) => x.id === id);
  if (!j) throw Object.assign(new Error("This jar is not there anymore."), { status: 404 });
  const total = askedOf(j, how, (await receivedOf(c, month, jars))[id] || 0);
  if (!total) return { applied: 0, total: 0 };
  await putIn(c, id, total, +(j.balance + total).toFixed(2), "Filled by hand", month);
  left.filled += total;
  await saveLeftover(c, left, free - total);
  if (press) await c.query("INSERT INTO settings (key,value) VALUES ('jars_presses',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [JSON.stringify([...presses, [press, total]].slice(-50))]);
  return { applied: 1, total };
}

// Last month's leftover: the free money after the last fill run of each month is kept (setting jars_leftover:
// { month, free, last, filled }). When a new month starts, the free money of the latest month recorded becomes "last",
// what this month's fills may share, and "filled" (what the jars got this month) starts again at 0. The first run ever
// (a new install, or the first run after this was added) has no leftover yet: this month counts as already filled.
async function leftoverOf(c, month) {
  const st = (await c.query("SELECT value FROM settings WHERE key='jars_leftover'")).rows[0]?.value;
  if (!st || !st.month) return { month, free: 0, last: 0, filled: 0 };
  if (st.month > month) return { month, free: 0, last: 0, filled: 0 }; // the clock went back: nothing to share
  if (st.month === month) return { month, free: +st.free || 0, last: +st.last || 0, filled: +st.filled || 0 };
  return { month, free: 0, last: Math.max(0, +st.free || 0), filled: 0 };
}
async function saveLeftover(c, left, free) {
  const v = { month: left.month, free: +(+free).toFixed(2), last: +left.last.toFixed(2), filled: +left.filled.toFixed(2) };
  await c.query("INSERT INTO settings (key,value) VALUES ('jars_leftover',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [JSON.stringify(v)]);
}

export async function fillJars(month = thisMonth(), one = null) {
  return tx(async (c) => {
    // one fill at a time, and never during a save (the same lock as putState): the free money is read after it, so two
    // fills cannot spend the same money, and one press cannot go in twice
    await c.query("INSERT INTO app_meta (key,value) VALUES ('rev','1') ON CONFLICT DO NOTHING"); // there is a row to lock
    await c.query("SELECT value FROM app_meta WHERE key='rev' FOR UPDATE");
    const r = one ? await fillOneTx(c, month, one) : await fillJarsTx(c, month);
    if (r.applied) { await audit(c, "Jars filled", `${r.applied} jar${r.applied > 1 ? "s" : ""} received ₪${Math.round(r.total)} for ${month}`); await bumpRev(c); }
    return r;
  });
}

// the jars as the UI shows them: with what each received this month and the last fills
export async function readJars(c) {
  const month = thisMonth();
  const jars = (await c.query("SELECT id,name,priority,target,cap,balance,outside,kind,due,bill_match,auto_cap,description,bill_months,done_at FROM jars ORDER BY priority,id")).rows;
  const mv = (await c.query("SELECT jar_id,amount,note,month,created_at FROM jar_movements ORDER BY id DESC LIMIT 600")).rows;
  const monthRows = (await c.query(`SELECT jar_id, ${MONTH_SUMS} FROM jar_movements WHERE month=$1 GROUP BY jar_id`, [month])).rows;
  const monthBy = Object.fromEntries(monthRows.map((r) => [r.jar_id, r]));
  const cats = {};
  (await c.query("SELECT category,jar_id,since FROM jar_categories ORDER BY category")).rows.forEach((r) => (cats[r.jar_id] ||= []).push({ c: r.category, since: String(r.since).slice(0, 10) }));
  const ledger = Object.fromEntries((await c.query("SELECT jar_id, sum(amount)::float AS s FROM jar_movements GROUP BY jar_id")).rows.map((r) => [r.jar_id, r.s]));
  return jars.map((j) => {
    const mine = mv.filter((m) => m.jar_id === j.id);
    return {
      id: j.id, n: j.name, p: j.priority, need: j.target, cap: j.cap, bal: j.balance, out: j.outside || 0, kind: j.kind || "", due: j.due || "", bill: j.bill_match || "", auto: !!j.auto_cap, desc: j.description || "", months: j.bill_months || 0, done: j.done_at ? String(j.done_at).slice(0, 10) : "",
      got: Math.min(Math.max(0, j.balance) + (monthBy[j.id]?.p || 0) + (monthBy[j.id]?.r || 0), Math.max(0, +(monthBy[j.id]?.s || 0).toFixed(2))), paid: +(monthBy[j.id]?.p || 0).toFixed(2), cats: cats[j.id] || [],
      ledger: +(ledger[j.id] || 0).toFixed(2), moves: mine.slice(0, 40).map((m) => ({ amt: m.amount, note: m.note, at: m.created_at.toISOString() })),
    };
  });
}
