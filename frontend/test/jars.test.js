// The Jars page's numbers: what is free, the monthly fill, each jar's state, goals and completed jars.
import test from "node:test";
import assert from "node:assert/strict";
import { createDataStore } from "../src/stores/data.js";
import { jarsModel, takeBackAmt, releaseJars, jarCtx, fillChoices, putInJar } from "../src/lib/jars.js";

const NOW = new Date(2026, 9, 17, 12); // 17 Oct 2026
const base = () => ({
  cats: {}, cfg: { reserveAvg: false }, budgets: {}, jarsBuffer: 1000, xf: [], txIgnore: {}, ccOverride: {},
  accounts: [{ n: "Bank", kind: "bank", v: 10000, cur: "ILS", inNW: true, at: "x" }],
  jars: [
    { id: 1, n: "Trip", p: 1, bal: 2000, need: 5000, cap: 500, got: 500 },
    { id: 2, n: "Rainy day", p: 2, bal: 1000, need: 0, cap: 300, got: 0 },
    { id: 3, n: "Laptop", p: 3, bal: 4000, need: 4000, cap: 0 },
    { id: 4, n: "Sofa", p: 0, bal: 0, need: 2500, done: "2026-08-01" },
  ],
  tx: [{ id: 1, d: "2026-08-02", desc: "Sofa shop", from: "Bank", to: "Sofa shop", a: -2400, c: "Home", jar: { id: 4, amt: 2400 } }],
});

test("free money is the accounts minus jars and the amount kept untouched", () => {
  const M = jarsModel(base(), NOW);
  assert.equal(M.F.inJars, 7000);
  assert.equal(M.F.free, 2000); // 10,000 − 7,000 − 1,000
  assert.equal(M.F.over, 0);
});

test("the monthly fill and each jar's state", () => {
  const M = jarsModel(base(), NOW);
  assert.deepEqual(M.jars.map((j) => [j.n, j.state.key, j.type]), [["Trip", "funded", "goal"], ["Rainy day", "needs", "month"], ["Laptop", "noAuto", "goal"]]);
  assert.equal(M.month.got, 500);
  assert.equal(M.month.still, 300);
  assert.equal(M.jars[1].give, 300);
  assert.equal(M.jars[0].pc, 40);
});

test("too much in jars: nothing is free and the extra is shown", () => {
  const S = base(); S.jarsBuffer = 4000;
  const M = jarsModel(S, NOW);
  assert.equal(M.F.free, 0);
  assert.equal(M.F.over, 1000);
  assert.equal(M.month.waiting, true);
});

test("goals and completed jars", () => {
  const M = jarsModel(base(), NOW);
  assert.deepEqual(M.goals.map((g) => [g.n, g.st]), [["Trip", "saving"], ["Laptop", "reached"]]);
  assert.deepEqual(M.done.map((d) => [d.n, d.count, d.paid]), [["Sofa", 1, 2400]]);
});

test("a goal with a deadline asks for more when the monthly amount is too small", () => {
  const S = base(); S.jars[0].due = "2027-04-17"; S.jars[0].cap = 100;
  const g = jarsModel(S, NOW).goals[0];
  assert.equal(g.st, "behind");
  assert.equal(g.m, 6);
  assert.equal(g.fix, 500); // ₪3,000 left over 6 months, rounded up to tens
});

test("no data shows no jars", () => {
  const M = jarsModel({}, NOW);
  assert.equal(M.has.any, false);
  assert.equal(M.goals.length, 0);
});

