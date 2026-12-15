// Bank scrapers run in their own container (see /scraper). Credentials are sent per request over the private
// compose network and are never stored there.
const URL_ = process.env.SCRAPER_URL || "http://scraper:8080";

// Errors that certainly happened before the password reached the bank start with NO_LOGIN:, so they never count as a refused login
// (syncFailNotice.js failKind). A dropped connection or a timeout mid-scrape is left as it is: the login may have been tried.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH"]);
export async function scrape(company, credentials, days = 30, profile) {
  const r = await fetch(`${URL_}/scrape`, {
    method: "POST", headers: { "content-type": "application/json", "x-scraper-key": process.env.SCRAPER_KEY || "" },
    body: JSON.stringify({ company, profile, credentials, startDate: new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) }),
    signal: AbortSignal.timeout(Math.min(60, 8 + Math.ceil(days / 30) * 0.75) * 60 * 1000), // longer history = longer wait (1 year ≈ 17 min, 5 years ≈ 60 min cap)
  }).catch((e) => { throw NOT_SENT.has(e?.cause?.code) ? new Error(`NO_LOGIN: the scraper could not be reached (${e.cause.code})`) : e; });
  const j = await r.json().catch(() => ({}));
  // only a scrape that ran answers { success: false }; any other refusal (busy, bad request) came before the login
  if (!r.ok && j.success !== false) throw new Error(`NO_LOGIN: ${j.error || `scraper HTTP ${r.status}`}`);
  if (!r.ok || !j.success) throw new Error(j.error || `scraper HTTP ${r.status}`);
  return j; // { accounts: [{ accountNumber, balance, txns: [{date, description, chargedAmount, identifier, status, category}] }] }
}

// The screenshot of where the last failed login stopped (kept in the scraper's memory).
export async function lastShot(company, profile) {
  const r = await fetch(`${URL_}/assist/lastshot?company=${encodeURIComponent(company)}&profile=${encodeURIComponent(profile || "")}`, { headers: { "x-scraper-key": process.env.SCRAPER_KEY || "" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// Assisted login: the user drives the scraper's browser from the app (log in, enter the one-time code, tick "remember").
export async function assist(action, body, { raw = false } = {}) {
  const get = action === "screen" || action === "status";
  const r = await fetch(`${URL_}/assist/${action}`, {
    method: get ? "GET" : "POST", headers: { "x-scraper-key": process.env.SCRAPER_KEY || "", ...(get ? {} : { "content-type": "application/json" }) },
    body: get ? undefined : JSON.stringify(body || {}), signal: AbortSignal.timeout(action === "start" ? 90000 : 45000), // a start takes up to ~45 s (browser launch, then at most 15 s for the page): never give up on one the scraper is still finishing
  });
  if (raw) { if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status }); return Buffer.from(await r.arrayBuffer()); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `scraper HTTP ${r.status}`);
  return j;
}
