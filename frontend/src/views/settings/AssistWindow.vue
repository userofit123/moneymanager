<script setup>
// "Verify login": the bank's page in the app's own browser, shown live over the whole page (#assist).
// Clicking the picture clicks the page, the wheel or a finger drag scrolls it,
// and "Type my…" fills a saved login without it ever reaching this page.
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { assistWaiting } from "../../core/boot.js";
import { escLayer } from "../../core/layers.js";
import { AS, shot, assistPost, assistStop, assistOpen, loadConn, fieldName } from "./conn.js";

const { t } = useI18n();
const tk = (k, a) => t("settings.conn.assist." + k, a || {});
const text = ref("");
escLayer(() => !!AS.value, () => assistStop(true));
// where on the bank's page the pointer is
const at = (e) => { const r = e.target.getBoundingClientRect(); return { x: ((e.clientX - r.left) * AS.value.w) / r.width, y: ((e.clientY - r.top) * AS.value.h) / r.height }; };
let dragged = false; // a drag ended on the picture: the tap that may follow is not a click on the bank's page
function click(e) { if (dragged) { dragged = false; return; } assistPost("click", at(e)); }
function wheel(e) { assistPost("scroll", { dy: e.deltaY, ...at(e) }); }
// A phone has no wheel: dragging a finger on the picture scrolls the bank's page where the finger is.
// One scroll is sent at a time; the distance dragged meanwhile is added up and sent next.
let drag = null;
function down(e) {
  dragged = false;
  if (e.pointerType === "mouse") return;
  if (drag) { drag = null; dragged = true; return; } // a second finger (a pinch): no scroll, no click
  e.target.setPointerCapture(e.pointerId);
  drag = { id: e.pointerId, y: e.clientY, y0: e.clientY, dy: 0, at: at(e), sending: false };
}
function move(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const r = e.target.getBoundingClientRect();
  drag.dy += ((drag.y - e.clientY) * AS.value.h) / r.height;
  drag.y = e.clientY;
  if (Math.abs(e.clientY - drag.y0) > 10) dragged = true; // screen pixels
  if (dragged) sendDrag(drag);
}
async function sendDrag(d) {
  if (d.sending || !Math.round(d.dy) || !AS.value) return;
  const dy = Math.round(d.dy);
  d.dy = 0; d.sending = true;
  await assistPost("scroll", { dy, ...d.at });
  d.sending = false;
  sendDrag(d);
}
function up(e) { if (drag && e.pointerId !== drag.id) return; drag = null; }
function send() { if (text.value) { assistPost("type", { text: text.value }); text.value = ""; } }
// a verification window that was already open when the app started opens again here (watchJobs)
watch(assistWaiting, async (w) => { if (!w) return; assistWaiting.value = null; await loadConn(); assistOpen(w.source, w.id); }, { immediate: true });
</script>

<template>
  <Teleport to="body">
    <div v-if="AS" id="assist" style="display:block;position:fixed;inset:0;z-index:250;background:var(--bg);overflow:auto;padding:calc(14px + var(--st)) 14px calc(14px + var(--sb))">
      <div style="max-width:1040px;margin:0 auto">
        <div class="flex" style="justify-content:space-between;gap:10px"><b id="assistT" style="font-size:18px">{{ tk("titleFor", { label: AS.label }) }}</b><div class="flex" style="gap:8px"><button type="button" class="btn o s" data-a="assistStop" data-cancel="1" @click="assistStop(true)">{{ tk("close") }}</button><button type="button" class="btn s" data-a="assistStop" @click="assistStop(false)">{{ tk("done") }}</button></div></div>
        <div class="sm" style="margin:8px 0 10px;line-height:1.5">{{ tk("d1") }} <b>{{ tk("d1b") }}</b>{{ tk("d1c") }}</div>
        <img id="assistImg" :src="shot || undefined" :alt="tk('imgAlt')" style="width:100%;border:1px solid var(--bd,#8884);border-radius:12px;cursor:pointer;background:#fff;display:block;touch-action:pinch-zoom" @click="click" @wheel.prevent="wheel" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up">
        <div class="tools" style="margin-top:10px"><input id="assistTxt" v-model="text" :placeholder="tk('ph')" autocomplete="off" @keydown.enter="send"><button type="button" class="btn s" data-a="assistType" @click="send">{{ tk("send") }}</button><button type="button" class="btn o s" data-a="assistKey" data-k="Enter" @click="assistPost('key', { key: 'Enter' })">{{ tk("enter") }}</button><button type="button" class="btn o s" data-a="assistKey" data-k="Tab" @click="assistPost('key', { key: 'Tab' })">{{ tk("tab") }}</button><button type="button" class="btn o s" data-a="assistKey" data-k="Backspace" @click="assistPost('key', { key: 'Backspace' })">⌫</button><button type="button" class="btn o s" data-a="assistScroll" data-d="-400" @click="assistPost('scroll', { dy: -400 })">▲</button><button type="button" class="btn o s" data-a="assistScroll" data-d="400" @click="assistPost('scroll', { dy: 400 })">▼</button></div>
        <div id="assistCreds" class="tools" style="margin-top:8px"><button v-for="f in AS.fields" :key="f.k" type="button" class="btn o s" data-a="assistCred" :data-f="f.k" @click="assistPost('credential', { field: f.k })">{{ tk("typeMy", { field: fieldName(f).toLowerCase() }) }}</button></div>
        <div class="sm" style="margin-top:8px">{{ tk("hint") }}</div>
        <div class="sm" style="margin-top:8px">{{ tk("captcha") }}</div>
      </div>
    </div>
  </Teleport>
</template>
