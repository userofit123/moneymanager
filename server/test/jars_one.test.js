// "Fill jar": exactly the chosen amount goes into one jar. The app saves it with its data (frontend/src/lib/jars.js putInJar).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, pool, q, jarsAsap } from "./helpers.js";
import { getState, putState } from "../src/state.js";
import { putInJar, undoPut } from "../../frontend/src/lib/jars.js";
const { fillJars, poolOf, thisMonth } = await import("../src/jars.js");

const month = thisMonth(), ctx = { fm: (v) => "₪" + v };
const leftover = (last) => q("INSERT INTO settings (key,value) VALUES ('jars_leftover',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [JSON.stringify({ month, free: 0, last, filled: 0 })]);
const row = async (id) => (await q("SELECT balance::float AS bal, outside::float AS out FROM jars WHERE id=$1", [id])).rows[0];
const moves = async (id) => (await q("SELECT amount::float AS a, note, paid FROM jar_movements WHERE jar_id=$1 ORDER BY id", [id])).rows.map((r) => [r.a, r.note, r.paid]);
async function put(id, amt, edit = () => {}) { const S = await getState(); putInJar(S, id, amt, ctx); edit(S.jars.find((j) => j.id == id)); return putState(S); }

before(async () => {
  await reset();
  await q(`UPDATE settings SET value='{"jarFill":"leftover"}' WHERE key='cfg'`);
  await leftover(0);
  await q("UPDATE accounts SET balance=0"); // no free money, and nothing left from last month
  await q("DELETE FROM jars");
  await q(`INSERT INTO jars (id,name,priority,target,cap,balance,kind,due,auto_cap,outside) VALUES
    (801,'Pay-back',1,4000,1000,2145,'payoff',NULL,false,2145),(802,'Goal',2,5000,400,1200.5,'',NULL,false,0),(803,'Monthly',3,0,300,50,'',NULL,false,0),
    (804,'Bill',4,900,NULL,125,'',NULL,false,0),(805,'Deadline',5,6000,0,500,'','2030-08-01',true,0),(806,'No monthly amount',6,2000,0,0,'',NULL,false,0),(807,'Money elsewhere',7,3000,250,800,'',NULL,false,800)`);
});
after(() => pool.end());

test("every kind of jar takes exactly the amount, again and again, with no free money and nothing left from last month", async () => {
  for (const id of [801, 802, 803, 804, 805, 806, 807]) {
    const was = await row(id);
    for (const amt of [1855, 1000, 1000, 123.45]) {
      const before = (await row(id)).bal, r = await put(id, amt);
      assert.equal((await row(id)).bal, +(before + amt).toFixed(2), `jar ${id}, ${amt}`);
      assert.equal(r.jars.find((j) => j.id == id).bal, +(before + amt).toFixed(2));
    }
    assert.deepEqual(await moves(id), [1855, 1000, 1000, 123.45].map((a) => [a, "Filled by hand", false]));
    assert.equal((await row(id)).out, was.out); // the new money is in your accounts
    assert.equal((await getState()).jars.find((j) => j.id == id).got, 3978.45);
  }
});

test("a payment out of the jar in the same save is recorded apart from the money put in", async () => {
  await q("DELETE FROM jar_movements"); await q("UPDATE jars SET balance=0, outside=0");
  await put(803, 500, (j) => { j.bal = 200; j.balPaid = true; });
  assert.equal((await row(803)).bal, 200);
  assert.deepEqual(await moves(803), [[500, "Filled by hand", false], [-300, "Paid", true]]);
});

test("Fill now afterwards shares last month's leftover less what was put in by hand; an undone fill gives it back", async () => {
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars");
  await q("INSERT INTO jars (id,name,priority,target,cap,balance) VALUES (801,'First',1,0,600,0),(802,'Trip',2,2000,500,0)");
  await leftover(600); // no free money yet, so the saves themselves fill nothing
  await put(801, 600);
  const left = async () => (await q("SELECT value FROM settings WHERE key='jars_leftover'")).rows[0].value;
  assert.equal((await left()).filled, 600);
  await q("UPDATE accounts SET balance=5000 WHERE name='Bank Hapoalim'");
  assert.equal((await poolOf({ query: q })).pool, 0);
  assert.equal((await fillJars()).total, 0);
  await q("UPDATE accounts SET balance=0");
  const S = await getState(), j = S.jars.find((x) => x.id == 801); j.bal = 0; j.balEdit = true; j.balPut = -600; await putState(S); // what Undo sends
  assert.equal((await left()).filled, 0);
  assert.deepEqual(await moves(801), [[600, "Filled by hand", false], [-600, "Undone", false]]);
});

test("fills and undo that waited for one save are recorded as their sum", async () => {
  await q("DELETE FROM jar_movements"); await q("UPDATE jars SET balance=0");
  await leftover(2000); await q("UPDATE accounts SET balance=0");
  const filled = async () => (await q("SELECT value FROM settings WHERE key='jars_leftover'")).rows[0].value.filled;
  let S = await getState(); putInJar(S, 801, 500, ctx); putInJar(S, 801, 300, ctx); await putState(S);
  assert.deepEqual(await moves(801), [[800, "Filled by hand", false]]); assert.equal(await filled(), 800);
  S = await getState(); const [[, , u]] = putInJar(S, 801, 500, ctx); putInJar(S, 801, 300, ctx); undoPut(S, u); await putState(S);
  assert.deepEqual((await moves(801)).at(-1), [300, "Filled by hand", false]); assert.equal(await filled(), 1100);
  S = await getState(); const [[, , v]] = putInJar(S, 801, 500, ctx); undoPut(S, v); await putState(S); // a sum of 0: nothing to record
  assert.equal((await moves(801)).length, 2); assert.equal(await filled(), 1100); assert.equal((await row(801)).bal, 1100);
});

test("two fills at once never spend the same money twice", async () => {
  await jarsAsap();
  await q("DELETE FROM jar_movements"); await q("DELETE FROM jars");
  await q("INSERT INTO jars (id,name,priority,target,cap,balance) VALUES (801,'First',1,0,600,0),(802,'Trip',2,0,500,0),(803,'Spare',3,0,NULL,0)");
  await q("UPDATE accounts SET balance=0");
  await q("UPDATE accounts SET balance=1000 WHERE name='Bank Hapoalim'");
  assert.equal((await poolOf({ query: q }, "2027-02")).pool, 1000);
  await Promise.all([1, 2, 3].map(() => q("SELECT pg_sleep(0.05)"))); // connections already open, so the two really overlap
  const [a, b] = await Promise.all([fillJars("2027-02"), fillJars("2027-02")]);
  assert.equal(a.total + b.total, 1000);
  assert.equal((await poolOf({ query: q }, "2027-02")).pool, 0);
  // and with no version row yet, there is still one to lock
  await q("DELETE FROM app_meta WHERE key='rev'");
  await q("UPDATE jars SET balance=0");
  const [c, d] = await Promise.all([fillJars("2027-03"), fillJars("2027-03")]);
  assert.equal(c.total + d.total, 1000);
});
