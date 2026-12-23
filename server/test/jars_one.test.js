// "Fill jar": one jar, the same money and the same records as filling all jars.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, pool, q, jarsAsap } from "./helpers.js";
const { fillJars, poolOf } = await import("../src/jars.js");

before(async () => {
  await reset();
  await jarsAsap();
  await q("UPDATE accounts SET balance=0");
  await q("UPDATE accounts SET balance=5000 WHERE name='Bank Hapoalim'");
  await q("DELETE FROM jars");
  await q("INSERT INTO jars (id,name,priority,target,cap,balance) VALUES (801,'First',1,0,600,0),(802,'Trip',2,2000,500,0),(803,'Spare',3,0,NULL,0)");
});
after(() => pool.end());

const bals = async () => (await q("SELECT balance::float FROM jars ORDER BY id")).rows.map((r) => r.balance);
const fill = (id, how, month = "2026-10") => fillJars(month, { id, how });

test("one jar: the monthly amount goes into that jar only, once a month, recorded like any fill", async () => {
  assert.equal((await fill(802, "monthly")).total, 500);
  assert.equal((await fill(802, "monthly")).total, 0); // asked twice: nothing more
  assert.deepEqual(await bals(), [0, 500, 0]);
  assert.deepEqual((await q("SELECT jar_id,amount::float,note,month FROM jar_movements")).rows, [{ jar_id: 802, amount: 500, note: "Auto-fill 2026-10", month: "2026-10" }]);
  assert.equal((await q("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1")).rows[0].action, "Jars filled");
});

test("one jar: a typed amount and all that's missing never go past the target", async () => {
  assert.equal((await fill(802, 100.5)).total, 100.5);
  assert.equal((await fill(802, "rest")).total, 1399.5);
  assert.equal((await fill(802, 50)).total, 0);
  assert.deepEqual(await bals(), [0, 2000, 0]);
});

test("one jar: no target has no 'rest', and no more than the free money goes in", async () => {
  assert.equal((await fill(803, "rest")).total, 0);
  assert.equal((await fill(803, "monthly")).total, 0);
  assert.equal((await fill(803, 99999)).total, 3000); // 5000 in the bank, 2000 already in Trip
  assert.deepEqual(await bals(), [0, 2000, 3000]);
});

test("one jar: with last month's leftover, it takes from that only and counts against it", async () => {
  await q("UPDATE jars SET balance=0");
  await q(`UPDATE settings SET value='{"jarFill":"leftover"}' WHERE key='cfg'`);
  await q(`INSERT INTO settings (key,value) VALUES ('jars_leftover','{"month":"2027-01","free":5000,"last":700,"filled":0}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
  assert.equal((await fill(803, 500, "2027-01")).total, 500);
  assert.equal((await fill(801, "monthly", "2027-01")).total, 200);
  assert.deepEqual(await bals(), [200, 0, 500]);
});

test("two fills at once never spend the same money twice", async () => {
  await jarsAsap();
  await q("UPDATE jars SET balance=0, target=0");
  await q("UPDATE accounts SET balance=0");
  await q("UPDATE accounts SET balance=1000 WHERE name='Bank Hapoalim'");
  assert.equal((await poolOf({ query: q }, "2027-02")).pool, 1000);
  await Promise.all([1, 2, 3].map(() => q("SELECT pg_sleep(0.05)"))); // connections already open, so the two really overlap
  const [a, b] = await Promise.all([fill(801, 1000, "2027-02"), fill(802, 1000, "2027-02")]);
  assert.equal(a.total + b.total, 1000);
  assert.equal((await poolOf({ query: q }, "2027-02")).pool, 0);
  // and with no version row yet, there is still one to lock
  await q("DELETE FROM app_meta WHERE key='rev'");
  await q("UPDATE jars SET balance=0");
  const [c, d] = await Promise.all([fill(801, 1000, "2027-03"), fill(802, 1000, "2027-03")]);
  assert.equal(c.total + d.total, 1000);
});
