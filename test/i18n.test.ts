import { test } from "node:test";
import assert from "node:assert/strict";
import { en } from "../src/client/locales/en.ts";
import { zhTW } from "../src/client/locales/zh-tw.ts";
import { setLocale, t } from "../src/client/i18n.ts";

test("en and zhTW have identical key sets and non-empty values", () => {
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zhTW).sort();
  assert.deepEqual(enKeys, zhKeys);

  for (const key of enKeys as (keyof typeof en)[]) {
    assert.ok(en[key].trim().length > 0, `empty en value for ${key}`);
    assert.ok(zhTW[key].trim().length > 0, `empty zh-TW value for ${key}`);
  }
});

test("zhTW follows DESIGN.md copy rule: no em-dashes", () => {
  const offenders = Object.entries(zhTW)
    .filter(([, value]) => value.includes("—"))
    .map(([key]) => key);
  assert.deepEqual(offenders, [], `zh-TW keys containing em-dash: ${offenders.join(", ")}`);
});

test("t() interpolates positional placeholders in both locales", () => {
  try {
    setLocale("en");
    assert.equal(t("dns.reachableOf", 6, 8), "6 of 8 reachable");
    assert.equal(t("speed.graphAria", "120.5 Mbps down"), "Real-time speed graph: 120.5 Mbps down");

    setLocale("zh-TW");
    assert.equal(t("dns.reachableOf", 6, 8), "8 個中 6 個可連線");
    assert.equal(t("speed.graphAria", "下載 120.5 Mbps"), "即時網速曲線：下載 120.5 Mbps");
  } finally {
    setLocale("en");
  }
});
