import { t, onLocaleChange } from "./i18n.ts";
import { html, setHtml, type Safe } from "./html.ts";
import { createCheckItem } from "./ui-utils.ts";
import { RR_NAMES } from "../shared/dns-wire.ts";
import { evaluateEmailHealth, type EmailHealthInput, type EmailHealthItem } from "../shared/email-health.ts";
import { DnsCheck } from "./dns-check.ts";

let lastLookup: { domain: string; data: Record<string, any> } | null = null;
let lastCompare: { domain: string; type: string; results: CompareResult[] } | null = null;
let lastHealth: EmailHealthInput | null = null;
let lookupRunId = 0;
let compareRunId = 0;
let healthRunId = 0;

onLocaleChange(() => {
  if (lastLookup) renderLookupResults(lastLookup.domain, lastLookup.data);
  if (lastCompare) renderCompareResults(lastCompare.domain, lastCompare.type, lastCompare.results);
  if (lastHealth) renderHealthResults(lastHealth);
});

interface CompareResult {
  name: string;
  ok: boolean;
  ips: string[];
  latency?: number | null;
  ttl?: number | null;
}

function bindCopyButton(btn: HTMLButtonElement | null, getText: () => string): void {
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const text = getText();
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      btn.textContent = t("dns.copied");
      btn.classList.add("btn-copied");
      setTimeout(() => {
        btn.textContent = t("tools.copySummary");
        btn.classList.remove("btn-copied");
      }, 2000);
    } catch { /* ignore clipboard errors */ }
  });
}

export async function runDnsCompare(): Promise<void> {
  const domain = (document.getElementById("dns-compare-domain") as HTMLInputElement).value.trim();
  const type = (document.getElementById("dns-compare-type") as HTMLSelectElement | null)?.value || "A";
  if (!domain) return;

  const runId = ++compareRunId;
  const container = document.getElementById("dns-compare-results")!;
  container.classList.remove("hidden");
  setHtml(container, html`<p class="info-muted">${t("dns.comparing")}</p>`);

  try {
    const res = await fetch(`/api/dns/compare?domain=${encodeURIComponent(domain)}&type=${encodeURIComponent(type)}`);
    if (runId !== compareRunId) return;
    if (!res.ok) {
      lastCompare = null;
      const msg = res.status === 429
        ? t("dns.err.rateLimit")
        : res.status === 400
          ? t("dns.err.invalidInput")
          : t("dns.failed");
      setHtml(container, html`<p class="error-message">${msg}</p>`);
      return;
    }
    const data: unknown = await res.json();
    if (runId !== compareRunId) return;
    if (!Array.isArray(data)) {
      lastCompare = null;
      setHtml(container, html`<p class="error-message">${t("dns.failed")}</p>`);
      return;
    }
    lastCompare = { domain, type, results: data as CompareResult[] };
    renderCompareResults(domain, type, lastCompare.results);
  } catch {
    if (runId !== compareRunId) return;
    lastCompare = null;
    setHtml(container, html`<p class="error-message">${t("dns.failed")}</p>`);
  }
}

function renderCompareResults(domain: string, type: string, results: CompareResult[]): void {
  const container = document.getElementById("dns-compare-results")!;
  container.classList.remove("hidden");

  const sig = (r: CompareResult) => r.ips.join(",");
  const answering = results.filter((r) => r.ok && r.ips.length > 0);
  const counts = new Map<string, number>();
  answering.forEach((r) => counts.set(sig(r), (counts.get(sig(r)) || 0) + 1));
  const majority = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const allAgree = answering.length > 0 && answering.every((r) => sig(r) === majority);

  setHtml(container, html`
    <div class="tool-result-head">
      <p class="info-muted">${t(allAgree ? "dns.compareAllMatch" : "dns.compareMismatch")}</p>
      <button type="button" class="btn btn-ghost btn-sm" id="dns-compare-copy-btn">${t("tools.copySummary")}</button>
    </div>
  `);
  results.forEach((r) => {
    let status: "pass" | "warn" | "fail";
    let value: string;
    if (!r.ok) { status = "fail"; value = t("dns.compareUnreachable"); }
    else if (r.ips.length === 0) { status = "warn"; value = t("dns.compareNoAnswerType", type); }
    else { status = sig(r) === majority ? "pass" : "warn"; value = r.ips.join(", "); }
    const meta: string[] = [];
    if (r.latency != null) meta.push(`${r.latency}ms`);
    if (r.ttl != null) meta.push(`TTL ${r.ttl}s`);
    container.appendChild(createCheckItem(status, r.name, value, meta.length ? meta.join(" · ") : undefined));
  });

  bindCopyButton(document.getElementById("dns-compare-copy-btn") as HTMLButtonElement | null, () => {
    const lines = [`DNS Compare (${domain} ${type})`];
    for (const r of results) {
      const val = !r.ok ? "unreachable" : r.ips.length ? r.ips.join(", ") : "no answer";
      lines.push(`- ${r.name}: ${val}${r.latency != null ? ` (${r.latency}ms)` : ""}`);
    }
    return lines.join("\n");
  });
}