// jarProject on a made-up forecast line that saves 1,000 a month and nothing free today.
test("a jar that gets nothing says whether the jars before it took the money", async () => {
  const { jarProject } = await import("../src/lib/jars.js");
  const line = { cash: 0, bal: Array.from({ length: 13 }, (_, k) => k * 1000) }, H = { flow: { free: 0, over: 0, R: { total: 0 } } };
  const S = { jars: [{ id: 1, n: "Big goal", p: 1, bal: 0, need: 50000, cap: 2000 }, { id: 2, n: "Extras", p: 2, bal: 0, need: 0, cap: 500 }] };
  const [big, extras] = jarProject(S, H, NOW, {}, 24, line).J;
  assert.equal(big.series[12], 12000); // takes the whole 1,000 a month
  assert.equal(extras.series[12], 0);
  assert.equal(extras.ahead12, 12000);
  assert.equal(big.ahead12, 0);
  // with no jar before it, nothing taken by others: the reason is too little money
  const [alone] = jarProject({ jars: [S.jars[1]] }, { flow: { free: 0, over: 0, R: { total: 0 } } }, NOW, {}, 24, { cash: 0, bal: Array(13).fill(0) }).J;
  assert.equal(alone.series[12], 0);
  assert.equal(alone.ahead12, 0);
});

// MM-19: short of money while the jars hold less than ₪1 (or nothing): no "Your jars hold ₪0 more than you have. Lower them by ₪0."
test("take back from the jars: never offers ₪0, and is rounded once", () => {
  const S = base(); S.jarsBuffer = 20000; S.jars = [{ id: 1, n: "Trip", p: 1, bal: 0.3, need: 5000, cap: 0, got: 0 }];
  const F = jarsModel(S, NOW).F;
  assert.ok(F.over >= 1 && F.inJars > 0 && F.inJars < 0.5); // short, with a fraction of a shekel in the jar
  assert.equal(takeBackAmt(F.over, F.inJars), 0);
  assert.equal(takeBackAmt(5, 0), 0);
  assert.equal(takeBackAmt(0, 300), 0);
  assert.equal(takeBackAmt(100, 250.6), 100);
  assert.equal(takeBackAmt(400, 250.6), 251);
});

// MM-19: the take-back line shows only when the jars themselves are more than the money, never for a shortfall the cushion causes
test("take back from the jars: only the part of the shortfall the jars cause", () => {
  const S = base(); S.jarsBuffer = 20000; S.jars = [{ id: 1, n: "Trip", p: 1, bal: 3, need: 5000, cap: 0, got: 0 }];
  let F = jarsModel(S, NOW).F;
  assert.ok(F.over >= 1 && F.inJars == 3); // short because of the cushion; the jar holds ₪3
  assert.equal(F.jarsOver, 0);
  assert.equal(takeBackAmt(F.jarsOver, F.inJars), 0); // no "Your jars hold ₪3 more than you have"
  // the jars hold ₪15,000.60 with ₪10,000 in the bank: ₪5,001 too much in the jars, also with a cushion on top
  S.jarsBuffer = 0; S.jars = [{ id: 1, n: "Trip", p: 1, bal: 15000.6, need: 20000, cap: 0, got: 0 }];
  F = jarsModel(S, NOW).F;
  assert.equal(takeBackAmt(F.jarsOver, F.inJars), 5001);
  S.jarsBuffer = 3000; F = jarsModel(S, NOW).F;
  assert.equal(F.over, 8001);
  assert.equal(takeBackAmt(F.jarsOver, F.inJars), 5001);
});

// MM-19: one take-back always clears the line, also when the lowest-priority jar pays a payment still to come (its part stays)
test("take back from the jars: one take-back is enough when a jar pays a payment to come", () => {
  const S = base(); S.jarsBuffer = 0; S.accounts[0].v = 3000;
  S.jars = [{ id: 1, n: "Big", p: 1, bal: 4000, need: 0, cap: 0, got: 0 }, { id: 2, n: "Home jar", p: 2, bal: 2000, need: 0, cap: 0, got: 0, cats: [{ c: "Home" }] }];
  S.tx = [{ id: 9, d: "2026-10-25", desc: "Rent", from: "Bank", to: "Landlord", a: -2000, c: "Home" }];
  const M = jarsModel(S, NOW), amt = takeBackAmt(M.F.jarsOver, M.F.inJars);
  assert.equal(amt, 3000);
  const S2 = structuredClone(S), logs = releaseJars(S2, amt, jarCtx(M, (v) => "₪" + v));
  assert.ok(logs.length);
  assert.deepEqual(S2.jars.map((j) => j.bal), [1000, 2000]); // the home jar keeps the rent it pays
  const F2 = jarsModel(S2, NOW).F;
  assert.ok(F2.jarsOver < 1);
  assert.equal(takeBackAmt(F2.jarsOver, F2.inJars), 0);
});

