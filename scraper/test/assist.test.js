// Mechanism test against a fake bank that behaves like Hapoalim: password first, then a one-time code,
// but only when it does not recognise the device. Proves the remembered-device profile survives between sessions.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execSync } from "node:child_process";

const CHROME = process.env.PUPPETEER_EXECUTABLE_PATH || "/opt/pw-browsers/chromium";
const skip = fs.existsSync(CHROME) ? false : "no chromium available";
let bank, other, otherHits = [], anomaly = false, slow = null, boxPage = null, bankTyped = [], scraper, profiles, base = "http://127.0.0.1:18111";

const page = (body) => `<!doctype html><meta charset=utf-8><body style="margin:0;font:16px sans-serif">${body}`;
before(async () => {
  if (skip) return;
  bank = http.createServer((req, res) => {
    const trusted = /trusted=1/.test(req.headers.cookie || "");
    const html = (b, h = {}) => { res.writeHead(200, { "content-type": "text/html", ...h }); res.end(page(b)); };
    const go = (to, h = {}) => { res.writeHead(302, { location: to, ...h }); res.end(); };
    // a bot-check page like Max's "anomaly detected": a fixed bar on top, the page scrolls inside a box, the captcha is a frame from another site
    if (req.url === "/login" && req.method === "GET" && anomaly) return html(`<div style="position:fixed;top:0;left:0;right:0;height:80px;background:#eee">Anomaly detected <a href="http://localhost:18113/away" style="position:absolute;left:300px;top:10px;width:100px;height:40px;display:block">away</a></div><div style="position:absolute;top:80px;bottom:0;left:0;right:0;overflow:auto" onscroll="if (this.scrollTop > 200) history.replaceState(null, '', '/scrolled')"><div style="height:3000px;padding-top:900px"><iframe src="http://localhost:18113/captcha" style="width:300px;height:80px"></iframe></div></div>`);
    // a login page with a box from another site (like a captcha) that has a text field of its own: whatever each field holds is reported to its own site.
    // The box is a plain frame, a frame inside a closed shadow root, or an <object>.
    const box = 'style="position:absolute;left:20px;top:100px;width:300px;height:80px;border:0"';
    const boxes = {
      frame: `<iframe src="http://localhost:18113/box" ${box}></iframe>`,
      shadow: `<div id=host ${box}></div><script>const r = host.attachShadow({ mode: "closed" }); r.innerHTML = '<iframe src="http://localhost:18113/box" style="width:300px;height:80px;border:0"></iframe>';</script>`,
      object: `<object data="http://localhost:18113/box" type="text/html" ${box}></object>`,
    };
    if (req.url === "/login" && req.method === "GET" && slow) return slow.push(res); // a bank page that does not answer (held until the test lets it go)
    if (req.url === "/login" && req.method === "GET" && boxPage) return html(`<input oninput="fetch('/typed?v=' + encodeURIComponent(this.value))" style="position:absolute;left:20px;top:20px;width:200px;height:30px">${boxes[boxPage]}`);
    if (req.url.startsWith("/typed?")) { bankTyped.push(new URL(req.url, "http://x").searchParams.get("v")); res.writeHead(204); return res.end(); }
    if (req.url === "/login" && req.method === "GET") return html(`<form method=post action=/login><input name=u autofocus style="position:absolute;left:20px;top:20px;width:200px"><input name=p type=password style="position:absolute;left:20px;top:60px;width:200px"><button style="position:absolute;left:20px;top:100px">Login</button></form>`);
    if (req.url === "/login") return go(trusted ? "/home" : "/otp");
    if (req.url === "/otp" && req.method === "GET") return html(`<p style="position:absolute;top:0;left:20px">Enter the code we sent you (SMS)</p><form method=post action=/otp><input name=code style="position:absolute;left:20px;top:60px;width:200px;height:30px"><input type=checkbox name=remember style="position:absolute;left:20px;top:120px;width:30px;height:30px"><button style="position:absolute;left:20px;top:180px;width:100px;height:40px">Send</button></form>`);
    if (req.url === "/otp") { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => go("/home", /remember=on/.test(b) && /code=123456/.test(b) ? { "set-cookie": "trusted=1; Max-Age=31536000; Path=/" } : {})); return; }
    if (req.url === "/home") return html("<h1>Welcome</h1>");
    res.writeHead(404); res.end();
  });
  await new Promise((r) => bank.listen(18111, "127.0.0.1", r));
  // the captcha site answers slowly, as a real one can: the window must not wait for it
  other = http.createServer((req, res) => {
    otherHits.push(req.url);
    if (req.url === "/box") { res.writeHead(200, { "content-type": "text/html" }); return res.end(page(`<input oninput="fetch('/typed?v=' + encodeURIComponent(this.value))" style="position:absolute;left:0;top:0;width:200px;height:30px">`)); }
    setTimeout(() => { res.writeHead(200, { "content-type": "text/html" }); res.end(page("<input type=checkbox> I am not a robot")); }, req.url === "/captcha" ? 8000 : 0);
  });
  await new Promise((r) => other.listen(18113, "127.0.0.1", r));
  profiles = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-"));
  scraper = spawn("node", ["server.js"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PORT: "18112", SCRAPER_KEY: "k", PROFILE_DIR: profiles, TEST_LOGIN_URL: `${base}/login`, PUPPETEER_EXECUTABLE_PATH: CHROME, ASSIST_IDLE_MS: "60000" },
    stdio: "ignore",
  });
  for (let i = 0; i < 40; i++) { try { if ((await fetch("http://127.0.0.1:18112/healthz")).ok) break; } catch {} await new Promise((r) => setTimeout(r, 150)); }
});
after(async () => { scraper?.kill(); bank?.close(); other?.close(); if (profiles) fs.rmSync(profiles, { recursive: true, force: true }); });