export async function runDomainHealthCheck(): Promise<void> {
  const domain = (document.getElementById("dns-health-domain") as HTMLInputElement).value.trim();
  const selector = (document.getElementById("dns-health-selector") as HTMLInputElement).value.trim();
  if (!domain) return;

  const runId = ++healthRunId;
  const container = document.getElementById("dns-health-results")!;
  container.classList.remove("hidden");
  setHtml(container, html`<p class="info-muted">${t("dns.healthChecking")}</p>`);

  try {
    const qs = new URLSearchParams({ domain });
    if (selector) qs.set("selector", selector);
    const res = await fetch(`/api/dns/health?${qs.toString()}`, { signal: AbortSignal.timeout(8000) });
    if (runId !== healthRunId) return;
    if (!res.ok) {
      lastHealth = null;
      const msg = res.status === 429
        ? t("dns.err.rateLimit")
        : res.status === 400
          ? t("dns.err.invalidInput")
          : t("dns.failed");
      setHtml(container, html`<p class="error-message">${msg}</p>`);
      return;
    }
    const data = (await res.json()) as EmailHealthInput;
    if (runId !== healthRunId) return;
    lastHealth = data;
    renderHealthResults(data);
  } catch {
    if (runId !== healthRunId) return;
    lastHealth = null;
    setHtml(container, html`<p class="error-message">${t("dns.failed")}</p>`);
  }
}

function itemLabel(item: EmailHealthItem): string {
  return item.id === "nxdomain" ? item.labelKey : t(item.labelKey);
}

function itemValue(item: EmailHealthItem): string {
  return item.valueArgs ? t(item.valueKey, ...item.valueArgs) : t(item.valueKey);
}

function renderHealthResults(input: EmailHealthInput): void {
  const container = document.getElementById("dns-health-results")!;
  const items = evaluateEmailHealth(input);
  setHtml(container, html`
    <div class="tool-result-head">
      <span class="info-muted">${input.domain}</span>
      <button type="button" class="btn btn-ghost btn-sm" id="dns-health-copy-btn">${t("tools.copySummary")}</button>
    </div>
  `);

  for (const item of items) {
    container.appendChild(createCheckItem(item.status, itemLabel(item), itemValue(item), item.sublabel));
  }

  bindCopyButton(document.getElementById("dns-health-copy-btn") as HTMLButtonElement | null, () => {
    const lines = [`Domain Email Health (${input.domain})`];
    for (const item of items) {
      lines.push(`- ${itemLabel(item)} [${item.status}]: ${itemValue(item)}${item.sublabel ? ` — ${item.sublabel}` : ""}`);
    }
    return lines.join("\n");
  });
}

export async function runDnsLookup(): Promise<void> {
  const domain = (document.getElementById("dns-lookup-domain") as HTMLInputElement).value.trim();
  const type = (document.getElementById("dns-lookup-type") as unknown as HTMLSelectElement).value;
  if (!domain) return;

  const runId = ++lookupRunId;
  const resultsEl = document.getElementById("dns-lookup-results")!;
  const tableEl = document.getElementById("dns-lookup-table")!;
  const outputEl = document.getElementById("dns-lookup-output")!;
  resultsEl.classList.remove("hidden");
  setHtml(tableEl, html`<p class="info-muted">${t("dns.lookupLoading")}</p>`);
  outputEl.textContent = "...";

  const allData: Record<string, any> = type === "ALL"
    ? await DnsCheck.lookupAllDns(domain)
    : { [type]: await DnsCheck.lookupDns(domain, type) };

  if (runId !== lookupRunId) return;
  lastLookup = { domain, data: allData };
  renderLookupResults(domain, allData);
}

function renderLookupResults(domain: string, allData: Record<string, any>): void {
  const tableEl = document.getElementById("dns-lookup-table")!;
  const outputEl = document.getElementById("dns-lookup-output")!;

  const rows: Safe[] = [];
  for (const [recType, data] of Object.entries(allData)) {
    const answers = data?.Answer || [];
    for (const rec of answers) {
      const typeName = RR_NAMES[rec.type] ?? recType;
      rows.push(html`<tr><td><span class="dns-type-badge">${typeName}</span></td><td class="mono">${rec.name || domain}</td><td class="mono">${rec.data}</td><td>${rec.TTL}s</td></tr>`);
    }
    if (data?.error && answers.length === 0) {
      rows.push(html`<tr><td><span class="dns-type-badge">${recType}</span></td><td class="mono">${domain}</td><td colspan="2" style="color: var(--red); font-size: 13px;">${data.error}</td></tr>`);
    }
  }

  if (rows.length === 0) {
    rows.push(html`<tr><td colspan="4" class="info-muted" style="text-align:center;padding:16px">${t("dns.noRecords")}</td></tr>`);
  }

  setHtml(tableEl, html`<table class="dns-table"><thead><tr><th>${t("dns.table.type")}</th><th>${t("dns.table.name")}</th><th>${t("dns.table.value")}</th><th>${t("dns.table.ttl")}</th></tr></thead><tbody>${rows}</tbody></table>`);
  outputEl.textContent = JSON.stringify(allData, null, 2);
}