test("Fill jar offers the whole monthly amount and what is missing", () => {
  assert.deepEqual(fillChoices({ open: false, need: 1000, bal: 200, capE: 300, got: 0 }), { monthly: 300, rest: 800 });
  assert.deepEqual(fillChoices({ open: false, need: 1000, bal: 900, capE: 300, got: 300 }), { monthly: 300, rest: 100 }); // the whole monthly amount again, past what is missing
  assert.deepEqual(fillChoices({ open: true, need: 0, bal: 50, capE: null, got: 0 }), { monthly: null, rest: null }); // no target, no monthly amount
  assert.deepEqual(fillChoices({ open: false, need: 1000, bal: 1000, capE: 0, got: 0 }), { monthly: null, rest: 0 });
});

// the owner's jar: owes 4,000, paid back 2,145, 1,000 a month, with no money left from last month
test("Fill jar puts in exactly the amount on the button, for every kind of jar, and Undo takes it out again", async () => {
  const S = base(); S.accounts[0].v = 0; S.cfg = { ...S.cfg, jarFill: "leftover" }; S.audit = [];
  S.jars = [
    { id: 1, n: "Pay-back", p: 1, kind: "payoff", need: 4000, cap: 1000, bal: 2145, out: 2145, got: 0 }, { id: 2, n: "Goal", p: 2, need: 5000, cap: 400, bal: 1200.5, got: 0 },
    { id: 3, n: "Monthly", p: 3, need: 0, cap: 300, bal: 50, got: 0 }, { id: 4, n: "Bill", p: 4, need: 900, cap: null, bal: 125, got: 0 },
    { id: 5, n: "Deadline", p: 5, need: 6000, cap: 0, auto: true, due: "2027-08-01", bal: 500, got: 0 }, { id: 6, n: "No monthly", p: 6, need: 2000, cap: 0, bal: 0, got: 0 },
  ];
  const sent = [], D = createDataStore({ fetchJson: async () => structuredClone(S), connect: () => () => {}, send: async (s) => { sent.push(structuredClone(s)); return { ok: true, status: 200, json: { rev: sent.length + 1, auditIds: [] } }; }, delay: 5 });
  await D.load();
  const jar = (id) => jarsModel(D.state.value, NOW).jars.find((j) => j.id == id);
  assert.deepEqual(fillChoices(jar(1)), { monthly: 1000, rest: 1855 });
  for (const { id } of S.jars) for (const how of ["rest", "monthly", "monthly", 123.45]) {
    const c = fillChoices(jar(id)), amt = typeof how == "number" ? how : c[how], was = jar(id).bal;
    if (!amt) continue;
    const [line] = D.change((s) => putInJar(s, id, amt, jarCtx(jarsModel(s, NOW), (v) => "₪" + v)));
    await D.flushNow();
    assert.equal(jar(id).bal, +(was + amt).toFixed(2), `${jar(id).n} ${how}`);
    const j = sent.at(-1).jars.find((x) => x.id == id);
    assert.deepEqual([j.balEdit, j.balIn, j.balPut, j.balNote], [true, true, amt, "Filled by hand"]); // balIn: servers that do not know balPut record it too
    if (how == "monthly") { D.undo(line); await D.flushNow(); assert.equal(jar(id).bal, was); assert.equal(sent.at(-1).jars.find((x) => x.id == id).balPut, -amt); }
  }
  assert.equal(jar(1).bal, 4123.45);
  assert.deepEqual(putInJar(D.state.value, 99, 5, {}), []);
});

