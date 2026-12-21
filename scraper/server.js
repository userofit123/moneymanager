// Read-only bank scraper service. The app sends the credentials with each request over the private compose network;
// they are used for that one login, kept only in memory, and never logged or written to disk.
//
//   POST /scrape  { company, credentials, startDate }       log in and read
//   POST /assist/start { company }                           open the bank's login page in a persistent browser profile
//   GET  /assist/screen | POST /assist/click|type|key|scroll  drive it from the app (you log in and enter the code yourself)
//   POST /assist/stop                                        close it; the profile (the bank's "remembered device") is kept
//
// Every scrape reuses the same browser profile per bank (PROFILE_DIR/<company>), so once you have verified this device
// by hand, the bank recognises it and stops asking for one-time codes. A failed login is NOT retried here.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer";
import { createScraper, CompanyTypes } from "israeli-bank-scrapers";
import { emptyReply, isBotCheck, maxApiTrouble } from "./login-errors.js";

const KEY = process.env.SCRAPER_KEY || "";
// company -> [scraper id, the login fields it needs, its login page (for "Verify login")]
const SUPPORTED = {
  hapoalim: ["hapoalim", ["userCode", "password"], "https://login.bankhapoalim.co.il/ng-portals/auth/he/"],
  leumi: ["leumi", ["username", "password"], "https://hb2.bankleumi.co.il/H/Login.html"],
  discount: ["discount", ["id", "password", "num"], "https://start.telebank.co.il/login/#/LOGIN_PAGE"],
  mercantile: ["mercantile", ["id", "password", "num"], "https://start.telebank.co.il/login/#/LOGIN_PAGE"],
  mizrahi: ["mizrahi", ["username", "password"], "https://www.mizrahi-tefahot.co.il/login/"],
  otsarHahayal: ["otsarHahayal", ["username", "password"], "https://www.ebank.ibi.co.il/"],
  union: ["union", ["username", "password"], "https://hb.unionbank.co.il/"],
  beinleumi: ["beinleumi", ["username", "password"], "https://www.fibi.co.il/"],
  massad: ["massad", ["username", "password"], "https://login.bankmassad.co.il/"],
  yahav: ["yahav", ["username", "nationalID", "password"], "https://www.bank-yahav.co.il/"],
  max: ["max", ["username", "password"], "https://www.max.co.il/login"],
  isracard: ["isracard", ["id", "card6Digits", "password"], "https://digital.isracard.co.il/personalarea/login/"],
  visaCal: ["visaCal", ["username", "password"], "https://www.cal-online.co.il/"],
  amex: ["amex", ["id", "card6Digits", "password"], "https://he.americanexpress.co.il/personalarea/login"],
};
const COMPANIES = Object.fromEntries(Object.entries(SUPPORTED).map(([k, [id]]) => [k, CompanyTypes[id]]));
const NEED = Object.fromEntries(Object.entries(SUPPORTED).map(([k, v]) => [k, v[1]]));
const LOGIN_URL = Object.fromEntries(Object.entries(SUPPORTED).map(([k, v]) => [k, v[2]]));
// "Verify login" may only stay on the bank's own websites. Extra domains are banks' known sign-in / sister sites.
const EXTRA_DOMAINS = { leumi: ["leumi.co.il"], discount: ["discountbank.co.il"], mercantile: ["discountbank.co.il"], mizrahi: ["mizrahi-tefahot.co.il"], max: ["max.co.il"], visaCal: ["cal-online.co.il", "cal.co.il"], isracard: ["isracard.co.il"], amex: ["americanexpress.co.il"], hapoalim: ["bankhapoalim.co.il"] };
const regDomain = (h) => { const p = h.split("."); return p.slice(-(h.endsWith(".co.il") ? 3 : 2)).join("."); };
function allowedHosts(company) {
  const set = new Set([regDomain(new URL(LOGIN_URL[company]).hostname), ...(EXTRA_DOMAINS[company] || [])]);
  if (process.env.TEST_LOGIN_URL) set.add(new URL(process.env.TEST_LOGIN_URL).hostname);
  const check = (host) => [...set].some((d) => host === d || host.endsWith("." + d));
  // a blob: page carries the site that made it (blob:https://bank/...): only the bank's own blobs are allowed
  return (url) => { try { const u = new URL(url); if (["about:", "data:"].includes(u.protocol)) return true; if (u.protocol === "blob:") return check(new URL(u.pathname).hostname); if (!/^https?:$/.test(u.protocol)) return false; return check(u.hostname); } catch { return false; } };
}
const PROFILE_DIR = process.env.PROFILE_DIR || "/profiles";
const DEBUG = process.env.SCRAPER_DEBUG === "1";
const UA = process.env.SCRAPER_UA || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const VIEW = { width: 1024, height: 768 };
const ASSIST_IDLE_MS = +process.env.ASSIST_IDLE_MS || 3 * 60 * 1000; // an open window asks for a picture every second; one nobody watches closes after this
// The app gives up on a start after a while (server/src/sources/scraper.js), so a start answers within this even when the bank's page is still loading:
// the window then shows the page as it loads. A start that outlived the app's wait was left open with nobody watching and refused the next test and Verify login (MM-38).
const ASSIST_SHOW_MS = +process.env.ASSIST_SHOW_MS || 15000;
const ASSIST_GONE_MS = +process.env.ASSIST_GONE_MS || 20000; // a window that asked for no picture this long has no one watching it (the app uses the same rule)

