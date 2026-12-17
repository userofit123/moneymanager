import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, pool, q, jarsAsap } from "./helpers.js";
import { pairTransfers, computeGap, recordSnapshot, suggestConversion, healGaps, healCardPayments, settleGaps } from "../src/engine.js";
import { ingest } from "../src/sources/ingest.js";
import { parseWiseCsv } from "../src/sources/csv.js";
import { getState, putState, StaleError, cleanPoints } from "../src/state.js";
import { tx } from "../src/db.js";

before(async () => { await reset(); await jarsAsap(); });
after(() => pool.end());

const OWN = ["Bank Hapoalim", "Wise"];
const T = (id, date, from_name, to_name, amount) => ({ id, date, from_name, to_name, amount });

test("transfers: 1,500 out and $480 in pair; salary and rent on the same day do not", () => {
  const txs = [T(1, "2026-10-06", "Bank Hapoalim", "Wise Europe SA", -1500), T(2, "2026-10-06", "Bank Transfer", "Wise", 480 * 3.055),
    T(3, "2026-10-03", "Employer", "Bank Hapoalim", 15000), T(4, "2026-10-03", "Bank Hapoalim", "Landlord", -5500)];
  const p = pairTransfers(txs, OWN);
  assert.deepEqual(p, [{ out_id: 1, in_id: 2 }]);
});

test("transfer cost is what left minus what arrived", () => {
  assert.equal(Math.round(1500 - 480 * 3.055), 34);
});

test("gap maths: drop, rise, none", () => {
  assert.equal(computeGap(318.47, 268.47, 0), -50);
  assert.equal(computeGap(318.47, 350, 0), 31.53);
  assert.equal(computeGap(100, 150, 50), 0);
});

// Dates are counted back from today: payments older than a month before the starting point (OLD_DAYS) are ignored by design, so fixed dates would age out.
const daysAgo = (n) => new Date(Date.now() - n * 864e5);
const dayStr = (n) => daysAgo(n).toISOString().slice(0, 10);
// Day numbers counted from today: day 10 is 20 days ago (day 21 is 9 days ago); ref(12) is day 12 as "YYYY-MM-DD", at(12, "08:00") that day at 08:00 UTC.
const REF_DAY10 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - 20 * 864e5;
const ref = (d) => new Date(REF_DAY10 + (d - 10) * 864e5).toISOString().slice(0, 10);
const at = (d, hm) => new Date(`${ref(d)}T${hm}:00Z`);

test("balance drop with no transaction creates a money-out gap in the right currency; a matching transaction clears it", async () => {
  const wise = (await q("SELECT * FROM accounts WHERE name='Wise'")).rows[0];
  await tx((c) => recordSnapshot(c, wise, 318.47, daysAgo(4)));
  await tx((c) => recordSnapshot(c, wise, 268.47, daysAgo(2)));
  const g = (await q("SELECT * FROM balance_gaps WHERE status='open'")).rows;
  assert.equal(g.length, 1);
  assert.equal(g[0].amount, -50);
  // add the Figma subscription by hand ($50)
  const r = await ingest({ name: "Wise", currency: "USD", source: "manual" }, [{ date: dayStr(3), description: "Figma", amount: -50, currency: "USD", externalId: "hand-1" }]);
  assert.equal(r.added, 1);
  const after_ = (await q("SELECT * FROM balance_gaps")).rows[0];
  assert.equal(after_.status, "cleared");
  assert.equal(after_.remaining, 0);
});

test("a smaller transaction leaves the remainder; a balance rise is a money-in gap", async () => {
  const wise = (await q("SELECT * FROM accounts WHERE name='Wise'")).rows[0];
  await tx((c) => recordSnapshot(c, wise, 203.47, daysAgo(1))); // another -65
  let g = (await q("SELECT * FROM balance_gaps WHERE status='open'")).rows;
  assert.equal(g[0].amount, -65);
  await ingest({ name: "Wise", currency: "USD", source: "manual" }, [{ date: dayStr(1), description: "Part", amount: -20, currency: "USD", externalId: "hand-2" }]);
  g = (await q("SELECT * FROM balance_gaps WHERE status='open'")).rows;
  assert.equal(g[0].remaining, -45);
  await tx((c) => recordSnapshot(c, wise, 400, daysAgo(0)));
  g = (await q("SELECT * FROM balance_gaps WHERE status='open' AND amount>0")).rows;
  assert.equal(g.length, 1);
  assert.ok(g[0].amount > 0);
});

test("a USD drop with an ILS rise in the same window is suggested as a conversion", () => {
  const w = { window_from: "2026-10-01", window_to: "2026-10-03" };
  const s = suggestConversion([{ account: "Wise", currency: "USD", amount: -100, ...w }, { account: "Wise", currency: "ILS", amount: 300, ...w }]);
  assert.equal(s.length, 1);
});

test("import never duplicates a transaction", async () => {
  const rows = [{ date: "2026-10-02", description: "Shufersal", amount: -100, externalId: "X1" }];
  const acc = { name: "Max", currency: "ILS", source: "max" };
  assert.equal((await ingest(acc, rows)).added, 1);
  assert.equal((await ingest(acc, rows)).added, 0);
});

test("two identical same-day purchases without ids both stay, and re-import adds nothing", async () => {
  const acc = { name: "Max", currency: "ILS", source: "max" };
  const rows = [{ date: "2026-10-05", description: "Wolt", amount: -87 }, { date: "2026-10-05", description: "Wolt", amount: -87 }];
  assert.equal((await ingest(acc, rows)).added, 2);
  assert.equal((await ingest(acc, rows)).added, 0);
});

test("CSV row merges into a hand-entered transaction and keeps category, note and tags", async () => {
  await q("INSERT INTO categories (name,color) VALUES ('Subscriptions',3),('Groceries',0),('Eating out',2) ON CONFLICT DO NOTHING"); // the person's own
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,orig_currency,orig_amount,category,note,source) VALUES ('2026-10-04','Figma sub','Wise','Figma',-152.75,'USD',-50,'Subscriptions','my note','manual')");
  const hand = (await q("SELECT id FROM transactions WHERE description='Figma sub'")).rows[0].id;
  await q("INSERT INTO tags (name) VALUES ('work') ON CONFLICT DO NOTHING");
  await q("INSERT INTO transaction_tags (transaction_id,tag) VALUES ($1,'work')", [hand]);
  const csv = 'TransferWise ID,Date,Amount,Currency,Description,Payment Reference,Merchant\nCARD-1,05-10-2026,-50.00,USD,Figma Inc,,Figma\n';
  const rows = parseWiseCsv(csv);
  assert.equal(rows[0].date, "2026-10-05");
  const r = await ingest({ name: "Wise", currency: "USD", source: "wise" }, rows, { mergeManual: true });
  assert.equal(r.merged, 1);
  assert.equal(r.added, 0);
  const t = (await q("SELECT * FROM transactions WHERE id=$1", [hand])).rows[0];
  assert.equal(t.description, "Figma Inc");
  assert.equal(String(t.date), "2026-10-05");
  assert.equal(t.category, "Subscriptions");
  assert.equal(t.note, "my note");
  assert.equal((await q("SELECT count(*)::int n FROM transaction_tags WHERE transaction_id=$1", [hand])).rows[0].n, 1);
  assert.equal((await q("SELECT count(*)::int n FROM transactions WHERE description IN ('Figma Inc','Figma sub')")).rows[0].n, 1);
});