// Fills that wait for one save (no connection), their undo, and a save the server turns down
const fillStore = () => {
  const S = base(); S.accounts[0].v = 0; S.audit = []; S.jars = [{ id: 1, n: "Pay-back", p: 1, kind: "payoff", need: 4000, cap: 1000, bal: 2145, out: 2145, got: 0, ledger: 2145, moves: [] }];
  const o = { mode: "ok", sent: [], said: [], hold: null };
  o.D = createDataStore({ fetchJson: async () => structuredClone(S), connect: () => () => {}, delay: 1e6, notify: (k, x) => o.said.push(k === "saved" ? x.entries.map((e) => e.detail).join(" + ") : k),
    send: async (s) => { if (o.hold) await o.hold; if (o.mode === "fail") throw new Error("down"); if (o.mode === "stale") return { status: 409, ok: false, json: { state: { ...structuredClone(S), rev: 9 } } }; o.sent.push(structuredClone(s)); return { ok: true, status: 200, json: { rev: o.sent.length + 1, auditIds: [] } }; } });
  o.fill = async (amt) => { const [line] = o.D.change((s) => putInJar(s, 1, amt, { fm: (v) => "₪" + v }), { whenSaved: true }); await o.D.flushNow(); return line; };
  o.last = () => { const j = o.sent.at(-1).jars[0]; return [j.bal, j.balPut, j.balNote]; };
  o.online = async () => { o.mode = "ok"; o.said.length = 0; await o.D.flushNow(); o.D.end(); };
  return o;
};
test("fills and undo that wait for a connection are saved as their sum, and said only once they are saved", async () => {
  for (const [name, steps, want, said] of [
    ["two fills", async (o) => { await o.fill(500); await o.fill(300); }, [2945, 800, "Filled by hand"], ["₪500 put into Pay-back + ₪300 put into Pay-back"]],
    ["fill, undo", async (o) => { const a = await o.fill(500); o.D.undo(a); }, [2145, 0, "Filled by hand"], ["Filled jar: ₪500 put into Pay-back"]],
    ["fill, fill, undo the first", async (o) => { const a = await o.fill(500); await o.fill(300); o.D.undo(a); }, [2445, 300, "Filled by hand"], ["₪300 put into Pay-back + Filled jar: ₪500 put into Pay-back"]],
  ]) {
    const o = fillStore(); await o.D.load(); o.mode = "fail"; await steps(o);
    assert.ok(!o.said.some((x) => /put into/.test(x)), name);
    const j = o.D.state.value.jars[0]; assert.equal(j.ledger, j.bal, name); // the history adds up before the save too
    await o.online(); assert.deepEqual(o.last(), want, name); assert.deepEqual(o.said.filter((x) => x !== "clear"), said, name);
  }
  // a saved fill undone without a connection, then another fill
  const o = fillStore(); await o.D.load(); const a = await o.fill(500); o.mode = "fail"; o.D.undo(a); await o.fill(200); await o.online();
  assert.deepEqual(o.last(), [2345, -300, "Undone"]);
});
test("a fill the server turns down (newer data there) is never said to be in", async () => {
  const o = fillStore(); await o.D.load(); o.mode = "stale"; await o.fill(500);
  assert.equal(o.D.state.value.jars[0].bal, 2145); assert.deepEqual(o.said, ["stale"]);
  await o.D.flushNow(); assert.ok(!o.said.some((x) => /put into/.test(x)));
});
test("Undo pressed while the fill is being saved waits for it, and is saved too", async () => {
  const o = fillStore(); await o.D.load(); let go; o.hold = new Promise((r) => (go = r));
  const [line] = o.D.change((s) => putInJar(s, 1, 500, { fm: (v) => "₪" + v }), { whenSaved: true });
  const saving = o.D.flushNow(); while (!o.D.saving.value) await null;
  const undone = o.D.undo(line); o.hold = null; go(); await saving; await undone; await o.online();
  assert.deepEqual(o.last(), [2145, -500, "Undone"]); assert.equal(o.sent.length, 2);
});
