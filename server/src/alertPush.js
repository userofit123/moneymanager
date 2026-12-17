// Urgent alerts reach the phone even when the app is closed: the server works out the same alerts as the app
// (frontend/src/lib/alerts.js, loaded from the app's own files) every hour and after each sync, and sends each new urgent one once.
// An alert that goes away and comes back later is sent again (lib/alertNotify.js pickToNotify, the rule the app used on each device).
import { createRequire } from "node:module";
import { getState } from "./state.js";
import { ratesSummary } from "./fx.js";
import { sendNtfy, getSet, putSet } from "./notify.js";
import { homeModel } from "../../frontend/src/lib/home.js";
import { budgetsModel } from "../../frontend/src/lib/budgets.js";
import { alertsModel } from "../../frontend/src/lib/alerts.js";
import { pickToNotify } from "../../frontend/src/lib/alertNotify.js";
import { alertTexts, textContext } from "../../frontend/src/lib/alerttext.js";
import { fcChoices } from "../../frontend/src/lib/forecast.js";
import { dateFormat } from "../../frontend/src/core/prefs.js";
import { isolateNumbers } from "../../frontend/src/core/polish.js";
import { genderize } from "../../frontend/src/core/heGender.js";
import en from "../../frontend/src/locales/en.json" with { type: "json" };
import he from "../../frontend/src/locales/he.json" with { type: "json" };
import taxesEn from "../../frontend/src/locales/pages/taxes.en.json" with { type: "json" };
import taxesHe from "../../frontend/src/locales/pages/taxes.he.json" with { type: "json" };

const TOLD = "alerts_notified";
// the app's own translator (from the app's packages, frontend/package.json), so the words come out exactly as in the app
const { createI18n } = createRequire(new URL("../../frontend/package.json", import.meta.url))("vue-i18n");
const i18n = createI18n({ legacy: false, locale: "en", fallbackLocale: "en", messages: { en: { ...en, taxes: taxesEn }, he: { ...he, taxes: taxesHe } } });


// The words of the alerts, in the person's language (Settings → language, kept with their other choices), as the app writes them:
// in Hebrew the numbers keep their order and the "you" forms follow the gender in the profile.
const words = (lang, gender) => textContext((k, p) => { const s = i18n.global.t(k, p || {}, { locale: lang }); return lang === "he" ? isolateNumbers(genderize(s, gender)) : s; }, lang);

// Works out the open alerts and sends the new urgent ones (at most 2 at a time, like the app did). Gives back how many were sent.
// One run at a time (the hourly one and the one after a sync can meet), so an alert is never sent twice.
let queue = Promise.resolve();
export function pushNewAlerts(now = new Date()) {
  const run = queue.then(() => pushNow(now));
  queue = run.catch(() => {});
  return run;
}
async function pushNow(now) {
  const [S, fx, prefs] = await Promise.all([getState(), ratesSummary(30), getSet("ui_prefs", {})]);
  const lang = prefs?.moneyLang === "he" ? "he" : "en";
  dateFormat.value = prefs?.moneyDf === "mdy" ? "mdy" : "dmy";
  const ctx = words(lang, S.cfg?.profile?.gender);
  let fc = null; try { fc = JSON.parse(prefs?.moneyFc || "null"); } catch { /* not saved: the Forecast page's usual months */ }
  // the raw sync errors only fill low alerts, which are never sent, so they stay as they are
  const list = alertsModel(S, { ...homeModel(S, now, fx.fx), budgets: budgetsModel(S, now).info }, now, fcChoices(fc));
  const told = await getSet(TOLD, []);
  const { fresh, keep } = pickToNotify(list, Array.isArray(told) ? told : []);
  const sent = [];
  for (const x of fresh) { const [title, body] = alertTexts(x, ctx); if (await sendNtfy(title, body, "high")) sent.push(String(x.id)); }
  // an alert that could not be sent (no phone or channel set up yet) is tried again next time
  const notSent = new Set(fresh.map((x) => String(x.id)).filter((id) => !sent.includes(id)));
  await putSet(TOLD, keep.filter((id) => !notSent.has(id)));
  return sent.length;
}