test("rules categorise on import and never overwrite a manual category", async () => {
  await q("INSERT INTO rules (keyword,category,tag) VALUES ('wolt','Eating out','')");
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,category,source) VALUES ('2026-10-06','Wolt manual','Max','Wolt',-50,'Groceries','manual')");
  await ingest({ name: "Max", currency: "ILS", source: "max" }, [{ date: "2026-10-07", description: "Wolt Tel Aviv", amount: -60, externalId: "W9" }]);
  const a = (await q("SELECT category FROM transactions WHERE description='Wolt Tel Aviv'")).rows[0];
  const b = (await q("SELECT category FROM transactions WHERE description='Wolt manual'")).rows[0];
  assert.equal(a.category, "Eating out");
  assert.equal(b.category, "Groceries");
});

test("state round trip: edits are saved, stale writes are refused", async () => {
  const S = await getState();
  S.tx[0].note = "edited";
  S.tx[0].tags = ["a", "b"];
  S.budgets["Groceries"] = 1800;
  S.audit.unshift({ t: new Date().toISOString(), who: "You", action: "Edited note", detail: "x", undo: { type: "tx", id: S.tx[0].id, f: "note", old: "" } });
  const r = await putState(S);
  assert.equal(r.auditIds.length, 1);
  const S2 = await getState();
  assert.equal(S2.tx.find((t) => t.id === S.tx[0].id).note, "edited");
  assert.deepEqual(S2.tx.find((t) => t.id === S.tx[0].id).tags, ["a", "b"]);
  assert.equal(S2.budgets.Groceries, 1800);
  assert.equal(S2.audit[0].action, "Edited note");
  await assert.rejects(putState(S), StaleError); // S still carries the old rev
});

test("a new hand-entered transaction from the UI explains an open gap", async () => {
  const wise = (await q("SELECT * FROM accounts WHERE name='Wise'")).rows[0];
  await tx((c) => recordSnapshot(c, wise, 100, daysAgo(0)));
  const before_ = (await q("SELECT sum(remaining)::float s FROM balance_gaps WHERE status='open' AND amount<0")).rows[0].s;
  const S = await getState();
  const id = Math.max(...S.tx.map((t) => t.id)) + 1;
  S.tx.unshift({ id, d: dayStr(0), desc: "Hand", from: "Wise", to: "Shop", a: -61.1, orig: { cur: "USD", amt: 20 }, c: "", tags: [], docs: [], note: "" });
  await putState(S);
  const after_ = (await q("SELECT sum(remaining)::float s FROM balance_gaps WHERE status='open' AND amount<0")).rows[0].s;
  assert.equal(+(after_ - before_).toFixed(2), 20);
});

test("recurring items that share a bank reference number are all imported (same amount, same place, a month apart)", async () => {
  const acc = { name: "Bank Hapoalim", currency: "ILS", source: "hapoalim" };
  const row = (date) => ({ date, description: "Salary Acme", amount: 15000, externalId: `123:0000777:${date}:15000`, legacyId: "123:0000777" });
  const r = await ingest(acc, [row("2026-08-03"), row("2026-09-03"), row("2026-10-03")]);
  assert.equal(r.added, 3);
  assert.equal((await ingest(acc, [row("2026-08-03"), row("2026-09-03"), row("2026-10-03")])).added, 0); // still never twice
});

test("rows imported by the older version under the bare bank id are recognised and upgraded, not duplicated", async () => {
  const acc = { name: "Max", currency: "ILS", source: "max" };
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id) VALUES ('2026-07-05','Gym','Max','Gym',-250,'max','999:AB12')");
  const rows = [
    { date: "2026-07-05", description: "Gym", amount: -250, externalId: "999:AB12:2026-07-05:-250", legacyId: "999:AB12" },
    { date: "2026-08-05", description: "Gym", amount: -250, externalId: "999:AB12:2026-08-05:-250", legacyId: "999:AB12" }, // same reference, a month later: new
  ];
  const r = await ingest(acc, rows);
  assert.deepEqual([r.added, r.migrated], [1, 1]);
  assert.equal((await q("SELECT count(*)::int n FROM transactions WHERE description='Gym'")).rows[0].n, 2);
  assert.equal((await q("SELECT external_id FROM transactions WHERE date='2026-07-05' AND description='Gym'")).rows[0].external_id, "999:AB12:2026-07-05:-250");
});

test("a fresh install has only the few categories the app relies on, and adding them again changes nothing", async () => {
  const { addCore, CORE_CATEGORIES } = await import("../src/categories.js");
  await q("DELETE FROM categories"); await q("INSERT INTO categories (name,color) VALUES ('Uncategorized',3)"); // already there, with its own colour
  assert.equal(await addCore(), CORE_CATEGORIES.length - 1);
  assert.equal((await q("SELECT color FROM categories WHERE name='Uncategorized'")).rows[0].color, 3); // not overwritten
  assert.equal(await addCore(), 0);
});

test("currencies: chosen ones plus any in use are refreshed; ILS is never needed", async () => {
  const { activeCurrencies, configuredCurrencies } = await import("../src/fx.js");
  assert.deepEqual(await configuredCurrencies(), ["ILS", "USD"]);
  await q("INSERT INTO settings (key,value) VALUES ('currencies','[\"EUR\"]') ON CONFLICT (key) DO UPDATE SET value='[\"EUR\"]'");
  const act = await activeCurrencies();
  assert.ok(act.includes("EUR") && act.includes("USD") && !act.includes("ILS")); // USD stays: the Wise account holds it
  await q("DELETE FROM settings WHERE key='currencies'");
});

test("jars: waterfall in priority order, each only up to what it is still entitled to this month", async () => {
  const { allocate, wantOf } = await import("../src/jars.js");
  const jars = [
    { id: 1, priority: 1, target: 5000, cap: null, balance: 4000 }, // bill jar: topped up to target
    { id: 2, priority: 2, target: 20000, cap: 500, balance: 3500 },
    { id: 3, priority: 3, target: 8000, cap: 1000, balance: 2000 },
  ];
  assert.deepEqual(allocate(10000, jars).map((x) => x.give), [1000, 500, 1000]);
  assert.deepEqual(allocate(1200, jars).map((x) => x.give), [1000, 200, 0]); // not enough: higher priority first
  assert.deepEqual(allocate(0, jars).map((x) => x.give), [0, 0, 0]);
  assert.deepEqual(allocate(-50, jars).map((x) => x.give), [0, 0, 0]);
  assert.deepEqual(allocate(0.0000001, jars).map((x) => x.give), [0, 0, 0]); // a rounding leftover is not money to give
  assert.deepEqual(allocate(0.004, jars).map((x) => x.give), [0, 0, 0]);
  assert.equal(wantOf({ target: 1000, cap: 800, balance: 700 }, 0), 300); // only what it still needs
  assert.equal(wantOf({ target: 9000, cap: 500, balance: 0 }, 200), 300); // 200 already received this month: 300 left of its 500
  assert.equal(wantOf({ target: 9000, cap: 500, balance: 0 }, 500), 0);  // got its month already
});

