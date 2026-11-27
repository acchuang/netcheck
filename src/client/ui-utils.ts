import { t, tTag } from "./i18n.ts";
import { html, raw, setHtml, type Safe } from "./html.ts";

const numberAnimFrames = new WeakMap<HTMLElement, number>();

export function animateNumber(el: HTMLElement, from: number, to: number, duration: number, formatter: (v: number) => string): void {
  const prev = numberAnimFrames.get(el);
  if (prev !== undefined) {
    cancelAnimationFrame(prev);
    numberAnimFrames.delete(el);
  }
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = performance.now();
  const diff = to - from;
  if (reduced || Math.abs(diff) < 0.1) {
    el.textContent = formatter(to);
    return;
  }
  function tick(now: number): void {
    const elapsed = now - start;
    const progress = Math.min(elapsed / duration, 1);
    const eased = 1 - (1 - progress) * (1 - progress);
    el.textContent = formatter(from + diff * eased);
    if (progress < 1) {
      numberAnimFrames.set(el, requestAnimationFrame(tick));
    } else {
      numberAnimFrames.delete(el);
    }
  }
  numberAnimFrames.set(el, requestAnimationFrame(tick));
}

// "info" is deliberately not a grade: it states something observed that is
// neither good nor bad, and renders in a neutral colour so it doesn't read as
// a passed or failed check.
export function createCheckItem(status: "pass" | "warn" | "fail" | "info", label: string, value: string, sublabel?: string): HTMLDivElement {
  const div = document.createElement("div");
  div.className = "dns-check-item fade-in";

  const iconPath = {
    pass: '<circle cx="12" cy="12" r="10"/><polyline points="9 12 11.5 14.5 16 9.5"/>',
    warn: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    fail: '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
    info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  }[status];

  const labelHtml = sublabel
    ? html`<div class="check-label-block">
        <span class="check-label">${label}</span>
        <span class="check-sublabel">${sublabel}</span>
      </div>`
    : html`<span class="check-label">${label}</span>`;

  setHtml(div, html`
    <svg class="check-icon ${status}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${raw(iconPath)}</svg>
    ${labelHtml}
    ${value ? html`<span class="check-value">${value}</span>` : ""}
  `);
  return div;
}

export const ARROW_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>';

// Shared card markup for the DNS and speed suggestion grids. `s.name` is an
// i18n key prefix (resolves .name/.type/.desc); noLinkKey is the fallback text
// key when the suggestion has no URL.
export function suggestionCardHtml(
  s: { name: string; icon: string; tags: string[]; url: string | null },
  isTop: boolean,
  noLinkKey: string
): Safe {
  const linkHtml = s.url
    ? html`<a href="${s.url}" target="_blank" rel="noopener noreferrer" class="suggestion-link">${t("dns.learnMore")} ${raw(ARROW_SVG)}</a>`
    : html`<span class="suggestion-link" style="color:var(--text-quaternary)">${t(noLinkKey)}</span>`;

  return html`
  <div class="suggestion-card${isTop ? " recommended" : ""}">
    <div class="suggestion-top">
      <div class="suggestion-icon">${raw(s.icon)}</div>
      <div class="suggestion-info">
        <div class="suggestion-name">${t(s.name + ".name")}</div>
        <div class="suggestion-type">${t(s.name + ".type")}</div>
      </div>
      ${isTop ? html`<span class="suggestion-badge">${t("dns.topFix")}</span>` : ""}
    </div>
    <div class="suggestion-desc">${t(s.name + ".desc")}</div>
    <div class="suggestion-tags">
      ${s.tags.map((tag) => html`<span class="suggestion-tag">${tTag(tag)}</span>`)}
    </div>
    ${linkHtml}
  </div>`;
}

const VERDICT_ICONS: Record<VerdictLevel, string> = {
  pass: '<polyline points="4 12 9.5 17.5 20 7"/>',
  warn: '<path d="M12 3 22 20H2Z"/><line x1="12" y1="10" x2="12" y2="14"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  fail: '<circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
};

export type VerdictLevel = "pass" | "warn" | "fail";