const SHOT_DIR = process.env.SHOT_DIR || path.join(process.env.PROFILE_DIR || "/profiles", "_failed-logins"); // the last failed login of each bank is also kept here as a picture (one file per bank, replaced by the next failure)
const shotFile = (name) => path.join(SHOT_DIR, name.replace(/[^A-Za-z0-9_~-]/g, "_") + ".jpg");
// Every picture of a failed attempt is kept in its own folder (company_date-time/001_host-path.jpg), the newest 15 attempts of each bank.
function saveAttempt(name, frames, netLog) {
  const safe = name.replace(/[^A-Za-z0-9_~-]/g, "_"), stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19), dir = path.join(SHOT_DIR, `${safe}_${stamp}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  frames.forEach((f, i) => fs.writeFileSync(path.join(dir, `${String(i + 1).padStart(3, "0")}_${new Date(f.at).toISOString().slice(11, 19).replace(/:/g, "-")}_${f.url.replace(/[^A-Za-z0-9.-]+/g, "_").slice(0, 50)}.jpg`), f.buf, { mode: 0o600 }));
  if (netLog && netLog.length) fs.writeFileSync(path.join(dir, "network.txt"), [...new Set(netLog)].join("\n"), { mode: 0o600 }); // every request and error the page produced
  const old = fs.readdirSync(SHOT_DIR).filter((d) => d.startsWith(safe + "_") && fs.statSync(path.join(SHOT_DIR, d)).isDirectory()).sort().slice(0, -15);
  old.forEach((d) => fs.rmSync(path.join(SHOT_DIR, d), { recursive: true, force: true }));
}
const LASTSHOT = new Map(); // profile -> { at, url, buf }: where the last failed login stopped (memory only, replaced on the next failure)
// A bank's bot protection needs a moment of page activity before it trusts a data request: let the page finish loading and move the mouse a little, as a person would.
async function settle(p) {
  try { await p.waitForNetworkIdle({ idleTime: 800, timeout: 8000 }); } catch { /* a busy page is fine */ }
  try { for (let i = 0; i < 3; i++) { await p.mouse.move(120 + Math.random() * 600, 100 + Math.random() * 400, { steps: 6 }); await new Promise((r) => setTimeout(r, 250 + Math.random() * 300)); } } catch { /* page navigated away */ }
}
let busy = false;       // a scrape is running
let assist = null;      // { company, browser, page, ok, timer, seen }
let assistStarting = false; // a verification window is opening: a second start is refused, so no browser is left behind
let assistCancel = false;   // a stop came while the window was still opening: it closes as soon as it is open

// The message shown to the user: the library's stack trace is cut off (it filled the 200 characters the message used to be limited to, so the network notes after it were lost).
const scrub = (msg, creds) => Object.values(creds || {}).reduce((m, v) => (v && String(v).length >= 3 ? m.split(String(v)).join("***") : m), String(msg).split(/\n\s+at /)[0].replace(/\s*\n\s*/g, " ")).slice(0, 700);

const ARGS = [
  "--no-sandbox", "--disable-dev-shm-usage", "--disable-blink-features=AutomationControlled", `--window-size=${VIEW.width},${VIEW.height}`, "--lang=he-IL,he,en-US",
  // no background phone-home from the browser (updates, sync, metrics, safe-browsing pings)
  "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-pings", "--metrics-recording-only",
  "--disable-features=OptimizationHints,Translate,MediaRouter,InterestFeedContentSuggestions",
  // strict mode: the browser may only go out through the allowlist proxy
  ...(process.env.SCRAPER_PROXY ? [`--proxy-server=${process.env.SCRAPER_PROXY}`] : []),
];

// Same browser, same profile, same look every time: the bank recognises it as the device you verified.
// profile = the connection id ("max", "max~2"): two logins at one company each keep their own remembered device
const profName = (company, profile) => (/^[a-z][A-Za-z0-9]*(~\d{1,3})?$/.test(profile || "") && String(profile).split("~")[0] === company ? String(profile).replace("~", "_") : company);
async function launch(company, profile) {
  const dir = path.join(PROFILE_DIR, profName(company, profile));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return puppeteer.launch({ headless: true, userDataDir: dir, args: ARGS, ignoreDefaultArgs: ["--enable-automation"], executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined });
}
// The browser's languages as a plain list: Chrome adds the ";q=" weights itself. Weights in this list came out doubled
// ("he;q=0.9;q=0.9") in the Accept-Language header and inside navigator.languages, which no real browser sends and which bot checks read (MM-42).
const LANGS = "he-IL,he,en-US,en";
const TZ = process.env.SCRAPER_TZ || process.env.TZ || "Asia/Jerusalem";
async function look(page) {
  // The fixed user agent says "Linux". That matches the Docker browser, but on Windows or macOS it contradicts the real browser (platform, fonts, client hints),
  // which bank bot protection notices: sign-in works and the later data request is refused ("Failed to fetch"). Off Linux, use the browser's own, honest string.
  let ua = UA;
  // the browser's own version, so the string, the client hints and the real engine agree (a fixed old version next to a newer engine is something bot protection reads)
  if (!process.env.SCRAPER_UA) { try { ua = (await page.browser().userAgent()).replace("HeadlessChrome", "Chrome"); } catch { /* keep the fixed one */ } }
  await page.setUserAgent(ua);
  // The browser's client hints (sec-ch-ua) still say "HeadlessChrome" after the user agent string is changed. Banks read them, so give them the same story as the string.
  try {
    const major = (/Chrome\/(\d+)/.exec(ua) || [])[1] || "124", full = (/Chrome\/([\d.]+)/.exec(ua) || [])[1] || major + ".0.0.0";
    const win = /Windows/.test(ua), mac = /Mac OS X/.test(ua);
    const brands = [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, { brand: "Not.A/Brand", version: "99" }];
    const cdp = await page.createCDPSession();
    await cdp.send("Network.setUserAgentOverride", {
      userAgent: ua, acceptLanguage: LANGS, platform: win ? "Win32" : mac ? "MacIntel" : "Linux x86_64",
      userAgentMetadata: { brands, fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === "Not.A/Brand" ? "99.0.0.0" : full })), fullVersion: full, platform: win ? "Windows" : mac ? "macOS" : "Linux", platformVersion: win ? "10.0.0" : mac ? "14.0.0" : "6.5.0", architecture: "x86", model: "", mobile: false, bitness: "64", wow64: false },
    });
  // israeli-bank-scrapers calls page.setUserAgent(...) again at login (Isracard, American Express) with no client hints, which turns them back into "HeadlessChrome". Keep ours.
    const meta = { brands, fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === "Not.A/Brand" ? "99.0.0.0" : full })), fullVersion: full, platform: win ? "Windows" : mac ? "macOS" : "Linux", platformVersion: win ? "10.0.0" : mac ? "13.0.0" : "6.0.0", architecture: "x86", model: "", mobile: false, bitness: "64", wow64: false };
    const orig = page.setUserAgent.bind(page);
    page.setUserAgent = (u, m) => orig(typeof u === "string" ? u.replace("HeadlessChrome", "Chrome") : u, m || meta);
  } catch { /* the plain user agent above still applies */ }
  // the clock of an Israeli browser: a bank in Israel reads a browser that says Hebrew but keeps UTC time as a robot
  try { await page.emulateTimezone(TZ); } catch { /* an unknown zone keeps the system one */ }
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    if (!window.chrome) window.chrome = { runtime: {}, app: {}, csi() {}, loadTimes() {} }; // a headless browser has no window.chrome, a real one does
  });
}

// The library cannot enter one-time codes for Hapoalim, Max or Isracard. If the page it is stuck on asks for one,
// say so clearly (instead of a bare timeout) so the app stops retrying and the bank stops texting you.
const OTP_RE = /(ה?קוד|את\s*ה?קוד)\s*ה?(חד[\s-]?פעמי|אימות|זיהוי|אבטחה|סודי)|הקוד\s*נשלח|נשלח\s*(אליך\s*)?(קוד|sms|הודעה)|one[\s-]?time\s*(code|password|passcode)|verification\s*code|security\s*code|sms\s*code|enter\s*the\s*code/i;
async function asksForCode(page) {
  try {
    return await page.evaluate((src) => {
      const re = new RegExp(src[0], src[1]);
      return !!document.querySelector('input[autocomplete="one-time-code"],input[name*="otp" i],input[id*="otp" i]') || re.test((document.body && document.body.innerText) || "");
    }, [OTP_RE.source, OTP_RE.flags]);
  } catch { return false; }
}

// What the browser could not load, for the error message: the bare "Failed to fetch" says nothing about which request was refused. Only the host and path are kept (no query, which can hold tokens).
const shortUrl = (u) => { try { const x = new URL(u); return x.host + x.pathname.slice(0, 60); } catch { return String(u).slice(0, 60); } };
// The bank's own data requests (Isracard and American Express send everything through ProxyRequestHandler.ashx?reqName=...) are followed from start to end:
// a "Failed to fetch" is a request that never got an answer, and this says which one and why. Those lines are kept apart (log.key) and shown first.
const apiName = (u) => { try { const x = new URL(u); return /ProxyRequestHandler|\/services\//i.test(x.pathname) ? (x.searchParams.get("reqName") || x.pathname.split("/").pop()) : null; } catch { return null; } };
function watchNet(p, log) {
  log.key = log.key || [];
  const key = (t) => { log.key.push(t); log.push(t); };
  p.on("request", (r) => { const n = apiName(r.url()); if (n) key(`sent ${n}`); });
  p.on("requestfailed", (r) => { const t = r.failure() && r.failure().errorText, n = apiName(r.url()); if (n) key(`${n} failed: ${t || "no answer"}`); else if (t && !/ERR_ABORTED/.test(t)) log.push(`${shortUrl(r.url())} ${t}`); });
  p.on("console", (m) => { if (m.type() === "error") { const t = String(m.text()).replace(/\s+/g, " ").slice(0, 160); if (/Content Security Policy|CORS|Refused to|blocked/i.test(t)) key("page: " + t); else if (!/favicon|Failed to load resource/i.test(t)) log.push("page: " + t.slice(0, 110)); } });
  p.on("pageerror", (e) => log.push("page error: " + String(e.message).slice(0, 110)));
  p.on("framenavigated", (f) => { try { if (f === p.mainFrame()) key(`page went to ${shortUrl(f.url())}`); } catch { /* closed */ } });
  p.on("response", (r) => { const n = apiName(r.url()); if (n) key(`${n} answered HTTP ${r.status()}`); else if (r.status() >= 400 && ["xhr", "fetch", "document"].includes(r.request().resourceType())) log.push(`${shortUrl(r.url())} HTTP ${r.status()}`); });
}
const netNote = (log, page) => { const k = [...new Set(log.key || [])].slice(-8), u = [...new Set(log.filter((x) => !(log.key || []).includes(x)))].slice(-3); let where = ""; try { if (page) where = shortUrl(page.url()); } catch { /* closed */ } const all = [...k, ...u]; return (all.length ? " · " + all.join("; ") : "") + (where ? " · stopped on: " + where : ""); };

// A profile that is still signed in to American Express (an earlier login, or "Verify login") makes the bank send the login page straight on to the signed-in site.
// The library then posts its first request (ValidateIdData) from a page that has moved to another address, and it fails as "Failed to fetch".
// So when the login page does not stay on the login page, the sign-in is dropped (first only the cookies that end with the browser, then, if needed, the cookies of the signed-in site) and the login page is loaded again.
const CARD_SITES = new Set(["amex"]);
async function freshLogin(p, company, go, args, res, net) {
  if (!CARD_SITES.has(company) || !/\/login/i.test(String(args[0]))) return res;
  const onLogin = () => { try { return /\/login/i.test(p.url()); } catch { return true; } };
  if (onLogin()) return res;
  const host = EXTRA_DOMAINS[company] || [];
  const cdp = await p.createCDPSession();
  // Only the sign-in is dropped: the cookies that end with the browser, then the cookies of the signed-in site (web.*). The cookies that make the bank's bot protection trust this browser stay.
  for (const all of [false, true]) {
    try {
      const { cookies } = await cdp.send("Network.getAllCookies");
      const mine = cookies.filter((c) => host.some((h) => String(c.domain).replace(/^\./, "").endsWith(h)) && (c.session || (all && /^web\./i.test(String(c.domain).replace(/^\./, "")))));
      for (const c of mine) await cdp.send("Network.deleteCookies", { name: c.name, domain: c.domain, path: c.path });
      net.push(`login page went to ${shortUrl(p.url())}: dropped ${mine.length} ${all ? "sign-in " : "session "}cookies (${mine.map((c) => c.name).slice(0, 12).join(", ")}) and tried again`);
      res = await go(...args); await settle(p);
      if (onLogin()) break;
    } catch (e) { net.push("could not reset the sign-in: " + String(e.message).slice(0, 80)); break; }
  }
  try { await cdp.detach(); } catch { /* closed */ }
  return res;
}

// An empty reply to the very first request (ValidateIdData) means the bank's bot protection had not let the page through yet and the password
// was not sent (login-errors.js): wait a little and try once more in a fresh browser before giving up.
// Error messages start with NO_LOGIN: (the password never reached the bank) or AFTER_LOGIN: (the bank had accepted the login) when that is
// certain, so the app does not count them as refused logins (server/src/syncFailNotice.js failKind). Anything else may be a refused login.
async function scrape(company, credentials, startDate, profile) {
  try { return await scrapeOnce(company, credentials, startDate, profile); }
  catch (e) {
    if (!emptyReply(e)) throw e;
    await new Promise((r) => setTimeout(r, 20000));
    try { return await scrapeOnce(company, credentials, startDate, profile); }
    catch (e2) { if (emptyReply(e2)) e2.message = "NO_LOGIN: " + e2.message; throw e2; }
  }
}
async function scrapeOnce(company, credentials, startDate, profile) {
  if (assist && Date.now() - assist.seen < ASSIST_GONE_MS) throw new Error("A verification window is open. Finish or cancel it first.");
  await assistStop(); // a window nobody is watching (the app restarted, or gave up on it) does not hold up a test or a sync
  let page = null, browser = null, snap = null, snapTimer = null, loggedIn = false, botCheck = false;
  const frames = []; // every picture taken during this attempt, written to disk only if it fails
  const net = [];
  // The library closes its page when a step fails, so a screenshot taken in the catch below can come back empty. Keep the latest picture of the page while it runs.
  const grab = async (p) => { try { if (p && !p.isClosed()) snap = { at: Date.now(), url: shortUrl(p.url()), buf: await p.screenshot({ type: "jpeg", quality: 60 }) }; frames.push(snap); if (frames.length > 400) frames.splice(1, 1); } catch { /* page busy or closing */ } };
  try {
    browser = await launch(company, profile);
    const s = createScraper({
      companyId: COMPANIES[company], startDate: new Date(startDate), combineInstallments: false, showBrowser: false,
      timeout: 120000, defaultTimeout: 90000, navigationRetryCount: 3, skipCloseBrowser: true, verbose: false, browser,
      viewportSize: { ...VIEW },
      preparePage: async (p) => { page = p; clearInterval(snapTimer); snapTimer = setInterval(() => grab(p), 1500); p.on("framenavigated", (f) => { if (f === p.mainFrame() && isBotCheck(f.url())) botCheck = true; setTimeout(() => grab(p), 700); }); watchNet(p, net); await look(p); const go = p.goto.bind(p); p.goto = async (...a) => { let r = await go(...a); await settle(p); r = await freshLogin(p, company, go, a, r, net); return r; }; },
    });
    s.onProgress((_, p) => { if (p && p.type === "LOGIN_SUCCESS") loggedIn = true; }); // the bank accepted the login: what fails after it is not a refused login
    const r = await s.scrape(credentials);
    if (!r.success) throw new Error(`${r.errorType || "error"}: ${r.errorMessage || "login failed"}${netNote(net, page)}`);
    return { success: true, accounts: r.accounts };
  } catch (e) {
    if (page && (await asksForCode(page))) {
      clearInterval(snapTimer);
      if (DEBUG) { try { await page.screenshot({ path: `/debug/${company}.png` }); } catch {} }
      throw new Error("OTP_REQUIRED: the bank asked for a one-time code. Use \"Verify login\" once so the bank remembers this app");
    }
    // where it got stuck (a captcha, a notice, a changed page): kept in memory so the app can show it, never written to disk
    clearInterval(snapTimer);
    await grab(page);
    if (snap) { LASTSHOT.set(profName(company, profile), snap); try { fs.mkdirSync(SHOT_DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(shotFile(profName(company, profile)), snap.buf, { mode: 0o600 }); saveAttempt(profName(company, profile), frames, net); } catch { /* the in-memory copy still works */ } }
    // opt-in diagnostics: the same screenshot saved to /debug
    if (DEBUG && page) { try { await page.screenshot({ path: `/debug/${company}.png` }); console.log(`debug screenshot: /debug/${company}.png (${page.url().split("?")[0]})`); } catch {} }
    if (e && e.message && net.length && !/ · stopped on:/.test(e.message)) e.message += netNote(net, page);
    if (loggedIn && e && e.message) e.message = "AFTER_LOGIN: " + e.message;
    // the bank's bot protection showed its "not a robot" page before the login form: the password was never sent, so this is not a refused login
    else if (botCheck && e) e.message = "NO_LOGIN: BOT_CHECK: the bank's website asked to prove this is not a robot before the login page opened · " + (e.message || "");
    else if (e && maxApiTrouble(e.message)) e.message = "NO_LOGIN: " + e.message; // Max's login service refused the request itself: the password was not judged
    throw e;
  } finally {
    clearInterval(snapTimer);
    try { if (browser) await browser.close(); } catch {} // closing writes the profile
  }
}

// ---------- assisted login ----------
async function assistStop() {
  if (!assist) return;
  const a = assist; assist = null; clearTimeout(a.timer);
  try { await a.browser.close(); } catch {}
}
async function assistStart(company, profile) {
  if (busy) throw new Error("A scrape is running");
  if (assistStarting) throw new Error("A verification window is opening");
  assistStarting = true; assistCancel = false;
  let browser = null;
  try {
    await assistStop();
    browser = await launch(company, profile);
    // one tab, in front: a tab the profile brings back from last time is closed, so it never takes the focus ("Type my password" needs it)
    const [page, ...rest] = (await browser.pages()).length ? await browser.pages() : [await browser.newPage()];
    for (const p of rest) { try { await p.close(); } catch {} }
    await page.bringToFront();
    await look(page); await page.setViewport({ ...VIEW });
    const url = process.env.TEST_LOGIN_URL || LOGIN_URL[company];
    // block any page load in this tab that leaves the bank's domains, and close pop-up windows to other sites (also one that opens
    // blank and then goes elsewhere). Frames the bank's page loads itself (a captcha such as Google's or hCaptcha, like images and
    // scripts) are the bank's own choice and load, or the page shows a broken block; saved passwords are never typed into them ("secret").
    const ok = allowedHosts(company);
    await page.setRequestInterception(true);
    page.on("request", (rq) => { if (rq.isNavigationRequest() && !rq.frame()?.parentFrame() && !ok(rq.url())) rq.abort("blockedbyclient").catch(() => {}); else rq.continue().catch(() => {}); });
    const shut = async (t) => { try { if (t.type() === "page" && t !== page.target() && !ok(t.url() || "x:")) { const p = await t.page(); if (p) await p.close(); } } catch {} };
    browser.on("targetcreated", shut); browser.on("targetchanged", shut);
    assist = { company, browser, page, ok, timer: setTimeout(assistStop, ASSIST_IDLE_MS), seen: Date.now() };
    // wait for the bank's page itself, not the frames inside it: goto also waits for every frame, so a slow captcha from another site held the window for up to a minute
    const shown = new Promise((r) => page.once("domcontentloaded", r));
    const nav = page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    await Promise.race([shown, nav, new Promise((r) => setTimeout(r, ASSIST_SHOW_MS))]);
    if (assistCancel) { await assistStop(); throw new Error("The verification was cancelled"); }
    assist.seen = Date.now();
    return { width: VIEW.width, height: VIEW.height };
  } catch (e) {
    if (browser && assist?.browser !== browser) { try { await browser.close(); } catch {} } // it failed before the window was kept: no browser stays behind
    throw e;
  } finally { assistStarting = false; }
}
const touch = () => { if (assist) { assist.seen = Date.now(); clearTimeout(assist.timer); assist.timer = setTimeout(assistStop, ASSIST_IDLE_MS); } };
const KEYS = new Set(["Enter", "Tab", "Backspace", "Escape", "ArrowDown", "ArrowUp", "Space"]);

async function readBody(req, max = 20000) {
  let body = "";
  for await (const c of req) { body += c; if (body.length > max) throw Object.assign(new Error("too large"), { code: 413 }); }
  return body ? JSON.parse(body) : {};
}

http.createServer(async (req, res) => {
  const send = (code, body, type) => { res.writeHead(code, { "content-type": type || "application/json", "cache-control": "no-store" }); res.end(type ? body : JSON.stringify(body)); };
  const route = req.url.split("?")[0];
  if (req.method === "GET" && route === "/healthz") return send(200, { ok: true });
  if (!KEY || req.headers["x-scraper-key"] !== KEY) return send(401, { error: "unauthorized" });
  try {
    if (route.startsWith("/assist/")) {
      const act = route.slice(8);
      if (req.method === "GET" && act === "status") {
        const u = assist ? new URL(assist.page.url() || "about:blank", "about:blank") : null;
        return send(200, { active: !!assist, company: assist?.company || null, host: u?.hostname || "", path: u?.pathname || "" });
      }
      if (req.method === "GET" && act === "lastshot") {
        const q = new URL(req.url, "http://x").searchParams, c = q.get("company") || "", sh = LASTSHOT.get(profName(c, q.get("profile") || ""));
        let buf = sh && sh.buf; if (!buf) { try { buf = fs.readFileSync(shotFile(profName(c, q.get("profile") || ""))); } catch { /* none saved */ } }
        if (!buf) return send(404, { error: "no failed login to show" });
        return send(200, buf, "image/jpeg");
      }
      if (req.method === "GET" && act === "screen") {
        if (!assist) return send(409, { error: "no verification window is open" });
        touch();
        const a = assist;
        try { return send(200, await a.page.screenshot({ type: "jpeg", quality: 60 }), "image/jpeg"); }
        catch (e) {
          if (a.page.isClosed() || !a.browser.connected) { if (assist === a) await assistStop(); return send(409, { error: "no verification window is open" }); } // the browser died: the window is gone, so a scrape or a new window is not held up
          throw e;
        }
      }
      if (req.method !== "POST") return send(404, { error: "not found" });
      const b = await readBody(req);
      if (act === "start") { if (!COMPANIES[b.company]) return send(400, { error: "unknown company" }); return send(200, { ok: true, ...(await assistStart(b.company, b.profile)) }); }
      if (act === "stop") { if (assistStarting) assistCancel = true; await assistStop(); return send(200, { ok: true }); }
      if (act === "forget") { // wipe the remembered device for a bank (used when its credentials are removed)
        if (!COMPANIES[b.company]) return send(400, { error: "unknown company" });
        if (busy || assist) return send(409, { error: "busy" });
        fs.rmSync(path.join(PROFILE_DIR, profName(b.company, b.profile)), { recursive: true, force: true });
        return send(200, { ok: true });
      }
      if (!assist) return send(409, { error: "no verification window is open" });
      touch();
      if (act === "click") { await assist.page.mouse.click(Math.round(+b.x), Math.round(+b.y)); return send(200, { ok: true }); }
      if (act === "type") { await assist.page.keyboard.type(String(b.text || "").slice(0, 200), { delay: 25 }); return send(200, { ok: true }); }
      if (act === "secret") { // a saved password: put straight into the focused field of the bank's own page, never into a box from another site (a captcha)
        const text = String(b.text || "").slice(0, 200);
        for (const f of assist.page.frames()) {
          if (!/^https?:/.test(f.url()) || !assist.ok(f.url())) continue; // other sites' frames are never looked into
          // the check and the insert run as one step inside the page, so the focus cannot move in between
          try {
            if (await f.evaluate((t) => {
              if (!document.hasFocus()) return false;
              let el = document.activeElement;
              while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; // open shadow roots only; a closed one stops at its host
              const field = (el?.tagName === "INPUT" && !["checkbox", "radio", "file", "hidden"].includes(el.type)) || el?.tagName === "TEXTAREA" || (el?.isContentEditable && !["IFRAME", "OBJECT", "EMBED", "FRAME"].includes(el.tagName));
              if (!field) return false;
              if (!document.execCommand("insertText", false, t)) {
                if (el.isContentEditable) el.append(t); else if (el.selectionStart == null) el.value += t; else el.setRangeText(t, el.selectionStart, el.selectionEnd, "end"); // email/number fields have no selection
                el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
              }
              return true;
            }, text)) return send(200, { ok: true });
          } catch { /* a frame that is going away */ }
        }
        return send(409, { error: "Click a field on the bank's own page first." });
      }
      if (act === "key") { if (!KEYS.has(b.key)) return send(400, { error: "key not allowed" }); await assist.page.keyboard.press(b.key); return send(200, { ok: true }); }
      if (act === "scroll") { // the wheel turns where the pointer is (or mid-page for the arrow buttons): a page that scrolls inside a box only scrolls when the wheel is over it
        const x = b.x == null ? VIEW.width / 2 : +b.x || 0, y = b.y == null ? VIEW.height / 2 : +b.y || 0;
        await assist.page.mouse.move(Math.round(x), Math.round(y));
        await assist.page.mouse.wheel({ deltaY: Math.max(-1500, Math.min(1500, +b.dy || 0)) }); return send(200, { ok: true });
      }
      return send(404, { error: "not found" });
    }
    if (req.method !== "POST" || route !== "/scrape") return send(404, { error: "not found" });
    if (busy) return send(429, { error: "another scrape is running" });
    const j = await readBody(req);
    const credentials = j.credentials;
    try {
      if (!COMPANIES[j.company]) return send(400, { error: "unknown company" });
      if (!NEED[j.company].every((k) => typeof credentials?.[k] === "string" && credentials[k])) return send(400, { error: "missing credentials" });
      busy = true;
      send(200, await scrape(j.company, credentials, j.startDate, j.profile));
    } catch (e) {
      const msg = scrub(e && e.message, credentials);
      console.error(`${j.company} login or reading failed: ${msg}`); // the step it stopped at and the bank's own requests, so the container log shows why (credentials are already removed)
      send(500, { success: false, error: msg });
    }
    finally { busy = false; }
  } catch (e) { send(e && e.code === 413 ? 413 : 500, { error: String(e && e.message).slice(0, 200) }); }
}).listen(+process.env.PORT || 8080, process.env.HOST || undefined, () => console.log("scraper ready"));
// Started by the desktop app, the scraper stops when that app is gone (also when it was force-quit), instead of staying behind for ever
if (process.env.PARENT_PID) {
  const parent = +process.env.PARENT_PID;
  setInterval(() => { try { process.kill(parent, 0); } catch (e) { if (e.code === "ESRCH") process.exit(0); } }, 5000).unref();
}