test("jars: a new jar gets its money this month, once, with a record; a jar waiting for money takes it when it arrives", async () => {
  const { fillJars } = await import("../src/jars.js");
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("UPDATE accounts SET balance=1000 WHERE name='Bank Hapoalim'");
  await q("UPDATE accounts SET balance=0 WHERE kind='wallet'");
  await q("INSERT INTO jars (name,priority,target,cap,balance) VALUES ('Bills',1,800,NULL,0),('Trip',2,5000,500,0)");
  const bal = async (n) => (await q("SELECT balance FROM jars WHERE name=$1", [n])).rows[0].balance;
  assert.equal((await fillJars("2026-10")).applied, 2);
  assert.equal(await bal("Bills"), 800);          // the bill jar first, in full
  assert.equal(await bal("Trip"), 200);           // only 200 was left of the 1000
  assert.equal((await fillJars("2026-10")).applied, 0); // nothing more is available: no change, no duplicate
  await q("UPDATE accounts SET balance=3000 WHERE name='Bank Hapoalim'"); // money arrives
  assert.equal((await fillJars("2026-10")).applied, 1);
  assert.equal(await bal("Trip"), 500);           // topped up to this month's 500, not beyond
  assert.equal((await fillJars("2026-10")).applied, 0); // got its month: never twice
  const rows = (await q("SELECT jar_id,amount,month FROM jar_movements ORDER BY id")).rows;
  assert.deepEqual(rows.map((r) => [r.jar_id, r.amount, r.month]), [[1, 800, "2026-10"], [2, 200, "2026-10"], [2, 300, "2026-10"]]);
  assert.equal((await fillJars("2026-11")).applied, 1); // next month: Trip takes its 500 again, the full bill jar needs nothing
  assert.equal(await bal("Trip"), 1000);
});

test("jars never take more than the free balance (balance minus what is in jars minus the buffer)", async () => {
  const { fillJars } = await import("../src/jars.js");
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("UPDATE accounts SET balance=2000 WHERE name='Bank Hapoalim'");
  await q("INSERT INTO settings (key,value) VALUES ('jars_buffer','100') ON CONFLICT (key) DO UPDATE SET value='100'");
  await q("INSERT INTO jars (name,priority,target,cap,balance) VALUES ('Trip',1,5000,500,1000),('Laptop',2,5000,500,700)");
  await fillJars("2026-10");
  // free = 2000 - 1700 - 100 buffer = 200: the first jar takes it all, the second gets nothing
  assert.equal((await q("SELECT balance FROM jars WHERE name='Trip'")).rows[0].balance, 1200);
  assert.equal((await q("SELECT balance FROM jars WHERE name='Laptop'")).rows[0].balance, 700);
  await q("DELETE FROM settings WHERE key='jars_buffer'");
});

test("saving the app state fills waiting jars and returns them; a user-edited balance is respected, an untouched one is not overwritten", async () => {
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("UPDATE accounts SET balance=5000 WHERE name='Bank Hapoalim'");
  await q("INSERT INTO jars (name,priority,target,cap,balance) VALUES ('Trip',1,5000,500,0)");
  let S = await getState();
  assert.equal(S.jars[0].got, 0);
  S.tx[0].note = "touch"; // any save
  let r = await putState(S);
  assert.equal(r.filled, 1);
  assert.equal(r.jars[0].bal, 500);
  assert.equal(r.jars[0].got, 500);
  // the client still holds the old balance (0) but did not edit it: the server's 500 must survive
  S = await getState(); S.jars[0].bal = 0; // stale value, no balEdit
  S.tx[0].note = "touch2";
  await putState(S);
  assert.equal((await q("SELECT balance FROM jars")).rows[0].balance, 500);
  // an edit of the balance by the user is respected
  S = await getState(); S.jars[0].bal = 1200; S.jars[0].balEdit = true;
  await putState(S);
  assert.equal((await q("SELECT balance FROM jars")).rows[0].balance, 1200);
});

test("a Wise CSV row replaces the same payment that came from the activity list (no double counting)", async () => {
  await q("DELETE FROM transactions WHERE description IN ('Dropbox','Dropbox Inc')");
  const acc = { name: "Wise", currency: "USD", source: "wise" };
  await ingest(acc, [{ date: "2026-10-04", description: "Dropbox", amount: -12, currency: "USD", externalId: "act:ZZ1", pending: false }], { mergeManual: true });
  const csv = [{ date: "2026-10-04", description: "Dropbox Inc", amount: -12, currency: "USD", externalId: "CARD-77" }];
  const r = await ingest(acc, csv, { mergeManual: true });
  assert.deepEqual([r.added, r.merged], [0, 1]);
  assert.equal((await q("SELECT count(*)::int n FROM transactions WHERE description LIKE 'Dropbox%'")).rows[0].n, 1);
  assert.equal((await q("SELECT external_id FROM transactions WHERE description='Dropbox Inc'")).rows[0].external_id, "CARD-77");
});

test("a Wise conversion has one line in each currency under the same reference: both are kept, a re-import adds nothing", async () => {
  await q("DELETE FROM transactions WHERE external_id='CONVERSION-9'");
  const usd = [{ date: "2026-10-05", description: "Converted USD to ILS", amount: -100, currency: "USD", externalId: "CONVERSION-9" }];
  const ils = [{ date: "2026-10-05", description: "Converted USD to ILS", amount: 305, currency: "ILS", externalId: "CONVERSION-9" }];
  const a = await ingest({ name: "Wise", currency: "USD", source: "wise" }, usd);
  const b = await ingest({ name: "Wise", currency: "ILS", source: "wise" }, ils);
  assert.deepEqual([a.added, b.added], [1, 1]);
  assert.equal((await q("SELECT count(*)::int n FROM transactions WHERE external_id='CONVERSION-9'")).rows[0].n, 2);
  const again = [await ingest({ name: "Wise", currency: "USD", source: "wise" }, usd), await ingest({ name: "Wise", currency: "ILS", source: "wise" }, ils)];
  assert.deepEqual(again.map((r) => r.added), [0, 0]);
  assert.equal((await q("SELECT count(*)::int n FROM transactions WHERE external_id='CONVERSION-9'")).rows[0].n, 2);
});

test("saving a new jar together with a transaction attached to it keeps the attachment", async () => {
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("UPDATE accounts SET balance=0 WHERE kind IN ('bank','wallet')");
  let S = await getState();
  const id = S.tx[0].id;
  S.jars.push({ id: 77, n: "Fresh", p: 1, need: 100, cap: 0, bal: 0, due: "", bill: "", auto: false, desc: "", months: 0, done: "" });
  S.tx.find((t) => t.id === id).jar = { id: 77, amt: 10 };
  await putState(S);
  assert.equal((await q("SELECT jar_id FROM transactions WHERE id=$1", [id])).rows[0].jar_id, 77);
});

