import { dohVerdict } from "../shared/ip-classify.ts";
import { getDnsReport } from "./dns-check.ts";
import type { DnsReport, SecurityStatus } from "./dns-report.ts";
import { html, setHtml, type Safe } from "./html.ts";
import { onLocaleChange, t } from "./i18n.ts";
import { confirmAction, loadHistory, persistHistory } from "./ui-utils.ts";

export interface DnsSnapshot {
  ts: number;
  ip: string | null;
  asn: string | null;
  colo: string | null;
  resolver: string | null;
  fastestMs: number | null;
  fastestName: string | null;
  checks: Record<string, SecurityStatus>;
  issuesCount: number;
}

export interface DnsSnapshotDiff {
  ipChanged: boolean;
  resolverChanged: boolean;
  fastestDeltaMs: number | null;
  checkChanges: { id: string; from: SecurityStatus; to: SecurityStatus }[];
}

const KEY = "netcheck-dns-history";
const MAX = 20;
const TRACKED_CHECKS = ["dnssec", "doh", "ecs", "malware", "webrtc"] as const;

export function buildDnsSnapshot(report: DnsReport, ts = Date.now()): DnsSnapshot | null {
  const hasIp = Boolean(report.ip && !report.ip.error && report.ip.ip);
  const security = report.security ?? [];
  if (!hasIp && security.length === 0) return null;

  const ip = hasIp ? report.ip!.ip! : (report.ipv4 ?? report.ipv6 ?? null);
  const asn = report.ip?.asOrganization
    ? `${report.ip.asOrganization}${report.ip.asn ? ` (AS${report.ip.asn})` : ""}`
    : null;
  const colo = report.ip?.colo ?? null;

  let resolver: string | null = null;
  if (report.probe && !report.probe.unreachable && report.probe.resolvers.length > 0) {
    const v = dohVerdict(report.probe.resolvers, {
      ipv4: report.ipv4 ?? null,
      ipv6: report.ipv6 ?? null,
    });
    resolver = v.kind === "encrypted"
      ? v.operator
      : report.probe.resolvers[0].ip;
  }

  const timed = (report.resolvers ?? []).filter((r) => r.reachable && r.latency !== null);
  const fastest = timed.length > 0
    ? timed.reduce((a, b) => (a.latency! <= b.latency! ? a : b))
    : null;

  const checks: Record<string, SecurityStatus> = {};
  let issuesCount = 0;
  for (const c of security) {
    if ((TRACKED_CHECKS as readonly string[]).includes(c.id)) {
      checks[c.id] = c.status;
      if (c.status === "warn" || c.status === "fail") issuesCount++;
    }
  }

  return {
    ts,
    ip,
    asn,
    colo,
    resolver,
    fastestMs: fastest?.latency ?? null,
    fastestName: fastest?.name ?? null,
    checks,
    issuesCount,
  };
}

export function diffDnsSnapshots(cur: DnsSnapshot, prev: DnsSnapshot): DnsSnapshotDiff {
  const checkChanges: { id: string; from: SecurityStatus; to: SecurityStatus }[] = [];
  const bothProbed = Boolean(prev.checks.doh && cur.checks.doh);
  for (const id of TRACKED_CHECKS) {
    const from = prev.checks[id] ?? (id === "ecs" && bothProbed ? "pass" : undefined);
    const to = cur.checks[id] ?? (id === "ecs" && bothProbed ? "pass" : undefined);
    if (from && to && from !== to) {
      checkChanges.push({ id, from, to });
    }
  }
  return {
    ipChanged: cur.ip !== prev.ip,
    resolverChanged: cur.resolver !== prev.resolver,
    fastestDeltaMs: cur.fastestMs !== null && prev.fastestMs !== null ? cur.fastestMs - prev.fastestMs : null,
    checkChanges,
  };
}

export function isSameDnsSnapshot(a: DnsSnapshot, b: DnsSnapshot): boolean {
  if (a.ip !== b.ip || a.resolver !== b.resolver || a.colo !== b.colo) return false;
  if (a.issuesCount !== b.issuesCount) return false;
  for (const id of TRACKED_CHECKS) {
    if (a.checks[id] !== b.checks[id]) return false;
  }
  if (a.fastestMs !== null && b.fastestMs !== null) {
    if (Math.abs(a.fastestMs - b.fastestMs) >= 5) return false;
  } else if (a.fastestMs !== b.fastestMs) {
    return false;
  }
  return true;
}

