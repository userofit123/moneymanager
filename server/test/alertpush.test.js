import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { reset, pool } from "./helpers.js";
import { inboxRead } from "../src/notify.js";
import { pushNewAlerts } from "../src/alertPush.js";
import { q } from "../src/db.js";

before(reset);
after(() => pool.end());

const NOW = new Date(2026, 9, 17, 12);
const told = async () => (await q("SELECT value FROM settings WHERE key='alerts_notified'")).rows[0]?.value || [];
const titles = async () => (await inboxRead("0")).items.map((i) => i.title);
// a made-up month: 450 spent on groceries with a limit of 100 is an urgent alert ("over the limit")
async function overBudget() {
  await q("INSERT INTO categories (name) VALUES ('Groceries') ON CONFLICT DO NOTHING");
  await q("INSERT INTO budgets (category,monthly_limit) VALUES ('Groceries',100)");
  await q("INSERT INTO transactions (date,description,from_name,to_name,amount,category,source) VALUES ('2026-10-10','Corner shop','Bank Hapoalim','Corner shop',-450,'Groceries','manual')");
}

test("a new urgent alert is sent once, with the app closed, and again only after it went away and came back", async () => {
  await inboxRead("latest"); // the phone app asked once: the inbox counts as a way to reach the person
  await overBudget();
  assert.ok(await pushNewAlerts(NOW) >= 1);
  const first = await titles();
  assert.ok(first.some((t) => /Groceries/.test(t)), first.join(" / "));
  assert.ok((await told()).some((id) => id.startsWith("bo-Groceries")));
  // the next hour: nothing new
  assert.equal(await pushNewAlerts(NOW), 0);
  assert.deepEqual(await titles(), first);
  // the limit is raised: the alert is gone and forgotten
  await q("UPDATE budgets SET monthly_limit=10000 WHERE category='Groceries'");
  await pushNewAlerts(NOW);
  assert.ok(!(await told()).some((id) => id.startsWith("bo-Groceries")));
  // back over the limit: sent again
  await q("UPDATE budgets SET monthly_limit=100 WHERE category='Groceries'");
  assert.ok(await pushNewAlerts(NOW) >= 1);
  assert.equal((await titles()).filter((t) => /Groceries/.test(t)).length, 2);
});

test("with no phone or channel set up nothing counts as sent, so the alert is tried again later", async () => {
  await reset();
  await overBudget();
  assert.equal(await pushNewAlerts(NOW), 0);
  assert.deepEqual(await told(), []);
});

test("the alert is written in the language chosen in the app", async () => {
  await reset();
  await inboxRead("latest");
  await q(`INSERT INTO settings (key,value) VALUES ('ui_prefs','{"moneyLang":"he"}')`);
  await overBudget();
  assert.ok(await pushNewAlerts(NOW) >= 1);
  assert.ok((await titles()).every((t) => /[א-ת]/.test(t)));
});

test("alerts switched off in Settings are not sent", async () => {
  await reset();
  await inboxRead("latest");
  await q(`INSERT INTO settings (key,value) VALUES ('cfg','{"budget":0,"forecast":0}') ON CONFLICT (key) DO UPDATE SET value=settings.value || '{"budget":0,"forecast":0}'::jsonb`);
  await overBudget();
  assert.equal(await pushNewAlerts(NOW), 0);
});