test("a jar can pay for categories: saved, one jar per category, unknown categories dropped, automatic payments kept", async () => {
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("UPDATE accounts SET balance=0 WHERE kind IN ('bank','wallet')");
  let S = await getState();
  const cat = Object.keys(S.cats).find((c) => c !== "Income" && c !== "Uncategorized");
  const jar = (id, n, cats) => ({ id, n, p: id, need: 0, cap: 500, bal: 300, due: "", bill: "", auto: false, desc: "", months: 0, done: "", cats });
  S.jars = [jar(1, "Small spending", [{ c: cat, since: "2026-10-01" }, { c: "No such category", since: "2026-10-01" }]), jar(2, "Other", [{ c: cat, since: "2026-10-01" }])];
  const t = S.tx.find((x) => x.a < 0);
  t.jar = { id: 1, amt: 40, auto: true }; t.jarNo = undefined;
  await putState(S);
  S = await getState();
  assert.deepEqual(S.jars.find((j) => j.id === 1).cats, [{ c: cat, since: "2026-10-01" }]);
  assert.deepEqual(S.jars.find((j) => j.id === 2).cats, []); // the category belongs to the first jar only
  const back = S.tx.find((x) => x.id === t.id);
  assert.deepEqual([back.jar.id, back.jar.amt, back.jar.auto], [1, 40, true]);
  // detached by hand: remembered for that category
  back.jar = undefined; back.jarNo = cat;
  await putState(S);
  S = await getState();
  const again = S.tx.find((x) => x.id === t.id);
  assert.equal(again.jar, undefined);
  assert.equal(again.jarNo, cat);
  // deleting the jar frees its categories
  S.jars = [];
  await putState(S);
  assert.equal((await q("SELECT count(*)::int n FROM jar_categories")).rows[0].n, 0);
});

test("paying from a jar is spending: it does not reopen the month's allowance, while money taken out by hand does", async () => {
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars"); await q("ALTER SEQUENCE jars_id_seq RESTART");
  await q("DELETE FROM settings WHERE key IN ('jars_buffer','jars_reserve')");
  await q("UPDATE accounts SET balance=50000 WHERE name='Bank Hapoalim'");
  await q("INSERT INTO jars (name,priority,target,cap,balance) VALUES ('Spending',1,0,500,0)");
  let S = await getState();
  S.tx[0].note = "touch";
  let r = await putState(S);
  assert.equal(r.jars[0].bal, 500); // this month's allowance
  S = await getState();
  const j = S.jars[0];
  j.bal = 380; j.balEdit = true; j.balNote = "Paid: lamp"; j.balPaid = true; // a ₪120 payment out of the jar
  S.tx[0].note = "touch2";
  await putState(S);
  assert.equal((await q("SELECT balance FROM jars")).rows[0].balance, 380); // nothing refilled it
  S = await getState();
  assert.equal(S.jars[0].got, 500); // still counts as received this month
  // money handed back by hand (not a payment) does reopen it
  S.jars[0].bal = 300; S.jars[0].balEdit = true; S.jars[0].balNote = "Released back to free money";
  S.tx[0].note = "touch3";
  const r2 = await putState(S);
  assert.equal(r2.jars[0].bal, 380); // topped up by the 80 that was handed back (380 to 300), not by the 120 payment
});

test("a bank that reports the shekel as a symbol is stored as ILS and needs no exchange rate", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  const r = await ingest(acc, [{ date: "2026-10-12", description: "Shufersal", amount: -120, currency: "₪", externalId: "sym1" }]);
  assert.equal(r.added, 1);
  const t = (await q("SELECT amount,orig_currency FROM transactions WHERE description='Shufersal'")).rows[0];
  assert.equal(t.amount, -120);
  assert.equal(t.orig_currency, null);
});

test("a charge first listed with 0 is updated, not duplicated, when the bank reports the real amount", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  const row = (amt) => ({ date: "2026-10-12", description: "Wolt", amount: amt, currency: "ILS", externalId: `1234:ref9:2026-10-12:${amt}`, stableKey: "1234:ref9:2026-10-12" });
  await ingest(acc, [row(0)]);
  const r = await ingest(acc, [row(-85)]);
  assert.equal(r.updated, 1);
  const rows = (await q("SELECT amount FROM transactions WHERE description='Wolt'")).rows;
  assert.deepEqual(rows.map((x) => x.amount), [-85]);
  assert.equal((await ingest(acc, [row(-85)])).added, 0);
});

test("a balance gap closes by itself when a charge first listed at 0 gets its real amount", async () => {
  await reset();
  const acc = { name: "Bank Hapoalim", currency: "ILS", source: "hapoalim" };
  const a = (await q("SELECT * FROM accounts WHERE name='Bank Hapoalim'")).rows[0];
  const row = (amt) => ({ date: ref(12), description: "Wolt", amount: amt, currency: "ILS", externalId: `9:ref1:${ref(12)}:${amt}`, stableKey: `9:ref1:${ref(12)}` });
  await ingest(acc, [row(0)]);
  await tx((c) => recordSnapshot(c, a, 1000, at(11, "10:00")));
  await tx((c) => recordSnapshot(c, a, 588, at(13, "10:00")));
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
  await ingest(acc, [row(-412)]);
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
  // and an already-updated charge closes the gap on the next sync
  await tx((c) => recordSnapshot(c, a, 422, at(14, "10:00")));
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
  await q(`INSERT INTO transactions (date,description,from_name,to_name,amount,source) VALUES ('${ref(13)}','Late fill','Bank Hapoalim','Shop',-166,'manual')`);
  await ingest(acc, []);
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
});

test("a bank payment equal to what the card charged that day is marked as a card payment; no money in is given the Salary category, whatever it says; dates are read in Israel time", async () => {
  await reset();
  const { ilDate } = await import("../src/autodetect.js");
  assert.equal(ilDate("2025-10-09T21:00:00.000Z"), "2025-10-10");
  assert.equal(ilDate("2025-09-25T10:37:45.000Z"), "2025-09-25");
  const card = { name: "Visa Cal", currency: "ILS", source: "visaCal" };
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Visa Cal','ILS','card','visaCal','x',60) ON CONFLICT DO NOTHING");
  const pd = "2026-10-09T21:00:00.000Z";
  await tx((c) => c.query("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id,details) VALUES ('2026-09-25','A','Visa Cal','Shop',-300,'visaCal','x1',$1),('2026-09-27','B','Visa Cal','Shop2',-212.5,'visaCal','x2',$1)", [JSON.stringify({ processedDate: pd })]));
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id) VALUES ('2026-10-10','כרטיסי אשראי','Bank Hapoalim','Cal',-512.5,'hapoalim','b1'),('2026-10-10','Rent','Bank Hapoalim','Landlord',-5600,'hapoalim','b2')");
  for (const m of ["2026-07", "2026-08", "2026-09"]) await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id) VALUES ($1,'העברה','Acme Ltd','Bank Hapoalim',9000,'hapoalim',$2)", [m + "-10", "s" + m]);
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id,category) VALUES ('2026-10-01','משכורת','Beta Ltd','Bank Hapoalim',7000,'hapoalim','w1',NULL),('2026-10-02','Salary Gamma','Gamma','Bank Hapoalim',4000,'hapoalim','w2','Other income'),('2026-10-03','Payroll Delta','Delta','Bank Hapoalim',3000,'hapoalim','w3','Uncategorized')");
  await ingest({ name: "Bank Hapoalim", currency: "ILS", source: "hapoalim" }, []);
  const ov = (await q("SELECT value FROM settings WHERE key='cc_override'")).rows[0].value;
  const b1 = (await q("SELECT id FROM transactions WHERE external_id='b1'")).rows[0].id, b2 = (await q("SELECT id FROM transactions WHERE external_id='b2'")).rows[0].id;
  assert.equal(ov[b1], 2);
  assert.equal(ov[b2], undefined);
  const sal = (await q("SELECT external_id FROM transactions WHERE category='Salary' ORDER BY external_id")).rows.map((r) => r.external_id);
  assert.deepEqual(sal, []); // salary is not a category: the app reads your rules and choices instead
  assert.equal((await q("SELECT count(*)::int AS n FROM audit_log WHERE action='Salary found'")).rows[0].n, 0);
});

