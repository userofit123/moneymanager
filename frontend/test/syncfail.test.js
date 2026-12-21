import test from "node:test";
import assert from "node:assert/strict";
import { failKind } from "../src/lib/syncFail.js";

test("a bank's raw error becomes one plain kind; the app's own sentences stay as they are", () => {
  // the login broke off: a wrong password can look like this too, so it counts toward the lock
  assert.equal(failKind("GENERIC: unknown error during login - page went to example.test/Login; net::ERR_FAILED"), "unsure");
  assert.equal(failKind("TIMEOUT: timed out"), "unsure");
  assert.equal(failKind("GENERAL_ERROR: unknown page after the login form"), "unsure");
  assert.equal(failKind("fetch failed"), "unsure");
  // certainly not a login attempt
  assert.equal(failKind("NO_LOGIN: another scrape is running"), "site");
  // the bank's robot check came before the login form
  assert.equal(failKind("NO_LOGIN: BOT_CHECK: the bank's website asked to prove this is not a robot · GENERIC: Waiting for selector failed"), "bot");
  assert.equal(failKind("NO_LOGIN: scraper HTTP 502"), "site");
  assert.equal(failKind("AFTER_LOGIN: TIMEOUT: the transactions page did not load"), "site");
  assert.equal(failKind("Wise /v2/profiles: fetch failed"), "site");
  assert.equal(failKind("Wise /v2/profiles: HTTP 500"), "site");
  assert.equal(failKind("INVALID_PASSWORD: login failed"), "login");
  assert.equal(failKind("Wise /v2/profiles: HTTP 401"), "login");
  assert.equal(failKind("CHANGE_PASSWORD: x"), "bank");
  assert.equal(failKind("ACCOUNT_BLOCKED: x"), "bank");
  assert.equal(failKind("OTP_REQUIRED: the bank asked for a one-time code"), "otp");
  assert.equal(failKind("Locked after failed attempts. Unlock it first."), "");
  assert.equal(failKind(""), "");
});
