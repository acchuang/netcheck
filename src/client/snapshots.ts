import { SpeedTest } from "./speed-test.ts";
import { loadHistory, persistHistory, confirmAction } from "./ui-utils.ts";
import { html, setHtml, type Safe } from "./html.ts";
import { onLocaleChange, t } from "./i18n.ts";

interface Snapshot {
  ts: number;
  download: number | null;
  upload: number | null;
  latency: number | null;
  jitter: number | null;
  bufferbloatIncrease?: number | null;
  bufferbloatGrade?: string | null;
  dlBb?: number | null;
  ulBb?: number | null;
  server?: string | null;
  colo: string | null;
}

const KEY = "netcheck-snapshots";
const MAX = 20;

export function initSnapshots(): void {
  const clearBtn = document.getElementById("snapshot-clear-btn")!;
  clearBtn.addEventListener("click", clearSnapshots);

  renderSnapshotHistory();
  onLocaleChange(renderSnapshotHistory);
}

export function saveSpeedSnapshot(): void {
  const r = SpeedTest.results;
  if (r.download === null && r.upload === null && r.latency === null) return;
  const snapshots = loadHistory<Snapshot>(KEY);
  const bufferbloatGrade = r.bufferbloatIncrease !== null
    ? SpeedTest.getBufferbloatGrade(r.bufferbloatIncrease).grade
    : null;
  snapshots.push({
    ts: Date.now(),
    download: r.download,
    upload: r.upload,
    latency: r.latency,
    jitter: r.jitter,
    bufferbloatIncrease: r.bufferbloatIncrease,
    bufferbloatGrade,
    dlBb: r.downloadBufferbloat ?? null,
    ulBb: r.uploadBufferbloat ?? null,
    server: r.serverId ? String(r.serverId).slice(0, 24) : null,
    colo: r.colo ? String(r.colo).slice(0, 32) : null,
  });
  persistHistory(KEY, snapshots, MAX);
  renderSnapshotHistory();
}

function clearSnapshots(): void {
  confirmAction(document.getElementById("snapshot-clear-btn") as HTMLButtonElement | null, () => {
    try {
      localStorage.removeItem(KEY);
    } catch {
      /* private mode */
    }
    renderSnapshotHistory();
  });
}

function fmtDelta(cur: number | null, prev: number | null, unit: string, lowerBetter = false): Safe | string {
  if (cur === null || prev === null) return `—`;
  const d = cur - prev;
  if (Math.abs(d) < 0.05) return html`<span class="snap-delta same">±0 ${unit}</span>`;
  const good = lowerBetter ? d < 0 : d > 0;
  const sign = d > 0 ? "+" : "";
  const cls = good ? "good" : "bad";
  return html`<span class="snap-delta ${cls}">${sign}${d.toFixed(1)} ${unit}</span>`;
}

function renderSnapshotHistory(): void {
  const section = document.getElementById("snapshot-section")!;
  const list = document.getElementById("snapshot-list")!;
  const snapshots = loadHistory<Snapshot>(KEY);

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
      const time = date.toLocaleString(document.documentElement.lang, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      const prev = snapshots.length - 1 - i > 0 ? snapshots[snapshots.length - 2 - i] : null;
      const isLatest = i === 0;

      const dlDelta = isLatest && prev ? fmtDelta(s.download, prev.download, "Mbps") : "";
      const ulDelta = isLatest && prev ? fmtDelta(s.upload, prev.upload, "Mbps") : "";
      const latDelta = isLatest && prev ? fmtDelta(s.latency, prev.latency, "ms", true) : "";
      const bbDelta = isLatest && prev && s.bufferbloatIncrease != null && prev.bufferbloatIncrease != null
        ? fmtDelta(s.bufferbloatIncrease, prev.bufferbloatIncrease, "ms", true)
        : "";
      const bbDir = s.dlBb != null && s.ulBb != null ? ` (↓+${s.dlBb}/↑+${s.ulBb})` : "";
      const bbText = s.bufferbloatIncrease != null && s.bufferbloatGrade
        ? html`${t("speed.bbShort")} ${s.bufferbloatGrade} (+${s.bufferbloatIncrease}ms${bbDir}) ${bbDelta}`
        : "—";
      const dest = [s.server, s.colo].filter(Boolean).join(" · ") || "—";

      return html`<div class="snap-row${isLatest ? " latest" : ""}">
        <span class="snap-time">${time}</span>
        <span class="snap-val">${SpeedTest.formatSpeed(s.download)} ${dlDelta}</span>
        <span class="snap-val">${SpeedTest.formatSpeed(s.upload)} ${ulDelta}</span>
        <span class="snap-val">${s.latency !== null ? `${s.latency}ms` : "—"} ${latDelta}</span>
        <span class="snap-val">${bbText}</span>
        <span class="snap-val snap-colo">${dest}</span>
      </div>`;
    })}`);
}