test("a refund on the card lowers the card bill it is matched against", async () => {
  await reset();
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Visa Cal','ILS','card','visaCal','x',60) ON CONFLICT DO NOTHING");
  const pd = JSON.stringify({ processedDate: "2026-10-09T21:00:00.000Z" });
  // money in is stored with the card in to_name and the shop in from_name
  await tx((c) => c.query("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id,details) VALUES ('2026-09-25','A','Visa Cal','Shop',-300,'visaCal','x1',$1),('2026-09-28','Refund','Shop','Visa Cal',100,'visaCal','x2',$1)", [pd]));
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id) VALUES ('2026-10-10','כרטיסי אשראי','Bank Hapoalim','Cal',-200,'hapoalim','b1')");
  await ingest({ name: "Bank Hapoalim", currency: "ILS", source: "hapoalim" }, []);
  const ov = (await q("SELECT value FROM settings WHERE key='cc_override'")).rows[0]?.value || {};
  const b1 = (await q("SELECT id FROM transactions WHERE external_id='b1'")).rows[0].id;
  assert.equal(ov[b1], 2);
});

test("a charge the bank still lists as pending explains the balance gap it caused", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Max','ILS','card','max','',60) ON CONFLICT DO NOTHING");
  const a = (await q("SELECT * FROM accounts WHERE name='Max'")).rows[0];
  await tx((c) => recordSnapshot(c, a, 0, at(12, "08:00")));
  await tx((c) => recordSnapshot(c, a, -412, at(13, "08:00")));
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
  await ingest(acc, [{ date: ref(12), description: "Home store", amount: -412, currency: "ILS", pending: true, externalId: `9001:p1:${ref(12)}:0` }]);
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
});

test("a charge listed as pending and later as settled under another id comes back as one settled transaction and does not open a balance gap", async () => {
  const card = (await q("SELECT * FROM accounts WHERE kind='card' ORDER BY id LIMIT 1")).rows[0];
  const acc = { name: card.name, currency: "ILS", source: "max" };
  await tx((c) => recordSnapshot(c, card, 0, new Date("2026-10-12T08:00:00Z")));
  await ingest(acc, [{ date: "2026-10-12", description: "Fuel station", amount: -412, currency: "ILS", externalId: "c:77:2026-10-12:-412", pending: true }]);
  await q("UPDATE transactions SET created_at='2026-10-12T08:30:00Z' WHERE from_name=$1", [card.name]); // imported between the two balance readings
  const before = (await q("SELECT count(*)::int AS n FROM transactions WHERE from_name=$1", [card.name])).rows[0].n;
  await tx((c) => recordSnapshot(c, card, -412, new Date("2026-10-12T09:00:00Z"))); // the card balance already includes the pending charge
  await tx((c) => healGaps(c, card.name, "ILS"));
  // later the same charge arrives as settled, with another id and date
  const r = await ingest(acc, [{ date: "2026-10-13", description: "Fuel station", amount: -412, currency: "ILS", externalId: "c:78:2026-10-13:-412" }]);
  assert.equal(r.added, 1);
  const rows = (await q("SELECT pending FROM transactions WHERE from_name=$1", [card.name])).rows;
  assert.equal(rows.length, before);
  assert.equal(rows.filter((x) => x.pending).length, 0);
  await q("UPDATE transactions SET created_at='2026-10-13T08:30:00Z' WHERE from_name=$1 AND NOT pending", [card.name]);
  const gap = await tx((c) => recordSnapshot(c, card, -412, new Date("2026-10-13T09:00:00Z")));
  assert.equal(gap, null);
});

test("two charges the bank still lists as pending together explain the balance gap they caused", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Max','ILS','card','max','',60) ON CONFLICT DO NOTHING");
  const a = (await q("SELECT * FROM accounts WHERE name='Max'")).rows[0];
  await tx((c) => recordSnapshot(c, a, 0, at(15, "08:00")));
  await tx((c) => recordSnapshot(c, a, -236, at(16, "08:00"))); // the card balance already includes both purchases
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
  await ingest(acc, [
    { date: ref(15), description: "Shop A", amount: -100, currency: "ILS", pending: true, externalId: `9001:pa:${ref(15)}:0` },
    { date: ref(15), description: "Shop B", amount: -136, currency: "ILS", pending: true, externalId: `9001:pb:${ref(15)}:0` },
  ]);
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
  // charges that do not add up to the gap leave it open
  await tx((c) => recordSnapshot(c, a, -500, at(17, "08:00")));
  await ingest(acc, [{ date: ref(16), description: "Shop C", amount: -30, currency: "ILS", pending: true, externalId: `9001:pc:${ref(16)}:0` }]);
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
});

test("a balance gap made of many pending charges (more than five) closes by itself", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Max','ILS','card','max','',60) ON CONFLICT DO NOTHING");
  const a = (await q("SELECT * FROM accounts WHERE name='Max'")).rows[0];
  await tx((c) => recordSnapshot(c, a, 0, at(15, "08:00")));
  const amts = [-12.5, -48, -7, -230.9, -15, -64.3, -9.9, -120, -33.3]; // nine purchases in a day
  await tx((c) => recordSnapshot(c, a, +amts.reduce((x, y) => x + y, 0).toFixed(2), at(16, "08:00")));
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 1);
  await ingest(acc, amts.map((m, i) => ({ date: ref(15), description: "Shop " + i, amount: m, currency: "ILS", pending: true, externalId: `9001:p${i}:${ref(15)}:0` })));
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
});

test("pending charges that were imported before the balance reading explain the gap at once, without waiting for another sync", async () => {
  await reset();
  const acc = { name: "Max", currency: "ILS", source: "max" };
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Max','ILS','card','max','',60) ON CONFLICT DO NOTHING");
  const a = (await q("SELECT * FROM accounts WHERE name='Max'")).rows[0];
  await tx((c) => recordSnapshot(c, a, 0, at(15, "08:00")));
  await ingest(acc, [
    { date: ref(15), description: "Shop A", amount: -100, currency: "ILS", pending: true, externalId: `9001:qa:${ref(15)}:0` },
    { date: ref(15), description: "Shop B", amount: -136, currency: "ILS", pending: true, externalId: `9001:qb:${ref(15)}:0` },
  ]);
  await tx((c) => recordSnapshot(c, a, -236, at(16, "08:00"))); // the balance is read after the transactions
  assert.equal((await q("SELECT * FROM balance_gaps WHERE status='open'")).rowCount, 0);
});

