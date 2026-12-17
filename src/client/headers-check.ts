import { t, onLocaleChange } from "./i18n.ts";
import { renderVerdict, hideVerdict } from "./ui-utils.ts";
import { html, setHtml } from "./html.ts";
import { HEADER_FIX_SNIPPETS, type CookieAuditItem, type HeaderCheckResult, type HeadersScore } from "../shared/headers-grade.ts";

export interface RedirectHop {
  url: string;
  status: number;
}

export interface HeadersResponse {
  url: string;
  statusCode: number;
  grade: string;
  score: HeadersScore;
  checks: HeaderCheckResult[];
  redirectChain?: RedirectHop[];
  cookies?: CookieAuditItem[];
  server: string | null;
  poweredBy: string | null;
  error?: string;
}

let lastHeadersData: HeadersResponse | null = null;
let headersRunId = 0;

export function getLastHeadersResult(): HeadersResponse | null {
  return lastHeadersData;
}

function resetHeadersReadout(): void {
  lastHeadersData = null;
  hideVerdict("headers-verdict");
  const badge = document.getElementById("headers-status");
  if (badge) {
    badge.hidden = true;
    badge.textContent = "";
    delete badge.dataset.state;
  }
  const copyBtn = document.getElementById("headers-copy-summary-btn") as HTMLButtonElement | null;
  if (copyBtn) copyBtn.hidden = true;
  const redirectEl = document.getElementById("headers-redirect-chain");
  if (redirectEl) {
    redirectEl.hidden = true;
    redirectEl.innerHTML = "";
  }
  const cookiesEl = document.getElementById("headers-cookies");
  if (cookiesEl) {
    cookiesEl.hidden = true;
    cookiesEl.innerHTML = "";
  }
  const gradeReadout = document.getElementById("headers-grade-readout");
  if (gradeReadout) gradeReadout.dataset.state = "standby";
  const grade = document.getElementById("headers-grade");
  if (grade) {
    grade.textContent = "-";
    grade.classList.add("placeholder");
  }
  const serverInfo = document.getElementById("headers-server-info");
  if (serverInfo) serverInfo.textContent = "";
  const countReadout = document.getElementById("headers-count-readout");
  if (countReadout) countReadout.dataset.state = "standby";
  const count = document.getElementById("headers-count");
  if (count) {
    count.textContent = "--";
    count.classList.add("placeholder");
  }
  const total = document.getElementById("headers-total");
  if (total) total.textContent = "";
  const meter = document.getElementById("headers-meter");
  if (meter) meter.style.width = "0";
}

export function initHeadersCheck(): void {
  const btn = document.getElementById("headers-check-btn")!;
  const input = document.getElementById("headers-url-input") as HTMLInputElement;

  btn.addEventListener("click", runHeadersCheck);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runHeadersCheck();
  });

  document.querySelectorAll<HTMLElement>("[data-headers-example]").forEach((el) => {
    el.addEventListener("click", () => {
      input.value = el.dataset.headersExample!;
      runHeadersCheck();
    });
  });

  const list = document.getElementById("headers-check-results");
  list?.addEventListener("click", async (e) => {
    const copyFixBtn = (e.target as Element).closest<HTMLButtonElement>("[data-copy-fix]");
    if (!copyFixBtn) return;
    const snippet = copyFixBtn.dataset.copyFix;
    if (!snippet) return;
    try {
      await navigator.clipboard?.writeText(snippet);
      copyFixBtn.textContent = t("dns.copied");
      copyFixBtn.classList.add("btn-copied");
      setTimeout(() => {
        copyFixBtn.textContent = t("headers.copyFix");
        copyFixBtn.classList.remove("btn-copied");
      }, 1500);
    } catch { /* ignore */ }
  });

  const summaryBtn = document.getElementById("headers-copy-summary-btn") as HTMLButtonElement | null;
  summaryBtn?.addEventListener("click", async () => {
    if (!lastHeadersData) return;
    const h = lastHeadersData;
    const lines = [
      `Security Headers: ${h.url} — Grade ${h.grade} (${h.score.passed}/${h.score.total}, HTTP ${h.statusCode})`,
      ...h.checks.map((c) => `- ${c.name}: ${c.value ?? (c.status === "pass" ? "via CSP" : "missing")}`),
    ];
    try {
      await navigator.clipboard?.writeText(lines.join("\n"));
      summaryBtn.textContent = t("dns.copied");
      summaryBtn.classList.add("btn-copied");
      setTimeout(() => {
        summaryBtn.textContent = t("tools.copySummary");
        summaryBtn.classList.remove("btn-copied");
      }, 1500);
    } catch { /* ignore */ }
  });

  onLocaleChange(() => {
    if (lastHeadersData) renderHeadersResults(lastHeadersData);
  });
}

