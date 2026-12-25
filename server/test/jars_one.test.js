// "Fill jar": one jar gets exactly what was chosen, recorded like any fill.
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

test("one jar: with nothing free and nothing left from last month, the monthly amount still goes in, again and again", async () => {
  await q("UPDATE accounts SET balance=0");
  await q(`UPDATE settings SET value='{"jarFill":"leftover"}' WHERE key='cfg'`);
  assert.equal((await fill(802, "monthly")).total, 500);
  assert.equal((await fill(802, "monthly")).total, 500);
  assert.equal((await fill(802, "monthly")).total, 500);
  assert.deepEqual(await bals(), [0, 1500, 0]);
  assert.deepEqual((await q("SELECT DISTINCT jar_id,amount::float,note,month FROM jar_movements")).rows, [{ jar_id: 802, amount: 500, note: "Filled by hand", month: "2026-10" }]);
  assert.equal((await q("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1")).rows[0].action, "Jars filled");
});

test("one jar: all that's missing, then monthly past the target, then a typed amount, each exactly", async () => {
  assert.equal((await fill(802, "rest")).total, 500);
  assert.equal((await fill(802, "rest")).total, 0);
  assert.equal((await fill(802, "monthly")).total, 500);
  assert.equal((await fill(802, 100.55)).total, 100.55);
  assert.equal((await fill(803, 99999)).total, 99999);
  assert.equal((await fill(803, "rest")).total, 0);
  assert.equal((await fill(803, "monthly")).total, 0);
  assert.deepEqual(await bals(), [0, 2600.55, 99999]);
  await assert.rejects(fill(999, 5), /not there/);
});

test("one jar: the same press goes in once, a new press goes in again", async () => {
  await q("UPDATE jars SET balance=0");
  const press = (p) => fillJars("2026-10", { id: 801, how: 100, press: p });
  await Promise.all([press("a"), press("a")]);
  assert.equal((await press("a")).total, 100);
  assert.deepEqual(await bals(), [100, 0, 0]);
  await press("b");
  assert.deepEqual(await bals(), [200, 0, 0]);
});

test("Fill now afterwards: it shares the leftover less what was filled by hand, and gives a filled jar nothing more", async () => {
  await q("DELETE FROM jar_movements");
  await q("UPDATE jars SET balance=0");
  await q("UPDATE accounts SET balance=5000 WHERE name='Bank Hapoalim'");
  await q(`INSERT INTO settings (key,value) VALUES ('jars_leftover','{"month":"2027-01","free":5000,"last":1500,"filled":0}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
  await fill(801, "monthly", "2027-01"); // 600
  await fill(801, "monthly", "2027-01"); // 600 more
  assert.equal((await poolOf({ query: q }, "2027-01")).pool, 300);
  assert.equal((await fillJars("2027-01")).total, 300);
  assert.deepEqual(await bals(), [1200, 300, 0]);
  await fill(803, 5000, "2027-01"); // more than is left: the jars' share is used up, never below zero
  assert.equal((await poolOf({ query: q }, "2027-01")).pool, 0);
  assert.equal((await fillJars("2027-01")).total, 0);
});

test("two fills at once never spend the same money twice", async () => {
  await jarsAsap();
  await q("UPDATE jars SET balance=0, target=0");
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
