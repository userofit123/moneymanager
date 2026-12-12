// Which failed logins are retried and marked NO_LOGIN: only an empty reply to ValidateIdData, the request sent before the password.
import test from "node:test";
import assert from "node:assert/strict";
import { emptyReply } from "../login-errors.js";

// the shape israeli-bank-scrapers 6.12.2 gives (lib/helpers/fetch.js), after server.js has added its network summary
const failed = (req) => new Error(`GENERAL_ERROR: fetchPostWithinPage parse error: Unexpected end of JSON input\nSyntaxError: Unexpected end of JSON input\n    at JSON.parse (<anonymous>), url: https://x/services/ProxyRequestHandler.ashx?reqName=${req}, data: {"id":"***"}, extraHeaders: {}, result:  · sent ValidateIdData; ValidateIdData answered HTTP 200; sent performLogonI; performLogonI answered HTTP 200 · stopped on: x/personalarea/Login`);

test("an empty reply to ValidateIdData is a bank that was not reached yet", () => {
  assert.equal(emptyReply(failed("ValidateIdData")), true);
});

test("an empty reply to the password request is not, even though the summary names ValidateIdData", () => {
  assert.equal(emptyReply(failed("performLogonI")), false);
  assert.equal(emptyReply(new Error("fetchPostWithinPage parse error: Unexpected end of JSON input, url: https://x/services/ProxyRequestHandler.ashx?reqName=performLogonI · ValidateIdData answered HTTP 200")), false);
  assert.equal(emptyReply(new Error("GENERAL_ERROR: fetchPostWithinPage parse error: x, url: https://x/services/ProxyRequestHandler.ashx?reqName=ValidateIdDataX, data: {}")), false);
});

test("other failures that mention ValidateIdData are not", () => {
  assert.equal(emptyReply(new Error("TIMEOUT: timed out · sent ValidateIdData; ValidateIdData failed: net::ERR_FAILED")), false);
  assert.equal(emptyReply(new Error("INVALID_PASSWORD: login failed · ValidateIdData answered HTTP 200")), false);
  assert.equal(emptyReply(null), false);
  assert.equal(emptyReply(undefined), false);
});