const S = "http://127.0.0.1:18112";
const call = async (method, p, body, key = "k", at = S) => {
  const r = await fetch(at + p, { method, headers: { "x-scraper-key": key, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get("content-type") || "";
  return { status: r.status, body: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const where = async () => (await call("GET", "/assist/status")).body.path;
const login = async () => { await call("POST", "/assist/type", { text: "me" }); await call("POST", "/assist/key", { key: "Tab" }); await call("POST", "/assist/type", { text: "pw" }); await call("POST", "/assist/key", { key: "Enter" }); await wait(700); };

test("needs the key; only whitelisted keys; nothing works without a window", { skip }, async () => {
  assert.equal((await call("GET", "/assist/status", null, "wrong")).status, 401);
  assert.equal((await call("GET", "/assist/screen")).status, 409);
  assert.equal((await call("POST", "/assist/click", { x: 1, y: 1 })).status, 409);
});

test("first time: the bank asks for the code; entering it and ticking 'remember' verifies the device", { skip, timeout: 60000 }, async () => {
  assert.equal((await call("POST", "/assist/start", { company: "hapoalim" })).status, 200);
  assert.equal(await where(), "/login");
  const shot = await call("GET", "/assist/screen");
  assert.equal(shot.body[0], 0xff); assert.equal(shot.body[1], 0xd8); // a JPEG
  assert.equal((await call("POST", "/assist/key", { key: "F12" })).status, 400);
  await login();
  assert.equal(await where(), "/otp"); // unknown device: code required
  await call("POST", "/assist/click", { x: 100, y: 75 });
  await call("POST", "/assist/type", { text: "123456" });
  await call("POST", "/assist/click", { x: 35, y: 135 });  // "remember this device"
  await call("POST", "/assist/click", { x: 60, y: 200 });  // send
  await wait(700);
  assert.equal(await where(), "/home");
  await call("POST", "/assist/stop");
  assert.equal((await call("GET", "/assist/status")).body.active, false);
});

test("afterwards the same browser profile is recognised: no code needed", { skip, timeout: 60000 }, async () => {
  await call("POST", "/assist/start", { company: "hapoalim" });
  await login();
  assert.equal(await where(), "/home");
  await call("POST", "/assist/stop");
});

test("another bank has its own profile and is not trusted", { skip, timeout: 60000 }, async () => {
  await call("POST", "/assist/start", { company: "max" });
  await login();
  assert.equal(await where(), "/otp");
  await call("POST", "/assist/stop");
});

test("forgetting a bank wipes its remembered device", { skip, timeout: 60000 }, async () => {
  assert.equal((await call("POST", "/assist/forget", { company: "hapoalim" })).status, 200);
  await call("POST", "/assist/start", { company: "hapoalim" });
  await login();
  assert.equal(await where(), "/otp"); // asks for the code again
  await call("POST", "/assist/stop");
});

test("a scrape is refused while a verification window is open", { skip, timeout: 60000 }, async () => {
  await call("POST", "/assist/start", { company: "hapoalim" });
  const r = await call("POST", "/scrape", { company: "hapoalim", credentials: { userCode: "abc", password: "def" }, startDate: "2026-09-01" });
  assert.equal(r.status, 500); assert.match(r.body.error, /verification window is open/);
  await call("POST", "/assist/stop");
});

test("a bot-check page: the captcha frame from another site loads, the page scrolls inside its box, and links still cannot leave the bank", { skip, timeout: 60000 }, async () => {
  anomaly = true;
  try {
    const t0 = Date.now();
    await call("POST", "/assist/start", { company: "max" });
    assert.ok(Date.now() - t0 < 5000, "opening the window waited for the slow captcha frame");
    await wait(1000);
    assert.ok(otherHits.includes("/captcha"), "the captcha frame was blocked");
    assert.equal(await where(), "/login");
    await call("POST", "/assist/scroll", { dy: 400 }); // the ▲ ▼ buttons send no position: mid-page, inside the box
    await wait(300);
    assert.equal(await where(), "/scrolled");
    await call("POST", "/assist/click", { x: 340, y: 30 }); // a link to another site: the window itself never leaves the bank's sites
    await wait(500);
    assert.ok(!otherHits.includes("/away"));
    assert.notEqual((await call("GET", "/assist/status")).body.host, "localhost"); // stopped (Chrome shows its own "blocked" page)
  } finally { anomaly = false; await call("POST", "/assist/stop"); }
});


for (const kind of ["frame", "shadow", "object"]) {
  test(`a saved password goes only into the bank's own field, never into a box from another site (${kind})`, { skip, timeout: 60000 }, async () => {
    boxPage = kind; bankTyped = []; otherHits = [];
    try {
      assert.equal((await call("POST", "/assist/start", { company: "max" })).status, 200);
      for (let i = 0; i < 20 && !otherHits.includes("/box"); i++) await wait(150);
      await wait(1500); // the box is drawn
      await call("POST", "/assist/click", { x: 60, y: 115 }); // the field inside the other site's box
      const refused = await call("POST", "/assist/secret", { text: "pw-secret" });
      assert.equal(refused.status, 409); assert.equal(refused.body.error, "Click a field on the bank's own page first.");
      await call("POST", "/assist/type", { text: "q" }); // plain typing still reaches the box (that is how you answer a captcha), so the focus really was there
      await wait(400);
      assert.ok(otherHits.some((u) => u === "/typed?v=q"), "plain typing did not reach the box");
      await call("POST", "/assist/click", { x: 60, y: 35 }); // the bank's own field
      assert.equal((await call("POST", "/assist/secret", { text: "pw-secret" })).status, 200);
      await wait(400);
      assert.equal(bankTyped.at(-1), "pw-secret", "the bank's field does not hold the password");
      assert.ok(!otherHits.some((u) => /pw|secret/.test(u)), "the password reached the other site");
    } finally { boxPage = null; await call("POST", "/assist/stop"); }
  });
}

// the browsers this scraper started (main processes only, not their helpers)
const browsers = (proc = scraper) => {
  try { return execSync(`ps -o args= --ppid ${proc.pid}`, { encoding: "utf8" }).split("\n").filter((l) => /chrom/i.test(l) && !/--type=/.test(l)).length; } catch { return 0; }
};
test("two starts at once open one window and refuse the other, leaving no browser behind", { skip, timeout: 60000 }, async () => {
  const [a, b] = await Promise.all([call("POST", "/assist/start", { company: "max" }), call("POST", "/assist/start", { company: "max" })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 500]);
  assert.match((a.status === 500 ? a : b).body.error, /verification window is opening/);
  assert.equal(browsers(), 1);
  await call("POST", "/assist/stop");
  await wait(500);
  assert.equal(browsers(), 0);
});

// MM-37: the window closes by itself (nobody looked at it, or the browser died); opening it again must work at once
test("a window that closed by itself can be opened again at once", { skip, timeout: 60000 }, async () => {
  const S2 = "http://127.0.0.1:18114";
  const short = spawn("node", ["server.js"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PORT: "18114", SCRAPER_KEY: "k", PROFILE_DIR: profiles, TEST_LOGIN_URL: `${base}/login`, PUPPETEER_EXECUTABLE_PATH: CHROME, ASSIST_IDLE_MS: "1500" },
    stdio: "ignore",
  });
  const c = (method, p, body) => call(method, p, body, "k", S2);
  const reopen = async () => { const r = await c("POST", "/assist/start", { company: "max" }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal((await c("GET", "/assist/screen")).status, 200); assert.equal(browsers(short), 1); };
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(S2 + "/healthz")).ok) break; } catch {} await wait(150); }
    // nobody looked at it: it closes itself after the idle time
    await reopen();
    await wait(2500);
    assert.equal((await c("GET", "/assist/screen")).status, 409);
    assert.equal(browsers(short), 0);
    await reopen();
    // the browser dies
    const pid = execSync(`ps -o pid=,args= --ppid ${short.pid}`, { encoding: "utf8" }).split("\n").find((l) => /chrom/i.test(l) && !/--type=/.test(l)).trim().split(/\s+/)[0];
    process.kill(+pid, "SIGKILL"); await wait(500);
    assert.equal((await c("GET", "/assist/screen")).status, 409);
    assert.equal((await c("GET", "/assist/status")).body.active, false); // forgotten at once: a scrape is not refused
    await reopen();
    await c("POST", "/assist/stop"); await wait(500);
    assert.equal(browsers(short), 0);
  } finally { short.kill(); }
});

