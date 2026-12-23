<script setup>
// "Fill jar": puts money into one jar. Offers what is left of its monthly amount, all it is missing and a typed amount.
// Opened from a jar's ⋯ menu (views/Jars.vue and the phone's Jars and Jar screens). jar: a jar of jarsModel (null: closed).
import { ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import BaseSheet from "./BaseSheet.vue";
import MoneyInput from "./MoneyInput.vue";
import { fillChoices } from "../lib/jars.js";
import { fm } from "../format.js";
import { tx } from "../core/heText.js";

const props = defineProps({ jar: { type: Object, default: null }, mode: { type: String, default: "leftover" }, pool: { type: Number, default: null } });
const emit = defineEmits(["close", "fill"]);
const { t } = useI18n();

// the jar is kept while the window fades out
const j = ref(null), typed = ref(""), error = ref("");
watch(() => props.jar, (v, was) => { if (v) j.value = v; if (v && !was) { typed.value = ""; error.value = ""; } }, { immediate: true });
const c = computed(() => (j.value ? fillChoices(j.value) : null));
const choices = computed(() => (!c.value ? [] : [
  ["monthly", t(j.value.got > 0 ? "jars.one.monthRest" : "jars.one.monthly"), c.value.monthly],
  ["rest", t("jars.one.rest"), c.value.rest],
].filter((x) => x[2] > 0)));
// pool: what a fill may take now (null: not known). none: nothing can go in; short: what goes in of a larger amount.
const none = computed(() => props.pool === 0);
const short = (amount) => (props.pool > 0 && amount > props.pool ? t("jars.one.goesIn", { amount: fm(props.pool) }) : "");
const about = computed(() => {
  const left = props.mode !== "asap";
  if (props.pool == null) return t(left ? "jars.one.fromLeft" : "jars.one.fromFree");
  const has = t(left ? "jars.one.poolLeft" : "jars.one.poolFree", { amount: fm(props.pool) });
  return none.value ? has + " " + t("jars.one.poolNone") : has;
});
const typedShort = computed(() => { const v = +typed.value; return v > 0 && v <= c.value?.room ? short(v) : ""; });
function put() {
  const v = typed.value === "" ? NaN : Math.round(+typed.value * 100) / 100;
  if (!(v > 0)) error.value = t("jars.one.bad");
  else if (v > c.value.room) error.value = t("jars.one.tooMuch", { amount: fm(c.value.room) });
  else emit("fill", v, v);
}
</script>

<template>
  <BaseSheet :open="!!jar" @close="emit('close')">
    <template v-if="j">
      <h3>{{ t("jars.one.title", { name: tx(j.n) }) }}</h3>
      <div class="sm jrs-text" aria-live="polite">{{ about }}</div>
      <div class="jfl">
        <button v-for="[how, label, amount] in choices" :key="how" type="button" class="btn o jfl-b" :disabled="none" :data-a="'jarFill-' + how" @click="emit('fill', how, amount)"><span>{{ label }}</span><b class="num">{{ fm(amount) }}</b><span v-if="short(amount)" class="sm jfl-n">{{ short(amount) }}</span></button>
        <div v-if="c.monthly === 0" class="sm">{{ t("jars.one.monthDone") }}</div>
      </div>
      <form id="jfl-f" class="jfl-f" novalidate @submit.prevent="put">
        <label class="sm jfl-l" for="jfl-amt">{{ t("jars.other") }}</label>
        <div class="kin"><span class="kc">₪</span><MoneyInput id="jfl-amt" v-model="typed" inputmode="decimal" autocomplete="off" :disabled="none" :aria-invalid="!!error" @update:model-value="error = ''" /></div>
        <div v-if="error" class="sm jfl-e" role="alert">{{ error }}</div>
        <div v-else-if="typedShort" class="sm jfl-s">{{ typedShort }}</div>
      </form>
      <div class="flex jrs-btns"><button type="button" class="btn o" data-a="close" @click="emit('close')">{{ t("jars.cancel") }}</button><button type="submit" form="jfl-f" class="btn" :disabled="none" data-a="jarFill-custom">{{ t("jars.one.put") }}</button></div>
    </template>
  </BaseSheet>
</template>
