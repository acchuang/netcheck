import { en } from "./locales/en.ts";
import { zhTW } from "./locales/zh-tw.ts";

type Locale = "en" | "zh-TW";

const STORAGE_KEY = "netcheck-locale";

let current: Locale = "en";

const locales: Record<Locale, Record<string, string>> = { en, "zh-TW": zhTW };

export function t(key: string, ...args: (string | number)[]): string {
  let str = locales[current]?.[key] ?? locales.en[key as keyof typeof en] ?? key;
  args.forEach((arg, i) => {
    str = str.replace(`{${i}}`, String(arg));
  });
  return str;
}

// Suggestion-card tags stay English in the definitions; zh overrides live
// under "tag.<english text>" keys and anything unmapped falls back to raw.
export function tTag(tag: string): string {
  return locales[current]?.[`tag.${tag}`] ?? tag;
}

const localeChangeListeners: (() => void)[] = [];

export function onLocaleChange(cb: () => void): void {
  localeChangeListeners.push(cb);
}

export function getLocale(): Locale {
  return current;
}

export function setLocale(locale: Locale): void {
  current = locale;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* private mode */
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "zh-TW" ? "zh-TW" : "en";
    applyStaticTranslations();
    localeChangeListeners.forEach((cb) => cb());
  }
}

export function setProbeAvailable(): void {
  document.documentElement.dataset.probe = "on";
  applyStaticTranslations();
}

export function initI18n(): void {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as Locale | null;
    if (saved && (saved === "en" || saved === "zh-TW")) current = saved;
  } catch {
    /* private mode */
  }
  document.documentElement.lang = current === "zh-TW" ? "zh-TW" : "en";
  applyStaticTranslations();

  document.getElementById("lang-toggle")?.addEventListener("click", () => {
    setLocale(current === "en" ? "zh-TW" : "en");
  });
}

function applyStaticTranslations(): void {
  // Update lang toggle label
  const langBtn = document.getElementById("lang-toggle");
  if (langBtn) {
    const label = langBtn.querySelector(".lang-label");
    if (label) label.textContent = current === "en" ? "中文" : "EN";
    langBtn.setAttribute(
      "aria-label",
      current === "en" ? "Switch language to Traditional Chinese" : "切換語言為英文"
    );
  }

  // Nav
  document.querySelectorAll<HTMLElement>(".nav-link[data-tab]").forEach((link) => {
    const text = link.querySelector(".nav-link-text");
    if (text) text.textContent = t(`nav.${link.dataset.tab}`);
  });

  // Copy that describes the recursion probe has a `<key>.probe` variant, used only
  // once the deployment confirms it runs one. The plain key is the public-safe text.
  const probeOn = document.documentElement.dataset.probe === "on";
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    const key = el.dataset.i18n!;
    el.textContent = t(probeOn && `${key}.probe` in locales.en ? `${key}.probe` : key);
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-attr]").forEach((el) => {
    const [attr, key] = el.dataset.i18nAttr!.split(":");
    if (attr && key) el.setAttribute(attr, t(key));
  });

  // Page title
  document.title = current === "zh-TW" ? "NetCheck：DNS、網速、廣告攔截與標頭檢查" : "NetCheck: DNS, speed, ad-block & header checks";
}