// Made-up accounts and shops only: never real data in tests.
const cardAndBank = async () => {
  await reset();
  await q("INSERT INTO accounts (name,currency,kind,source,subtitle,sort) VALUES ('Card','ILS','card','max','',60),('Bank','ILS','bank','hapoalim','',0) ON CONFLICT DO NOTHING");
  return { card: (await q("SELECT * FROM accounts WHERE name='Card'")).rows[0], bank: (await q("SELECT * FROM accounts WHERE name='Bank'")).rows[0] };
};
const openGaps = async () => (await q("SELECT remaining::float AS r FROM balance_gaps WHERE status='open' ORDER BY id")).rows.map((g) => g.r);

test("charges arriving together each explain the whole gap they caused, so the next gap is not left with a piece of one", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  await tx((c) => recordSnapshot(c, card, 0, at(17, "08:00")));
  await tx((c) => recordSnapshot(c, card, -152, at(18, "08:00")));
  await tx((c) => recordSnapshot(c, card, -450.9, at(18, "20:00"))); // 201.30 + 97.60
  await tx((c) => recordSnapshot(c, card, -584.11, at(19, "08:00")));
  assert.deepEqual(await openGaps(), [-584.11]); // one gap for the account, however often it synced
  await ingest(acc, [ // the bank lists them days later, in its own order
    { date: ref(18), description: "Shop A", amount: -201.3, currency: "ILS", externalId: "c:a" },
    { date: ref(18), description: "Gym", amount: -152, currency: "ILS", externalId: "c:b" },
    { date: ref(18), description: "Pharmacy", amount: -97.6, currency: "ILS", externalId: "c:c" },
    { date: ref(19), description: "Online shop", amount: -133.21, currency: "ILS", externalId: "c:d" },
  ]);
  assert.deepEqual(await openGaps(), []);
  await tx((c) => recordSnapshot(c, card, -838.49, at(21, "08:00"))); // a new purchase of 254.38, not listed yet
  assert.deepEqual(await openGaps(), [-254.38]);
  await ingest(acc, [{ date: ref(21), description: "Supermarket", amount: -254.38, currency: "ILS", pending: true, externalId: "c:e" }]);
  assert.deepEqual(await openGaps(), []);
});

test("older history imported now does not open a balance gap", async () => {
  const { bank } = await cardAndBank();
  await tx((c) => recordSnapshot(c, bank, 1000, new Date("2026-10-16T08:00:00Z")));
  await ingest({ name: "Bank", currency: "ILS", source: "hapoalim" }, [{ date: "2025-12-19", description: "Old grant", amount: 87.3, currency: "ILS", externalId: "b:old" }]);
  await tx((c) => recordSnapshot(c, bank, 1000, new Date("2026-10-16T14:00:00Z")));
  assert.deepEqual(await openGaps(), []);
});

test("a card's debt that went down is explained by the card payment from the bank, and one payment explains one gap", async () => {
  const { card, bank } = await cardAndBank();
  await tx((c) => recordSnapshot(c, card, -31.5, at(10, "08:00")));
  await tx((c) => recordSnapshot(c, card, 0, at(11, "08:00"))); // paid off: the card lists no payment
  assert.deepEqual(await openGaps(), [31.5]);
  await tx((c) => recordSnapshot(c, bank, 500, at(10, "08:00")));
  await ingest({ name: "Bank", currency: "ILS", source: "hapoalim" }, [{ date: ref(11), description: "Card company", amount: -31.5, currency: "ILS", externalId: "b:pay" }]);
  await q("UPDATE transactions SET category='Loans & credit payments' WHERE description='Card company'");
  await tx((c) => healCardPayments(c));
  assert.deepEqual(await openGaps(), []);
  // a second rise of the same amount does not reuse that payment
  await tx((c) => recordSnapshot(c, card, -31.5, at(12, "08:00")));
  await ingest({ name: "Card", currency: "ILS", source: "max" }, [{ date: ref(12), description: "Music", amount: -31.5, currency: "ILS", externalId: "c:m" }]);
  await tx((c) => recordSnapshot(c, card, 0, at(13, "08:00")));
  assert.deepEqual(await openGaps(), [31.5]);
});

test("a drop and a later rise that cancel out close together, however often the copy synced", async () => {
  const bank = (await q("INSERT INTO accounts (name,kind,currency) VALUES ('Hold Bank','bank','ILS') RETURNING *")).rows[0];
  await tx((c) => recordSnapshot(c, bank, 1000, new Date("2026-10-20T06:00:00Z")));
  await tx((c) => recordSnapshot(c, bank, 851, new Date("2026-10-21T06:00:00Z")));   // a hold takes 149
  assert.equal((await q("SELECT * FROM balance_gaps WHERE account_id=$1 AND status='open'", [bank.id])).rowCount, 1);
  await tx((c) => recordSnapshot(c, bank, 1000, new Date("2026-10-22T06:00:00Z")));  // and gives it back
  assert.equal((await q("SELECT * FROM balance_gaps WHERE account_id=$1 AND status='open'", [bank.id])).rowCount, 0);
});

test("gaps that do not add up over the whole period stay open", async () => {
  const bank = (await q("INSERT INTO accounts (name,kind,currency) VALUES ('Real Gap Bank','bank','ILS') RETURNING *")).rows[0];
  await tx((c) => recordSnapshot(c, bank, 1000, new Date("2026-10-20T06:00:00Z")));
  await tx((c) => recordSnapshot(c, bank, 851, new Date("2026-10-21T06:00:00Z")));
  await tx((c) => recordSnapshot(c, bank, 800, new Date("2026-10-22T06:00:00Z")));
  const open = (await q("SELECT amount::float AS a FROM balance_gaps WHERE account_id=$1 AND status='open'", [bank.id])).rows;
  assert.deepEqual(open.map((g) => g.a), [-200]); // one gap for the whole period, not one per sync
  assert.equal(await tx((c) => healGaps(c, bank.name, "ILS")), 0);
});

test("the same payments and balances give the same gaps whether the copy synced every day or once at the end", async () => {
  const mk = async (name) => { const a = (await q("INSERT INTO accounts (name,kind,currency,source) VALUES ($1,'bank','ILS','hapoalim') RETURNING *", [name])).rows[0]; return { a, acc: { name, currency: "ILS", source: "hapoalim" } }; };
  const day = (n) => at(10 + n, "06:00");
  const open = async (id) => (await q("SELECT amount::float AS a FROM balance_gaps WHERE account_id=$1 AND status='open'", [id])).rows.map((g) => g.a);
  // a balance that rises 149 with no payment, then payments of 273 arrive: 149 is left over, however it was looked at
  const d = await mk("Daily A"), w = await mk("Weekly A");
  for (const x of [d, w]) await tx((c) => recordSnapshot(c, x.a, 1000, day(0)));
  await tx((c) => recordSnapshot(c, d.a, 1149, day(1)));
  for (const x of [d, w]) await ingest(x.acc, [{ date: ref(12), description: "Shop", amount: -273, currency: "ILS", externalId: "s:" + x.a.id }]);
  await tx((c) => recordSnapshot(c, d.a, 876, day(2)));
  await tx((c) => recordSnapshot(c, w.a, 876, day(2)));
  assert.deepEqual(await open(d.a.id), [149]);
  assert.deepEqual(await open(w.a.id), [149]);
  // a drop and a rise that cancel out leave nothing, daily or not
  const d2 = await mk("Daily B"), w2 = await mk("Weekly B");
  for (const x of [d2, w2]) await tx((c) => recordSnapshot(c, x.a, 1000, day(3)));
  await tx((c) => recordSnapshot(c, d2.a, 900, day(4)));
  await tx((c) => recordSnapshot(c, d2.a, 1000, day(5)));
  await tx((c) => recordSnapshot(c, w2.a, 1000, day(5)));
  assert.deepEqual(await open(d2.a.id), []);
  assert.deepEqual(await open(w2.a.id), []);
});