// The one-line answer that sits above a tool's card grid. `grade` replaces the
// status icon for tools that already produce a letter grade.
export function renderVerdict(
  id: string,
  level: VerdictLevel,
  headline: string,
  detail: string,
  grade?: string
): void {
  const el = document.getElementById(id)!;
  el.className = `verdict verdict-${level}`;
  setHtml(el, html`
    ${grade
      ? html`<span class="verdict-grade">${grade}</span>`
      : html`<span class="verdict-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${raw(VERDICT_ICONS[level])}</svg></span>`}
    <span class="verdict-body">
      <span class="verdict-headline">${headline}</span>
      <span class="verdict-detail">${detail}</span>
    </span>
  `);
  el.hidden = false;
}

// A stale verdict above a running test reads as the result of that run.
export function hideVerdict(id: string): void {
  document.getElementById(id)!.hidden = true;
}

// Issue count drives the level everywhere, so the thresholds live in one place.
export function verdictLevel(issueCount: number): VerdictLevel {
  if (issueCount === 0) return "pass";
  return issueCount >= 3 ? "fail" : "warn";
}

export function issueHeadline(issues: string[]): string {
  return issues.length === 1 ? t("verdict.oneIssue") : t("verdict.issues", issues.length);
}

export function setBadge(id: string, status: string, text: string): void {
  const el = document.getElementById(id)!;
  el.className = `status-badge ${status}`;
  el.textContent = text;
  el.setAttribute("aria-live", "polite");
}

export function renderSkeletonRows(container: HTMLElement, count: number): void {
  container.innerHTML = Array.from({ length: count }, () =>
    `<div class="skeleton-row">
      <div class="skeleton skeleton-circle"></div>
      <div class="skeleton skeleton-text" style="flex:1"></div>
      <div class="skeleton skeleton-value"></div>
    </div>`
  ).join("");
}

// --- Cloudflare PoP geo data ---

export const CF_POPS: Record<string, [string, number, number]> = {
  SIN: ["Singapore", 1.35, 103.82], NRT: ["Tokyo", 35.76, 140.39], HND: ["Tokyo Haneda", 35.55, 139.78],
  HKG: ["Hong Kong", 22.31, 113.91], ICN: ["Seoul", 37.46, 126.44], TPE: ["Taipei", 25.08, 121.23],
  KHH: ["Kaohsiung", 22.58, 120.35], OKA: ["Okinawa", 26.20, 127.65], BKK: ["Bangkok", 13.69, 100.75],
  SGN: ["Ho Chi Minh City", 10.82, 106.65], HAN: ["Hanoi", 21.22, 105.81], DAD: ["Da Nang", 16.04, 108.20],
  KUL: ["Kuala Lumpur", 2.75, 101.71], MNL: ["Manila", 14.51, 121.02], CGK: ["Jakarta", -6.13, 106.66],
  BOM: ["Mumbai", 19.09, 72.87], DEL: ["Delhi", 28.57, 77.10], MAA: ["Chennai", 12.99, 80.17],
  BLR: ["Bengaluru", 13.20, 77.71], HYD: ["Hyderabad", 17.24, 78.43], CCU: ["Kolkata", 22.65, 88.45],
  SYD: ["Sydney", -33.95, 151.18], MEL: ["Melbourne", -37.67, 144.84], AKL: ["Auckland", -37.01, 174.78],
  PER: ["Perth", -31.94, 115.97], BNE: ["Brisbane", -27.38, 153.12], ADL: ["Adelaide", -34.94, 138.53],
  LAX: ["Los Angeles", 33.94, -118.41], SFO: ["San Francisco", 37.62, -122.38], SJC: ["San Jose", 37.36, -121.93],
  SEA: ["Seattle", 47.45, -122.31], PDX: ["Portland", 45.59, -122.60], PHX: ["Phoenix", 33.43, -112.01],
  SLC: ["Salt Lake City", 40.79, -111.98], LAS: ["Las Vegas", 36.08, -115.15], DEN: ["Denver", 39.86, -104.67],
  DFW: ["Dallas", 32.90, -97.04], IAH: ["Houston", 29.98, -95.34], ORD: ["Chicago", 41.97, -87.91],
  MSP: ["Minneapolis", 44.88, -93.22], MCI: ["Kansas City", 39.30, -94.71], ATL: ["Atlanta", 33.64, -84.43],
  MIA: ["Miami", 25.80, -80.29], CLT: ["Charlotte", 35.21, -80.94], RDU: ["Raleigh", 35.88, -78.79],
  IAD: ["Washington DC", 38.95, -77.46], PHL: ["Philadelphia", 39.87, -75.24], EWR: ["Newark", 40.69, -74.17],
  JFK: ["New York", 40.64, -73.78], BOS: ["Boston", 42.37, -71.02], YYZ: ["Toronto", 43.68, -79.63],
  YUL: ["Montreal", 45.47, -73.74], YYC: ["Calgary", 51.13, -114.01], YVR: ["Vancouver", 49.20, -123.18],
  GRU: ["São Paulo", -23.43, -46.47], EZE: ["Buenos Aires", -34.82, -58.54], SCL: ["Santiago", -33.39, -70.79],
  BOG: ["Bogotá", 4.70, -74.15], LIM: ["Lima", -12.02, -77.11], MEX: ["Mexico City", 19.44, -99.07],
  GDL: ["Guadalajara", 20.52, -103.31], QRO: ["Querétaro", 20.62, -100.19],
  LHR: ["London", 51.47, -0.46], MAN: ["Manchester", 53.35, -2.27], EDI: ["Edinburgh", 55.95, -3.37],
  AMS: ["Amsterdam", 52.31, 4.76], FRA: ["Frankfurt", 50.03, 8.57], TXL: ["Berlin", 52.56, 13.29],
  DUS: ["Düsseldorf", 51.29, 6.77], CDG: ["Paris", 49.01, 2.55], MAD: ["Madrid", 40.47, -3.56],
  BCN: ["Barcelona", 41.30, 2.08], MXP: ["Milan", 45.63, 8.72], ZRH: ["Zurich", 47.46, 8.55],
  GVA: ["Geneva", 46.24, 6.11], VIE: ["Vienna", 48.11, 16.57], WAW: ["Warsaw", 52.17, 20.97],
  ARN: ["Stockholm", 59.65, 17.94], HEL: ["Helsinki", 60.32, 24.95], CPH: ["Copenhagen", 55.62, 12.66],
  OSL: ["Oslo", 60.19, 11.10], DUB: ["Dublin", 53.43, -6.27], LIS: ["Lisbon", 38.77, -9.13],
  PRG: ["Prague", 50.10, 14.26], BRU: ["Brussels", 50.90, 4.48], MRS: ["Marseille", 43.44, 5.22],
  HAM: ["Hamburg", 53.63, 9.99], MUC: ["Munich", 48.35, 11.79], ATH: ["Athens", 37.94, 23.94],
  OTP: ["Bucharest", 44.57, 26.10], SOF: ["Sofia", 42.70, 23.41], BUD: ["Budapest", 47.43, 19.26],
  JNB: ["Johannesburg", -26.14, 28.25], CPT: ["Cape Town", -33.97, 18.60], DUR: ["Durban", -29.61, 31.12],
  NBO: ["Nairobi", -1.32, 36.93], LOS: ["Lagos", 6.58, 3.32], CAI: ["Cairo", 30.12, 31.41],
  DOH: ["Doha", 25.26, 51.57], DXB: ["Dubai", 25.25, 55.36], RUH: ["Riyadh", 24.96, 46.70],
  JED: ["Jeddah", 21.68, 39.16], MCT: ["Muscat", 23.59, 58.28], KWI: ["Kuwait City", 29.23, 47.97],
  TLV: ["Tel Aviv", 32.01, 34.89], IST: ["Istanbul", 41.26, 28.74], KIX: ["Osaka", 34.43, 135.23],
  FUK: ["Fukuoka", 33.59, 130.45], CKG: ["Chongqing", 29.72, 106.64], CTU: ["Chengdu", 30.58, 103.95],
  PVG: ["Shanghai", 31.14, 121.81], PEK: ["Beijing", 40.08, 116.58], CMB: ["Colombo", 7.18, 79.88],
};

export function loadHistory<T>(key: string): T[] {
  try {
    return JSON.parse(localStorage.getItem(key) || "[]");
  } catch {
    return [];
  }
}

export function persistHistory<T>(key: string, items: T[], max: number): void {
  try {
    localStorage.setItem(key, JSON.stringify(items.slice(-max)));
  } catch {
    /* private mode or quota exceeded */
  }
}

const confirmTimers = new WeakMap<HTMLButtonElement, number>();

export function confirmAction(
  btn: HTMLButtonElement | null,
  onConfirm: () => void,
  defaultKey = "snap.clear",
  confirmKey = "history.confirmClear"
): void {
  if (!btn) return;

  const reset = () => {
    btn.dataset.confirming = "false";
    btn.dataset.i18n = defaultKey;
    btn.textContent = t(defaultKey);
    btn.classList.remove("btn-warn");
  };

  const existingTimer = confirmTimers.get(btn);
  if (btn.dataset.confirming === "true") {
    if (existingTimer) {
      clearTimeout(existingTimer);
      confirmTimers.delete(btn);
    }
    reset();
    onConfirm();
  } else {
    btn.dataset.confirming = "true";
    btn.dataset.i18n = confirmKey;
    btn.textContent = t(confirmKey);
    btn.classList.add("btn-warn");
    const timer = window.setTimeout(() => {
      reset();
      confirmTimers.delete(btn);
    }, 4000);
    confirmTimers.set(btn, timer);
  }
}

export function isHidden(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width === 0 || rect.height === 0 ||
    getComputedStyle(el).display === "none" ||
    getComputedStyle(el).visibility === "hidden";
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
