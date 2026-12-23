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

const props = defineProps({ jar: { type: Object, default: null }, mode: { type: String, default: "leftover" } });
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
      <div class="sm jrs-text">{{ t(mode === "asap" ? "jars.one.fromFree" : "jars.one.fromLeft") }}</div>
      <div class="jfl">
        <button v-for="[how, label, amount] in choices" :key="how" type="button" class="btn o jfl-b" :data-a="'jarFill-' + how" @click="emit('fill', how, amount)"><span>{{ label }}</span><b class="num">{{ fm(amount) }}</b></button>
        <div v-if="c.monthly === 0" class="sm">{{ t("jars.one.monthDone") }}</div>
      </div>
      <form novalidate @submit.prevent="put">
        <label class="sm jfl-l" for="jfl-amt">{{ t("jars.other") }}</label>
        <div class="jfl-r">
          <div class="kin"><span class="kc">₪</span><MoneyInput id="jfl-amt" v-model="typed" inputmode="decimal" autocomplete="off" :aria-invalid="!!error" @update:model-value="error = ''" /></div>
          <button type="submit" class="btn" data-a="jarFill-custom">{{ t("jars.one.put") }}</button>
        </div>
        <div v-if="error" class="sm jfl-e" role="alert">{{ error }}</div>
      </form>
      <div class="flex jrs-btns"><button type="button" class="btn o" data-a="close" @click="emit('close')">{{ t("jars.cancel") }}</button></div>
    </template>
  </BaseSheet>
</template>