// MM-38: a bank page that loads slowly made a start outlast the app's wait. The app gave up, the window stayed open in the scraper with
// nobody watching, and the next test and Verify login were refused ("a verification window is open / opening").
test("a slow bank page: the start answers in time, and a stop while it opens leaves nothing behind", { skip, timeout: 60000 }, async () => {
  const S3 = "http://127.0.0.1:18115";
  const p = spawn("node", ["server.js"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PORT: "18115", SCRAPER_KEY: "k", PROFILE_DIR: profiles, TEST_LOGIN_URL: `${base}/login`, PUPPETEER_EXECUTABLE_PATH: CHROME, ASSIST_SHOW_MS: "2000" },
    stdio: "ignore",
  });
  const c = (method, q, body) => call(method, q, body, "k", S3);
  slow = [];
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(S3 + "/healthz")).ok) break; } catch {} await wait(150); }
    // the page never answers: the start still answers after the short wait, with the window open
    let t = Date.now(), r = await c("POST", "/assist/start", { company: "max" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(Date.now() - t < 15000, `start took ${Date.now() - t} ms`);
    assert.equal((await c("GET", "/assist/status")).body.active, true);
    await c("POST", "/assist/stop");
    // the app gives up while the window is still opening and says stop: the window closes as soon as it is open
    const late = c("POST", "/assist/start", { company: "max" });
    await wait(300);
    assert.equal((await c("POST", "/assist/stop")).status, 200);
    assert.equal((await late).status, 500);
    assert.equal((await c("GET", "/assist/status")).body.active, false);
    await wait(500);
    assert.equal(browsers(p), 0);
    // Verify login again opens at once
    r = await c("POST", "/assist/start", { company: "max" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await c("POST", "/assist/stop");
  } finally { for (const res of slow) res.destroy(); slow = null; p.kill(); }
});