async function runHeadersCheck(): Promise<void> {
  const input = document.getElementById("headers-url-input") as HTMLInputElement;
  const url = input.value.trim();
  if (!url) return;

  const runId = ++headersRunId;
  const btn = document.getElementById("headers-check-btn") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = t("headers.scanning");

  const list = document.getElementById("headers-check-results")!;
  list.classList.remove("hidden");
  document.getElementById("headers-empty")!.classList.add("hidden");
  list.innerHTML = Array.from({ length: 10 }, () =>
    '<li class="header-row" data-state="scan"><span class="skeleton skeleton-text"></span></li>'
  ).join("");
  resetHeadersReadout();

  try {
    const res = await fetch(`/api/headers/check?url=${encodeURIComponent(url)}`);
    const data = (await res.json().catch(() => null)) as HeadersResponse | null;
    if (runId !== headersRunId) return;
    if (res.status === 429) {
      resetHeadersReadout();
      setHtml(list, html`<li class="error-message">${t("headers.error")}: ${t("dns.err.rateLimit")}</li>`);
    } else if (!res.ok || !data || data.error) {
      resetHeadersReadout();
      setHtml(
        list,
        data?.error
          ? html`<li class="error-message">${t("headers.error")}: ${data.error}</li>`
          : html`<li class="error-message">${t("headers.error")}</li>`
      );
    } else {
      lastHeadersData = data;
      renderHeadersResults(data);
    }
  } catch {
    if (runId !== headersRunId) return;
    resetHeadersReadout();
    setHtml(list, html`<li class="error-message">${t("headers.error")}</li>`);
  } finally {
    if (runId === headersRunId) {
      btn.disabled = false;
      btn.textContent = t("headers.scan");
    }
  }
}