export function initDnsHistory(): void {
  document.getElementById("dns-history-clear-btn")?.addEventListener("click", clearDnsHistory);
  renderDnsHistory();
  onLocaleChange(renderDnsHistory);
}

export function saveDnsSnapshot(report: DnsReport = getDnsReport()): void {
  const snap = buildDnsSnapshot(report);
  if (!snap) return;
  const snapshots = loadHistory<DnsSnapshot>(KEY);
  const last = snapshots[snapshots.length - 1];
  if (last && isSameDnsSnapshot(snap, last)) return;
  snapshots.push(snap);
  persistHistory(KEY, snapshots, MAX);
  renderDnsHistory();
}

function clearDnsHistory(): void {
  confirmAction(document.getElementById("dns-history-clear-btn") as HTMLButtonElement | null, () => {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* private mode */
    }
    renderDnsHistory();
  });
}

function fmtLatencyDelta(cur: number | null, prev: number | null): Safe | string {
  if (cur === null || prev === null) return "";
  const d = cur - prev;
  if (Math.abs(d) < 1) return html`<span class="snap-delta same">±0 ms</span>`;
  const cls = d < 0 ? "good" : "bad";
  const sign = d > 0 ? "+" : "";
  return html`<span class="snap-delta ${cls}">${sign}${d} ms</span>`;
}

function statusOrder(s: SecurityStatus): number {
  return s === "pass" ? 2 : s === "warn" ? 1 : s === "fail" ? 0 : 1;
}

function renderDnsHistory(): void {
  const section = document.getElementById("dns-history-section");
  const list = document.getElementById("dns-history-list");
  if (!section || !list) return;

  const snapshots = loadHistory<DnsSnapshot>(KEY);
  if (snapshots.length === 0) {
    section.hidden = true;
    list.innerHTML = "";
    return;
  }

  section.hidden = false;
  setHtml(list, html`${snapshots
    .slice()
    .reverse()
    .map((s, i) => {
      const date = new Date(s.ts);
      const time = date.toLocaleString(document.documentElement.lang, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      const prev = snapshots.length - 1 - i > 0 ? snapshots[snapshots.length - 2 - i] : null;
      const isLatest = i === 0;
      const diff = isLatest && prev ? diffDnsSnapshots(s, prev) : null;

      const deltaLatency = isLatest && prev ? fmtLatencyDelta(s.fastestMs, prev.fastestMs) : "";
      const resolverLabel = s.resolver ?? t("dns.snap.resolverUnknown");
      const resolverDelta = diff?.resolverChanged
        ? html`<span class="snap-delta">${prev?.resolver ?? t("dns.snap.resolverUnknown")} → ${resolverLabel}</span>`
        : "";
      const checkDelta = diff && diff.checkChanges.length > 0
        ? diff.checkChanges.map((c) => {
            const cls = statusOrder(c.to) > statusOrder(c.from) ? "good" : "bad";
            return html`<span class="snap-delta ${cls}">${c.id.toUpperCase()}: ${t(`state.${c.from}`)}→${t(`state.${c.to}`)}</span>`;
          })
        : "";

      const statusState = s.checks.webrtc === "fail"
        ? "fail"
        : s.issuesCount > 0
          ? "warn"
          : "pass";
      const issueLabel = s.issuesCount === 0
        ? t("dns.snap.clean")
        : s.issuesCount === 1
          ? t("verdict.oneIssue")
          : t("verdict.issues", s.issuesCount);

      return html`<div class="snap-row dns-snap-row${isLatest ? " latest" : ""}">
        <span class="snap-time">${time}</span>
        <span class="snap-val">${s.ip ?? "—"}</span>
        <span class="snap-val">${resolverLabel} ${resolverDelta}</span>
        <span class="snap-val">${s.fastestMs !== null ? `${s.fastestMs}ms` : "—"} ${deltaLatency}</span>
        <span class="snap-val snap-score" data-state="${statusState}">${issueLabel} ${checkDelta}</span>
        <span class="snap-val snap-colo">${s.colo ?? "—"}</span>
      </div>`;
    })}`);
}
