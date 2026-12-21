// The kind of problem behind a failed sync, from the bank's raw error, so the app can say it in plain words.
// The server picks the same kinds for its alert (server/src/syncFailNotice.js).
// The scraper sends "<errorType>: <details>" (israeli-bank-scrapers errorType values).
// otp: the bank asked for a one-time code · login: the bank did not accept the login · bank: a new password or a blocked account, done on the bank's site
// bot: the bank's site showed its "not a robot" check before the login form (NO_LOGIN: BOT_CHECK:), so only Verify login gets past it
// site: certainly not a login attempt (NO_LOGIN: the password never reached the bank, AFTER_LOGIN: the bank had accepted it, Wise without HTTP 401/403)
// unsure: the login broke off, by the bank's site or a wrong password; it counts toward the lock · "": the app's own plain sentence, shown as it is
export function failKind(msg) {
  const m = String(msg || "");
  if (!m) return "";
  if (/^(OTP_REQUIRED|TWO_FACTOR_RETRIEVER_MISSING)\b/.test(m)) return "otp";
  if (/^INVALID_PASSWORD\b/.test(m) || /^Wise .*HTTP 40[13]\b/.test(m)) return "login";
  if (/^(CHANGE_PASSWORD|ACCOUNT_BLOCKED)\b/.test(m)) return "bank";
  if (/^NO_LOGIN: BOT_CHECK:/.test(m)) return "bot";
  if (/^(NO_LOGIN|AFTER_LOGIN):/.test(m) || /^Wise\b/.test(m)) return "site";
  if (/^[A-Z][A-Z_]+:|net::|HTTP \d{3}|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|timed? ?out|aborted|socket|scraper/i.test(m)) return "unsure";
  return "";
}