test("a charge already in the card's total but listed only later does not open a balance gap", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  await tx((c) => recordSnapshot(c, card, -5210.4, at(10, "04:05"))); // the total already counts a 250 charge the card has not listed
  await ingest(acc, [
    { date: ref(10), description: "Shop A", amount: -250, currency: "ILS", externalId: "c:t1" },
    { date: ref(11), description: "Shop B", amount: -312.75, currency: "ILS", pending: true, externalId: "c:t2" },
    { date: ref(11), description: "Shop C", amount: -187.55, currency: "ILS", pending: true, externalId: "c:t3" },
  ]);
  await tx((c) => recordSnapshot(c, card, -5960.7, at(11, "11:10")));
  assert.deepEqual(await openGaps(), []);
});

test("a charge listed before the card's total counts it opens no gap, and the books add up once the total catches up", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  await tx((c) => recordSnapshot(c, card, -500, at(10, "08:00")));
  await ingest(acc, [{ date: ref(10), description: "Shop A", amount: -88.4, currency: "ILS", externalId: "c:u1" }]);
  await tx((c) => recordSnapshot(c, card, -500, at(10, "20:00"))); // listed, not in the total yet
  assert.deepEqual(await openGaps(), []);
  await tx((c) => recordSnapshot(c, card, -588.4, at(11, "08:00"))); // the total catches up
  assert.deepEqual(await openGaps(), []);
  const base = (await q("SELECT value FROM settings WHERE key=$1", ["gapbase:" + card.id])).rows[0].value;
  assert.equal(base.balance, -588.4); // the books add up: counting starts again from here
});

test("a change that no new charge or group of charges explains still opens a balance gap", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  await tx((c) => recordSnapshot(c, card, -1000, at(10, "08:00")));
  await ingest(acc, [
    { date: ref(10), description: "Shop A", amount: -120, currency: "ILS", externalId: "c:v1" },
    { date: ref(11), description: "Shop B", amount: -45.5, currency: "ILS", externalId: "c:v2" },
  ]);
  await tx((c) => recordSnapshot(c, card, -1065.5, at(11, "08:00"))); // 100 less than the charges say
  assert.deepEqual(await openGaps(), [100]);
});

test("at the start of a card month: charges that were pending after the starting balance still count when they settle, and later instalment payments are not new money", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  const at = (h) => new Date(Date.now() + h * 36e5), day = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
  await tx((c) => recordSnapshot(c, card, -1000, at(0))); // the starting balance
  await ingest(acc, [
    { date: day(0), description: "Shop A", amount: -30, currency: "ILS", externalId: "c:s1" }, // listed, not yet in the card's total
    { date: day(0), description: "Shop B", amount: -100, currency: "ILS", pending: true, externalId: "c:p1" },
    { date: day(0), description: "Shop C", amount: -200, currency: "ILS", pending: true, externalId: "c:p2" },
  ]);
  await tx((c) => recordSnapshot(c, card, -1300, at(1)));
  assert.deepEqual(await openGaps(), []);
  // the new card month: both settle under new ids, and the next payment of an older instalment purchase is listed
  await ingest(acc, [
    { date: day(0), description: "Shop A", amount: -30, currency: "ILS", externalId: "c:s1" },
    { date: day(0), description: "Shop B", amount: -100, currency: "ILS", externalId: "c:s2" },
    { date: day(0), description: "Shop C", amount: -200, currency: "ILS", externalId: "c:s3" },
    { date: day(40), description: "Shop D", amount: -50, currency: "ILS", externalId: "c:i3", instN: 3, instTotal: 5 },
  ]);
  await tx((c) => recordSnapshot(c, card, -1330, at(2)));
  assert.deepEqual(await openGaps(), []);
});

test("salary texts move once into money coming in rules (→ Salary) and are kept; no rule gives a category", async () => {
  await reset();
  const { moveSalaryRules } = await import("../src/state.js");
  await q("DELETE FROM settings WHERE key IN ('money_in_rules','salary_rules')");
  await q("INSERT INTO settings (key,value) VALUES ('salary_rules','[\"globex\",\"initech\"]')");
  assert.equal(await moveSalaryRules(), 2);
  assert.equal(await moveSalaryRules(), 0); // only once
  let S = await getState();
  assert.deepEqual(S.moneyInRules, [{ k: "globex", kind: "salary" }, { k: "initech", kind: "salary" }]);
  assert.deepEqual(S.salaryRules, ["globex", "initech"]); // the old texts stay
  assert.equal((await q("SELECT count(*)::int AS n FROM audit_log WHERE action='Salary rules moved'")).rows[0].n, 1);
  // saved back: an older "earned" rule is Salary; unknown or older kinds and empty texts are dropped
  S.moneyInRules = [{ k: "globex", kind: "earned" }, { k: "initech", kind: "salary" }, { k: "x", kind: "zzz" }, { k: "y", kind: "people" }, { k: " ", kind: "back" }];
  S.inMark = { 1: "salary", 2: "own", 3: "income" };
  await putState(S);
  S = await getState();
  assert.deepEqual(S.moneyInRules, [{ k: "globex", kind: "salary" }, { k: "initech", kind: "salary" }]);
  assert.deepEqual(S.inMark, { 1: "salary", 3: "income" });
  // after a sync: no category is given, a Salary rule or salary words alike
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,source,external_id) VALUES (current_date,'Transfer','Initech','Bank Hapoalim',5000,'hapoalim','m1'),(current_date,'Salary bonus','Globex','Bank Hapoalim',800,'hapoalim','m2')");
  await ingest({ name: "Bank Hapoalim", currency: "ILS", source: "hapoalim" }, []);
  const cat = async (e) => (await q("SELECT category FROM transactions WHERE external_id=$1", [e])).rows[0].category;
  assert.equal(await cat("m1"), null);
  assert.equal(await cat("m2"), null);
});