function renderHeadersResults(data: HeadersResponse): void {
  const serverParts: string[] = [];
  if (data.server) serverParts.push(`Server: ${data.server}`);
  if (data.poweredBy) serverParts.push(`Powered by: ${data.poweredBy}`);
  serverParts.push(`HTTP ${data.statusCode}`);
  document.getElementById("headers-server-info")!.textContent = serverParts.join("\u00a0· ");

  const { passed, weak, missing, total } = data.score;
  const level = missing === 0 && weak === 0 ? "pass" : data.grade === "A" || data.grade === "B" ? "warn" : "fail";

  const copyBtn = document.getElementById("headers-copy-summary-btn") as HTMLButtonElement | null;
  if (copyBtn) copyBtn.hidden = false;

  const badge = document.getElementById("headers-status")!;
  badge.hidden = false;
  badge.dataset.state = missing > 0 ? "fail" : weak > 0 ? "warn" : "pass";
  if (missing === 0 && weak === 0) {
    badge.textContent = t("headers.allPresent");
  } else if (missing > 0 && weak > 0) {
    badge.textContent = `${t("headers.nMissing", missing)} · ${t("headers.nWeak", weak)}`;
  } else if (missing > 0) {
    badge.textContent = t("headers.nMissing", missing);
  } else {
    badge.textContent = t("headers.nWeak", weak);
  }

  const gradeReadout = document.getElementById("headers-grade-readout")!;
  gradeReadout.dataset.state = level;
  const grade = document.getElementById("headers-grade")!;
  grade.textContent = data.grade;
  grade.classList.remove("placeholder");

  const countReadout = document.getElementById("headers-count-readout")!;
  countReadout.dataset.state = level;
  const count = document.getElementById("headers-count")!;
  count.textContent = String(passed);
  count.classList.remove("placeholder");
  document.getElementById("headers-total")!.textContent = `/ ${total}`;
  document.getElementById("headers-meter")!.style.width = `${((passed + weak * 0.5) / total) * 100}%`;

  renderVerdict(
    "headers-verdict",
    level,
    level === "pass" ? t("verdict.headersPass") : level === "warn" ? t("verdict.headersWarn") : t("verdict.headersFail"),
    data.url
  );

  const redirectEl = document.getElementById("headers-redirect-chain");
  if (redirectEl) {
    const chain = data.redirectChain ?? [];
    if (chain.length > 0) {
      redirectEl.hidden = false;
      const hops = [...chain.map((h) => `${h.url} (${h.status})`), `${data.url} (${data.statusCode})`].join(" → ");
      setHtml(redirectEl, html`<span class="readout-label">${t("headers.redirectChain")}</span><span class="mono">${hops}</span>`);
    } else {
      redirectEl.hidden = true;
      redirectEl.innerHTML = "";
    }
  }

  setHtml(document.getElementById("headers-check-results")!, html`${data.checks.map((check) => {
    const descKey = `headers.desc.${check.key}`;
    const translated = t(descKey);
    const desc = translated === descKey ? check.desc : translated;
    const state = !check.graded
      ? (check.present ? "seen" : "standby")
      : check.status;
    const reasonText = check.reasonKey
      ? (check.reasonArg !== undefined ? t(check.reasonKey, check.reasonArg) : t(check.reasonKey))
      : null;
    const fixSnippet = check.graded && (check.status === "fail" || check.status === "warn")
      ? HEADER_FIX_SNIPPETS[check.key]
      : undefined;
    const value = check.present
      ? html`<span class="header-value" data-tooltip="${check.value}">${check.value}</span>`
      : html`<span class="test-result">${t(
          !check.graded ? "headers.notSet"
          : check.status === "pass" ? "headers.viaCsp"
          : "headers.missing"
        )}</span>`;
    return html`<li class="header-row" data-state="${state}">
      <span class="test-dot" aria-hidden="true"></span>
      <span class="header-info">
        <span class="header-name">${check.name}</span>
        <span class="header-desc">${desc}</span>
        ${reasonText ? html`<span class="header-note">${reasonText}</span>` : ""}
        ${fixSnippet ? html`<span class="header-fix"><code class="mono">${fixSnippet}</code> <button type="button" class="btn btn-ghost btn-sm" data-copy-fix="${fixSnippet}">${t("headers.copyFix")}</button></span>` : ""}
      </span>
      ${value}
    </li>`;
  })}`);

  const cookiesEl = document.getElementById("headers-cookies");
  if (cookiesEl) {
    const cookies = data.cookies ?? [];
    if (cookies.length > 0) {
      cookiesEl.hidden = false;
      setHtml(cookiesEl, html`
        <h3 class="readout-label">${t("headers.cookiesTitle")}</h3>
        <ul class="conditions">${cookies.map((c) => {
          const flags = [
            c.secure ? "Secure" : t("headers.cookieNoSecure"),
            c.httpOnly ? "HttpOnly" : t("headers.cookieNoHttpOnly"),
            c.sameSite ? `SameSite=${c.sameSite}` : t("headers.cookieNoSameSite"),
          ].join(" · ");
          return html`<li class="condition" data-state="${c.status}">
            <span class="condition-label mono">${c.name}</span>
            <span class="condition-value">${flags}</span>
          </li>`;
        })}</ul>
      `);
    } else {
      cookiesEl.hidden = true;
      cookiesEl.innerHTML = "";
    }
  }
}
