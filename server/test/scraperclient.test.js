// What the app makes of the scraper's answers: only a scrape that ran can be a refused login; everything before it starts with NO_LOGIN:,
// and a failure after the bank returned the data starts with AFTER_LOGIN:. Neither counts toward the lock (syncFailNotice.js failKind).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { reset, q } from "./helpers.js";
const { scrape } = await import("../src/sources/scraper.js");
const { saveCreds } = await import("../src/connections.js");
const { syncSource } = await import("../src/sync.js");

let reply;
// connection: close, so fetch keeps no socket open and the last test meets a closed port, not a dropped connection
const srv = http.createServer((req, res) => {
  req.resume(); req.on("end", () => { const [code, body] = reply(); res.writeHead(code, { "content-type": "application/json", connection: "close" }); res.end(JSON.stringify(body)); });
});
await new Promise((r) => srv.listen(18099, "127.0.0.1", r));
test.after(() => srv.listening && srv.close());
const creds = { username: "made-up", password: "made-up-123" };

test("busy and refused-before-login answers start with NO_LOGIN:", async () => {
  reply = () => [429, { error: "another scrape is running" }];
  await assert.rejects(scrape("max", creds), { message: "NO_LOGIN: another scrape is running" });
  reply = () => [400, { error: "missing credentials" }];
  await assert.rejects(scrape("max", creds), { message: "NO_LOGIN: missing credentials" });
});

test("a scrape that ran and failed keeps its own error, so it can count as a refused login", async () => {
  reply = () => [500, { success: false, error: "GENERAL_ERROR: x" }];
  await assert.rejects(scrape("max", creds), { message: "GENERAL_ERROR: x" });
  reply = () => [500, { error: "boom" }]; // no success:false: the scrape never ran
  await assert.rejects(scrape("max", creds), { message: "NO_LOGIN: boom" });
});

test("a failure after the bank returned the data is saved with AFTER_LOGIN:", async () => {
  await reset();
  await saveCreds("max", creds);
  reply = () => [200, { success: true, accounts: [{ accountNumber: "1234", balance: 10, txns: "not a list" }] }];
  const r = await syncSource("max");
  assert.equal(r.ok, false);
  assert.match(r.error, /^AFTER_LOGIN: /);
  assert.match((await q("SELECT message FROM sync_runs WHERE source='max' ORDER BY id DESC LIMIT 1")).rows[0].message, /^AFTER_LOGIN: /);
  assert.equal(r.locked, false);
});

test("a scraper that cannot be reached starts with NO_LOGIN:", async () => {
  await new Promise((r) => srv.close(r));
  await assert.rejects(scrape("max", creds), { message: "NO_LOGIN: the scraper could not be reached (ECONNREFUSED)" });
});