test("rules and choices of the older money coming in kinds are moved over once, with one history line", async () => {
  await reset();
  const { moveInKinds } = await import("../src/state.js");
  await q("INSERT INTO settings (key,value) VALUES ('money_in_rules',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [JSON.stringify([{ k: "acme", kind: "earned" }, { k: "bit", kind: "people" }, { k: "cash", kind: "own" }, { k: "insurer", kind: "back" }])]);
  await q("INSERT INTO settings (key,value) VALUES ('in_mark',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [JSON.stringify({ 1: "earned", 2: "own", 3: "other", 4: "salary", 5: "back" })]);
  assert.equal(await moveInKinds(), 2 + 1 + 3);
  assert.equal(await moveInKinds(), 0); // nothing old is left
  const S = await getState();
  assert.deepEqual(S.moneyInRules, [{ k: "acme", kind: "salary" }, { k: "insurer", kind: "back" }]);
  assert.deepEqual(S.inMark, { 1: "income", 3: "income", 4: "salary", 5: "back" });
  const L = (await q("SELECT detail FROM audit_log WHERE action='Money coming in kinds updated'")).rows;
  assert.deepEqual(L.map((r) => r.detail), ["1 rules now Salary, 2 rules removed, 3 choices moved to Income or automatic"]);
});

test("a card bill payment the bank still lists as pending explains the card's lower debt, also when the bank lists it after the card's balance, and stays linked when it settles", async () => {
  const { card } = await cardAndBank();
  const bank = { name: "Bank", currency: "ILS", source: "hapoalim" };
  // Yesterday, at fixed hours: counting back from the current time would cross midnight UTC when the test runs just after it.
  const day = dayStr(1), at = (h) => new Date(`${day}T${String(13 + h).padStart(2, "0")}:00:00Z`);
  await q("INSERT INTO rules (keyword,category) VALUES ('Card company','Loans & credit payments')");
  await tx((c) => recordSnapshot(c, card, -120, at(-2)));
  await tx((c) => recordSnapshot(c, card, 0, at(-1))); // the card is paid off, the card lists no payment
  assert.deepEqual(await openGaps(), [120]);
  await ingest(bank, [{ date: day, description: "Card company", amount: -120, currency: "ILS", pending: true, externalId: "b:p1" }]);
  assert.deepEqual(await openGaps(), []);
  const linked = async () => (await q("SELECT t.pending FROM balance_gaps g JOIN transactions t ON t.id=g.paid_by")).rows.map((r) => r.pending);
  assert.deepEqual(await linked(), [true]);
  // the payment settles under another id: the gap stays explained by it, and it is not used again
  await ingest(bank, [{ date: day, description: "Card company", amount: -120, currency: "ILS", externalId: "b:s1" }]);
  assert.deepEqual(await linked(), [false]);
  await tx((c) => recordSnapshot(c, card, -120, at(0)));
  await ingest({ name: "Card", currency: "ILS", source: "max" }, [{ date: day, description: "Shop E", amount: -120, currency: "ILS", externalId: "c:e" }]);
  await tx((c) => recordSnapshot(c, card, 0, at(1)));
  assert.deepEqual(await openGaps(), [120]);
});

test("a gap left by settled charges wrongly taken as already in the starting balance closes by itself at the next check", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" };
  // Yesterday, at fixed hours: counting back from the current time would cross midnight UTC when the test runs just after it.
  const day = dayStr(1), at = (h) => new Date(`${day}T${String(13 + h).padStart(2, "0")}:00:00Z`);
  await tx((c) => recordSnapshot(c, card, -1000, at(-3))); // the starting balance
  await ingest(acc, [
    { date: day, description: "Shop F", amount: -40, currency: "ILS", externalId: "c:f" },
    { date: day, description: "Shop G", amount: -60, currency: "ILS", externalId: "c:g" },
  ]);
  // as an older version did: both marked as already counted in an earlier balance, which they were not
  await q("UPDATE transactions SET gap_explained=amount WHERE external_id IN ('c:f','c:g')");
  await tx((c) => recordSnapshot(c, card, -1100, at(-2)));
  assert.deepEqual(await openGaps(), []);
  // and a real change is still a gap
  await tx((c) => recordSnapshot(c, card, -1175, at(-1)));
  assert.deepEqual(await openGaps(), [-75]);
});

test("points earned are saved and loaded back, kept small; an app that sends none keeps them", async () => {
  await reset();
  let S = await getState();
  assert.deepEqual(S.points, {});
  S.points = { "visit:2026-10-05": { pts: 5, kind: "visit", day: "2026-10-05", extra: "x" }, "alert:a1": { pts: 10.4, kind: "alert", day: "2026-10-05", d: "a1" }, bad: 3, _old: { "2026-06": { cat: 40, visit: 5.2 }, bad: 7 } };
  await putState(S);
  S = await getState();
  assert.deepEqual(S.points, { "visit:2026-10-05": { pts: 5, kind: "visit", day: "2026-10-05" }, "alert:a1": { pts: 10, kind: "alert", day: "2026-10-05", d: "a1" }, _old: { "2026-06": { cat: 40, visit: 5 } } });
  delete S.points;
  await putState(S);
  assert.equal(Object.keys((await getState()).points).length, 3);
});

test("points: the folded totals, once-only keys and taken-back keys are never dropped, however many entries there are", () => {
  const P = {};
  for (let i = 0; i < 200005; i++) P["edit:tx:" + i + ":2026-11-02"] = { pts: 1, kind: "edit", day: "2026-11-02" };
  P._old = { "2026-06": { cat: 40 } };
  P._once = ["cat:7", "tag:7:trip", 5];
  P._back = ["edit:tx:7:2026-06-01", null];
  const out = cleanPoints(P);
  assert.deepEqual(out._old, { "2026-06": { cat: 40 } });
  assert.deepEqual(out._once, ["cat:7", "tag:7:trip"]);
  assert.deepEqual(out._back, ["edit:tx:7:2026-06-01"]);
});

test("on the day a card bill is paid, the card's pending charges do not hide the payment, and a pending charge listed again is not counted twice", async () => {
  const { card } = await cardAndBank();
  const acc = { name: "Card", currency: "ILS", source: "max" }, bank = { name: "Bank", currency: "ILS", source: "hapoalim" };
  // Yesterday, at fixed hours: counting back from the current time would cross midnight UTC when the test runs just after it.
  const day = dayStr(1), at = (h) => new Date(`${day}T${String(13 + h).padStart(2, "0")}:00:00Z`);
  await q("INSERT INTO rules (keyword,category) VALUES ('Card company','Loans & credit payments')");
  await ingest(acc, [{ date: day, description: "Shop H", amount: -50, currency: "ILS", pending: true }]);
  await tx((c) => recordSnapshot(c, card, -1050, at(-3))); // the starting balance already holds the pending charge
  // the card lists it again, plus a new pending charge and a settled one; the bill (900) was paid: the card's total is 900 lower
  await ingest(acc, [
    { date: day, description: "Shop H", amount: -50, currency: "ILS", pending: true },
    { date: day, description: "Shop J", amount: -80, currency: "ILS", pending: true },
    { date: day, description: "Shop K", amount: -20, currency: "ILS", externalId: "c:k" },
  ]);
  await tx((c) => recordSnapshot(c, card, -1050 - 80 - 20 + 900, at(-2)));
  assert.deepEqual(await openGaps(), [820]); // the smaller count, without the pending charges
  await ingest(bank, [{ date: day, description: "Card company", amount: -900, currency: "ILS", pending: true, externalId: "b:bill" }]);
  assert.deepEqual(await openGaps(), []);
  assert.equal((await q("SELECT count(*)::int AS n FROM balance_gaps WHERE paid_by IS NOT NULL")).rows[0].n, 1);
});
