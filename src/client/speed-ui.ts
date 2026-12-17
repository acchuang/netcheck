import { SpeedTest, SERVERS, getServer, type SpeedTestResults, type SpeedTestPhase, type ServerProbeResult, setCustomServerUrl, probeServers } from "./speed-test.ts";
import { t, onLocaleChange } from "./i18n.ts";
import { onThemeChange } from "./theme.ts";
import { html, setHtml } from "./html.ts";
import { animateNumber, CF_POPS, haversineKm, suggestionCardHtml, renderVerdict, issueHeadline, hideVerdict, type VerdictLevel } from "./ui-utils.ts";
import { saveSpeedSnapshot } from "./snapshots.ts";
import { getDnsReport } from "./dns-check.ts";

function setActiveGauge(phase: string): void {
  document.querySelectorAll<HTMLElement>(".speed-readouts [data-metric]").forEach((r) => {
    r.classList.toggle("active", r.dataset.metric === phase);
  });
  // The route track runs while bytes are moving, and only then.
  const route = document.getElementById("speed-route");
  if (route) route.toggleAttribute("data-running", phase === "download" || phase === "upload");
}

// The route is only drawn as known once the server has a place and a distance;
// until then it stays hatched, and the distance reads as dashes, not a number.
function setRoute(serverText: string, km: number | null): void {
  document.getElementById("speed-server-value")!.textContent = serverText;
  document.getElementById("speed-server-dist")!.textContent = km === null ? "--- km" : `${km.toLocaleString()} km`;
  document.getElementById("speed-route")!.dataset.state = km === null ? "standby" : "seen";
}

// The You card: whose line the test runs on. Same /api/ip the DNS path reads.
let youIp: { asOrganization?: string; asn?: string; city?: string; country?: string } | null = null;

function renderYou(): void {
  const isp = youIp?.asOrganization
    ? (youIp.asn ? `${youIp.asOrganization}\u00a0· AS${youIp.asn}` : youIp.asOrganization)
    : t("station.noReading");
  document.getElementById("speed-you-isp")!.textContent = youIp ? isp : "—";
  document.getElementById("speed-you-city")!.textContent = [youIp?.city, youIp?.country].filter(Boolean).join(", ");
}

function renderServerPing(probe: ServerProbeResult | undefined): void {
  document.getElementById("speed-server-ping")!.textContent = !probe ? ""
    : probe.reachable ? `${t("speed.latency")} ${probe.latency} ms` : t("speed.server.unreachable");
}

function updateServerBadge(colo: string, userLat?: number | null, userLon?: number | null): void {
  const pop = CF_POPS[colo];
  const cityName = pop ? pop[0] : colo;
  const km = pop && userLat != null && userLon != null ? Math.round(haversineKm(userLat, userLon, pop[1], pop[2])) : null;
  setRoute(`${cityName} (${colo})`, km);
}

// Speed test
const speedGraphData: { download: { time: number; value: number }[]; upload: { time: number; value: number }[] } = {
  download: [],
  upload: [],
};

const serverLabelKeys: Record<string, string> = {
  edge: "speed.server.edge",
  "cf-speed": "speed.server.cfSpeed",
  custom: "speed.server.custom",
};

function serverLabel(id: string): string {
  const key = serverLabelKeys[id];
  if (key) return t(key);
  return getServer(id).name ?? id;
}

const serverProbeState: Record<string, ServerProbeResult> = {};
let speedTabStarted = false;
let lastProbedCustomUrl = "";

function updateServerValueLabel(): void {
  const sel = document.getElementById("speed-server-select") as HTMLSelectElement | null;
  const customRow = document.getElementById("speed-custom-url-row");
  if (!sel) return;
  setRoute(serverLabel(sel.value), null);
  customRow?.classList.toggle("hidden", sel.value !== "custom");

  // show the probed location right away if we already know it for the selected server
  const probe = serverProbeState[sel.value];
  renderServerPing(probe);
  if (probe?.colo) updateServerBadge(probe.colo, probe.lat, probe.lon);
}

// Appends a live latency badge to each <option> and disables ones that failed to probe.
function renderServerOptionLabels(): void {
  const sel = document.getElementById("speed-server-select") as HTMLSelectElement | null;
  if (!sel) return;
  Array.from(sel.options).forEach((opt) => {
    const base = serverLabel(opt.value);
    const probe = serverProbeState[opt.value];
    if (!probe) {
      opt.textContent = base;
      opt.disabled = false;
      return;
    }
    if (probe.reachable) {
      opt.textContent = `${base} (${probe.latency}ms)`;
      opt.disabled = false;
    } else {
      opt.textContent = `${base} (${t("speed.server.unreachable")})`;
      opt.disabled = opt.value !== "custom";
    }
  });
}

export async function startSpeedTab(): Promise<void> {
  if (speedTabStarted) return;
  speedTabStarted = true;

  const existingIp = getDnsReport().ip;
  if (existingIp && !existingIp.error) {
    youIp = existingIp;
    renderYou();
  } else {
    fetch("/api/ip")
      .then((res) => res.json() as Promise<NonNullable<typeof youIp>>)
      .catch(() => ({}))
      .then((ip) => { youIp = ip; renderYou(); });
  }

  // Only probe the built-in targets once the Speed tab is actually opened.
  const results = await probeServers(SERVERS.filter((s) => s.id !== "custom").map((s) => s.id));
  results.forEach((r) => { serverProbeState[r.id] = r; });
  updateServerValueLabel();
  renderServerOptionLabels();
}

export function initSpeedTest(): void {
  document.getElementById("speed-start-btn")!.addEventListener("click", runSpeedTest);
  document.getElementById("speed-cancel-btn")?.addEventListener("click", () => {
    SpeedTest.abort();
  });
  const sel = document.getElementById("speed-server-select") as HTMLSelectElement | null;
  const customInput = document.getElementById("speed-custom-url") as HTMLInputElement | null;

  // Options come from the SERVERS array; the static HTML options are just initial paint.
  if (sel) {
    const current = sel.value;
    setHtml(sel, html`${SERVERS.map((s) => html`<option value="${s.id}">${serverLabel(s.id)}</option>`)}`);
    if (Array.from(sel.options).some((o) => o.value === current)) sel.value = current;
  }

  sel?.addEventListener("change", () => updateServerValueLabel());
  updateServerValueLabel();

  customInput?.addEventListener("blur", async () => {
    const url = customInput.value.trim();
    if (!url) return;
    setCustomServerUrl(url);
    lastProbedCustomUrl = url;
    const [result] = await probeServers(["custom"]);
    serverProbeState.custom = result;
    renderServerOptionLabels();
    if (sel?.value === "custom") renderServerPing(result);
    if (sel?.value === "custom" && result.colo) updateServerBadge(result.colo, result.lat, result.lon);
  });

  onLocaleChange(() => {
    renderServerOptionLabels();
    updateServerValueLabel();
    renderYou();
  });

  onThemeChange(() => {
    cachedGraphTokens = null;
    drawSpeedGraph();
  });

  const graphCanvas = document.getElementById("speed-graph") as HTMLCanvasElement | null;
  if (graphCanvas && typeof ResizeObserver !== "undefined") {
    new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        graphCssWidth = width;
        graphCssHeight = height;
        drawSpeedGraph();
      }
    }).observe(graphCanvas);
  }
}

interface GraphTokens {
  gridColor: string;
  labelColor: string;
  fontMono: string;
  downloadColor: string;
  uploadColor: string;
}

let cachedGraphTokens: GraphTokens | null = null;
let graphCssWidth = 0;
let graphCssHeight = 0;
let graphRafId: number | null = null;

function getGraphTokens(): GraphTokens {
  if (cachedGraphTokens) return cachedGraphTokens;
  const style = getComputedStyle(document.documentElement);
  cachedGraphTokens = {
    gridColor: style.getPropertyValue("--border-subtle").trim(),
    labelColor: style.getPropertyValue("--text-tertiary").trim(),
    fontMono: style.getPropertyValue("--font-mono").trim(),
    downloadColor: style.getPropertyValue("--accent").trim(),
    uploadColor: style.getPropertyValue("--text-primary").trim(),
  };
  return cachedGraphTokens;
}

function scheduleSpeedGraph(): void {
  if (graphRafId !== null) return;
  graphRafId = requestAnimationFrame(() => {
    graphRafId = null;
    drawSpeedGraph();
  });
}

function drawSpeedGraph(): void {
  const canvas = document.getElementById("speed-graph") as HTMLCanvasElement;
  if (!canvas) return;
  const ctx = canvas.getContext("2d")!;
  const dpr = window.devicePixelRatio || 1;
  if (graphCssWidth <= 0 || graphCssHeight <= 0) {
    const rect = canvas.getBoundingClientRect();
    graphCssWidth = rect.width;
    graphCssHeight = rect.height;
  }
  const w = graphCssWidth;
  const h = graphCssHeight;
  if (w <= 0 || h <= 0) return;

  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const pad = { top: 10, right: 16, bottom: 24, left: 48 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.clearRect(0, 0, w, h);

  const allVals = [...speedGraphData.download, ...speedGraphData.upload].map((p) => p.value);
  if (allVals.length === 0) return;
  const maxVal = Math.max(...allVals, 1) * 1.15;

  const { gridColor, labelColor, fontMono, downloadColor, uploadColor } = getGraphTokens();

  // Grid lines
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  const gridLines = 4;
  ctx.font = `11px ${fontMono}`;
  ctx.fillStyle = labelColor;
  ctx.textAlign = "right";
  for (let i = 0; i <= gridLines; i++) {
    const y = pad.top + plotH - (i / gridLines) * plotH;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
    ctx.fillText(`${Math.round((maxVal * i) / gridLines)}`, pad.left - 6, y + 4);
  }

  function drawLine(points: { time: number; value: number }[], color: string): void {
    if (points.length < 2) return;
    const maxTime = Math.max(...speedGraphData.download.concat(speedGraphData.upload).map((p) => p.time), 1);
    const px = (p: { time: number }) => pad.left + (p.time / maxTime) * plotW;
    const py = (p: { value: number }) => pad.top + plotH - (p.value / maxVal) * plotH;

    // A plotter trace: hold each reading until the next one lands, so a
    // pause between steps shows as a flat line, never an invented slope.
    const line = new Path2D();
    points.forEach((p, i) => {
      if (i === 0) line.moveTo(px(p), py(p));
      else {
        line.lineTo(px(p), py(points[i - 1]));
        line.lineTo(px(p), py(p));
      }
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke(line);
  }

  drawLine(speedGraphData.download, downloadColor);
  drawLine(speedGraphData.upload, uploadColor);

  ctx.fillStyle = labelColor;
  ctx.textAlign = "center";
  ctx.fillText("Mbps", pad.left + 16, pad.top + plotH + 18);
}

async function runSpeedTest(): Promise<void> {
  const serverId = (document.getElementById("speed-server-select") as HTMLSelectElement | null)?.value || "cf-speed";

  if (serverId === "custom") {
    const customInput = document.getElementById("speed-custom-url") as HTMLInputElement | null;
    const url = customInput?.value.trim() || "";
    if (!url) {
      document.getElementById("speed-phase")!.textContent = t("speed.customUrlRequired");
      return;
    }
    setCustomServerUrl(url);
    if (url !== lastProbedCustomUrl || !serverProbeState.custom || !serverProbeState.custom.reachable) {
      lastProbedCustomUrl = url;
      const [result] = await probeServers(["custom"]);
      serverProbeState.custom = result;
      renderServerOptionLabels();
    }
    if (!serverProbeState.custom.reachable) {
      document.getElementById("speed-phase")!.textContent = t("speed.serverUnreachable");
      return;
    }
  }

  const btn = document.getElementById("speed-start-btn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("speed-cancel-btn") as HTMLButtonElement | null;
  btn.disabled = true;
  btn.textContent = t("speed.running");
  if (cancelBtn) cancelBtn.classList.remove("hidden");
  hideVerdict("speed-verdict");

  speedGraphData.download = [];
  speedGraphData.upload = [];
  drawSpeedGraph();

  (["download", "upload", "latency", "jitter", "bufferbloat"] as const).forEach((k) => setGauge(`speed-${k}`, null));
  document.getElementById("speed-bufferbloat")!.style.color = "";
  document.getElementById("speed-bufferbloat-bar")!.style.background = "";
  document.getElementById("speed-bufferbloat-unit")!.textContent = t("speed.grade");
  (document.getElementById("speed-bufferbloat-bar") as HTMLElement).style.width = "0%";
  setRoute(getServer(serverId).locatable === false ? serverLabel(serverId) : t("speed.detecting"), null);
  (["download", "upload", "latency", "jitter"] as const).forEach((k) => {
    (document.getElementById(`speed-${k}-bar`) as HTMLElement).style.width = "0%";
  });

  const startTime = performance.now();

  const prevValues = { download: 0, upload: 0, latency: 0, jitter: 0 };

  let results: SpeedTestResults;
  try {
    results = await SpeedTest.run((phase: SpeedTestPhase, progress: number, data: SpeedTestResults) => {
      const phaseLabel = phase === "latency" ? t("speed.measuringLatency") : phase === "download" ? t("speed.testingDownload") : t("speed.testingUpload");
      document.getElementById("speed-phase")!.textContent = `${phaseLabel}... ${progress}%`;
      (document.getElementById(`speed-${phase}-bar`) as HTMLElement).style.width = `${progress}%`;
      setActiveGauge(phase);

      if (data) {
        if (data.colo) updateServerBadge(data.colo, data.userLat, data.userLon);
        if (data.latency !== null) {
          const el = document.getElementById("speed-latency")!;
          el.classList.remove("placeholder");
          animateNumber(el, prevValues.latency, data.latency, 200, (v) => String(Math.round(v)));
          prevValues.latency = data.latency;
        }
        if (data.jitter !== null) {
          const el = document.getElementById("speed-jitter")!;
          el.classList.remove("placeholder");
          animateNumber(el, prevValues.jitter, data.jitter, 200, (v) => String(Math.round(v)));
          prevValues.jitter = data.jitter;
          (document.getElementById("speed-jitter-bar") as HTMLElement).style.width = "100%";
        }
        // results.download stays set through the upload phase; plotting it
        // there drew the download trace on across a phase it had left.
        if (phase === "download" && data.download !== null) {
          const el = document.getElementById("speed-download")!;
          el.classList.remove("placeholder");
          animateNumber(el, prevValues.download, data.download, 250, (v) => v.toFixed(1));
          prevValues.download = data.download;
          speedGraphData.download.push({ time: (performance.now() - startTime) / 1000, value: data.download });
          scheduleSpeedGraph();
        }
        if (phase === "upload" && data.upload !== null) {
          const el = document.getElementById("speed-upload")!;
          el.classList.remove("placeholder");
          animateNumber(el, prevValues.upload, data.upload, 250, (v) => v.toFixed(1));
          prevValues.upload = data.upload;
          speedGraphData.upload.push({ time: (performance.now() - startTime) / 1000, value: data.upload });
          scheduleSpeedGraph();
        }

        const canvas = document.getElementById("speed-graph");
        if (canvas) {
          const dlStr = data.download !== null ? t("speed.graphAriaDown", data.download.toFixed(1)) : "";
          const ulStr = data.upload !== null ? t("speed.graphAriaUp", data.upload.toFixed(1)) : "";
          const latStr = data.latency !== null ? t("speed.graphAriaPing", data.latency) : "";
          canvas.setAttribute("aria-label", t("speed.graphAria", [dlStr, ulStr, latStr].filter(Boolean).join(", ")));
        }
      }
    }, serverId);
  } catch (err) {
    if (cancelBtn) cancelBtn.classList.add("hidden");
    setActiveGauge("");
    btn.disabled = false;
    btn.textContent = t("speed.runBtn");
    if (err instanceof DOMException && err.name === "AbortError") {
      document.getElementById("speed-phase")!.textContent = t("speed.cancelled");
      return;
    }
    // server refused init or timed out
    document.getElementById("speed-phase")!.textContent = t("speed.serverUnreachable");
    document.getElementById("speed-server-value")!.textContent = serverLabel(serverId);
    return;
  }

  if (cancelBtn) cancelBtn.classList.add("hidden");
  setActiveGauge(""); // clear active state
  renderSpeedResults(results);
  // colo lookup failed this run (transient or non-locatable server) — don't leave the label on "detecting..."
  if (!results.colo) document.getElementById("speed-server-value")!.textContent = serverLabel(serverId);
  if (graphRafId !== null) {
    cancelAnimationFrame(graphRafId);
    graphRafId = null;
  }
  drawSpeedGraph();
  saveSpeedSnapshot();
  btn.disabled = false;
  btn.textContent = t("speed.runAgain");
}

// Dashes, dimmed: a zero or a bright dash would read as a measurement.
function setGauge(id: string, text: string | null): void {
  const el = document.getElementById(id)!;
  el.textContent = text ?? "---";
  el.classList.toggle("placeholder", text === null);
}

function renderSpeedResults(results: SpeedTestResults): void {
  setGauge("speed-download", results.download !== null ? results.download.toFixed(1) : null);
  setGauge("speed-upload", results.upload !== null ? results.upload.toFixed(1) : null);
  setGauge("speed-latency", results.latency !== null ? String(results.latency) : null);
  setGauge("speed-jitter", results.jitter !== null ? String(results.jitter) : null);
  (document.getElementById("speed-jitter-bar") as HTMLElement).style.width = results.jitter !== null ? "100%" : "0%";

  const bbGrade = SpeedTest.getBufferbloatGrade(results.bufferbloatIncrease);
  const gradeColors: Record<string, string> = { "A+": "var(--green)", A: "var(--green)", B: "var(--grade-mid)", C: "var(--amber)", D: "var(--red)", F: "var(--red)" };
  const bbEl = document.getElementById("speed-bufferbloat")!;
  bbEl.textContent = results.bufferbloatIncrease === null ? "---" : bbGrade.grade;
  bbEl.style.color = gradeColors[bbGrade.grade] || "";
  bbEl.classList.toggle("placeholder", results.bufferbloatIncrease === null);
  const dirParts: string[] = [];
  if (results.downloadBufferbloat != null) dirParts.push(`↓+${results.downloadBufferbloat}ms`);
  if (results.uploadBufferbloat != null) dirParts.push(`↑+${results.uploadBufferbloat}ms`);
  const dirText = dirParts.length > 0 ? ` (${dirParts.join(" · ")})` : "";
  document.getElementById("speed-bufferbloat-unit")!.textContent =
    results.bufferbloatIncrease !== null ? `+${results.bufferbloatIncrease}ms · ${t(bbGrade.labelKey)}${dirText}` : t("speed.grade");
  const bbBar = document.getElementById("speed-bufferbloat-bar") as HTMLElement;
  bbBar.style.width = results.bufferbloatIncrease !== null ? "100%" : "0%";
  bbBar.style.background = gradeColors[bbGrade.grade] || "";

  document.getElementById("speed-grade-label")!.textContent = t("speed.complete");
  document.getElementById("speed-phase")!.textContent =
    results.failedProbes !== null ? `${results.failedProbes}% ${t("speed.loss")}` : t("speed.compareHint");

  renderSpeedSuggestions(results);
}

// Applies locale-correct text for the speed panel's idle/finished states.
// Skipped mid-test: the progress callback owns those texts while running.
export function refreshSpeedLocaleTexts(): void {
  const btn = document.getElementById("speed-start-btn") as HTMLButtonElement;
  if (btn.disabled) return;
  if (SpeedTest.results.download !== null || SpeedTest.results.upload !== null || SpeedTest.results.latency !== null) {
    renderSpeedResults(SpeedTest.results);
    btn.textContent = t("speed.runAgain");
  } else {
    document.getElementById("speed-grade-label")!.textContent = t("speed.waiting");
    document.getElementById("speed-phase")!.textContent = t("speed.clickBegin");
    document.getElementById("speed-bufferbloat-unit")!.textContent = t("speed.grade");
    btn.textContent = t("speed.runBtn");
  }
}

// Speed suggestions
export type SpeedIssue = "bufferbloat" | "failedProbes" | "download" | "upload" | "latency" | "jitter";

export interface SpeedSuggestion {
  name: string; // i18n key prefix
  icon: string;
  tags: string[];
  url: string | null;
  fixes: SpeedIssue[];
  when: (r: {
    download: number | null;
    upload: number | null;
    latency: number | null;
    jitter: number | null;
    bufferbloat: number | null;
    failedProbes: number | null;
  }) => boolean;
}

const speedSuggestions: SpeedSuggestion[] = [
  { name: "speed.sug.qos", icon: "QoS", tags: ["bufferbloat fix", "OpenWrt", "free"],
    url: "https://openwrt.org/docs/guide-user/network/traffic-shaping/sqm",
    fixes: ["bufferbloat", "jitter"],
    when: (r) => (r.bufferbloat ?? 0) >= 60 || (r.jitter ?? 0) > 10 },
  { name: "speed.sug.ethernet", icon: "Eth", tags: ["zero cost", "lower latency", "stable"], url: null,
    fixes: ["jitter", "download", "bufferbloat"],
    when: (r) => (r.jitter ?? 0) > 5 || (r.download ?? Infinity) < 100 || (r.bufferbloat ?? 0) >= 60 },
  { name: "speed.sug.bg", icon: "BG", tags: ["quick win", "free", "common cause"], url: null,
    fixes: ["bufferbloat", "upload", "download"],
    when: (r) => (r.upload ?? Infinity) < 10 || (r.download ?? Infinity) < 50 || (r.bufferbloat ?? 0) >= 60 },
  { name: "speed.sug.isp", icon: "ISP", tags: ["line check", "modem swap", "plan upgrade"], url: null,
    fixes: ["failedProbes", "download"],
    when: (r) => (r.download ?? Infinity) < 25 || (r.failedProbes ?? 0) > 0 },
  { name: "speed.sug.wifi6e", icon: "6E", tags: ["6 GHz band", "lower latency", "more capacity"], url: null,
    fixes: ["download", "jitter"],
    when: (r) => (r.download ?? Infinity) < 200 || (r.jitter ?? 0) > 8 },
  { name: "speed.sug.warp", icon: "W+", tags: ["WireGuard", "free tier", "mobile + desktop"], url: "https://1.1.1.1",
    fixes: ["latency"],
    when: (r) => (r.latency ?? 0) > 40 },
];

export type SpeedPlan = ReturnType<typeof planSpeedSuggestions>;

export function planSpeedSuggestions(results: SpeedTestResults) {
  const dl = results.download;
  const ul = results.upload;
  const lat = results.latency;
  const jit = results.jitter;
  const bb = results.bufferbloatIncrease;
  const fp = results.failedProbes;

  const issues: { id: SpeedIssue; key: string }[] = [];
  if (bb !== null && bb >= 200) issues.push({ id: "bufferbloat", key: "speed.issueHighBb" });
  else if (bb !== null && bb >= 60) issues.push({ id: "bufferbloat", key: "speed.issueModBb" });
  if (fp !== null && fp > 0) issues.push({ id: "failedProbes", key: "speed.issueFailedProbes" });
  if (dl !== null && dl < 25) issues.push({ id: "download", key: "speed.issueSlowDl" });
  else if (dl !== null && dl < 100) issues.push({ id: "download", key: "speed.issueModDl" });
  if (ul !== null && ul < 10) issues.push({ id: "upload", key: "speed.issueSlowUl" });
  if (lat !== null && lat > 40) issues.push({ id: "latency", key: "speed.issueHighLat" });
  else if (lat !== null && lat > 20) issues.push({ id: "latency", key: "speed.issueModLat" });
  if (jit !== null && jit > 10) issues.push({ id: "jitter", key: "speed.issueHighJit" });
  else if (jit !== null && jit > 5) issues.push({ id: "jitter", key: "speed.issueModJit" });

  const level: VerdictLevel = (bb !== null && bb >= 200) || issues.length >= 3
    ? "fail"
    : issues.length > 0 ? "warn" : "pass";

  const r = { download: dl, upload: ul, latency: lat, jitter: jit, bufferbloat: bb, failedProbes: fp };
  const relevant = speedSuggestions.filter((s) => s.when(r));

  let topFix: SpeedSuggestion | null = null;
  for (const issue of issues) {
    topFix = relevant.find((s) => s.fixes.includes(issue.id)) ?? null;
    if (topFix) break;
  }
  const suggestions = (topFix ? [topFix, ...relevant.filter((s) => s !== topFix)] : relevant).slice(0, 3);

  return { issues, level, suggestions, topFix };
}

function renderSpeedSuggestions(results: SpeedTestResults): void {
  const section = document.getElementById("speed-suggestions-section")!;
  const subtitle = document.getElementById("speed-suggestions-subtitle")!;
  const grid = document.getElementById("speed-suggestions-grid")!;

  const { issues, level, suggestions, topFix } = planSpeedSuggestions(results);
  const issueLabels = issues.map((i) => t(i.key));

  if (issueLabels.length === 0) {
    subtitle.textContent = suggestions.length === 0
      ? t("speed.suggestNoAction")
      : (results.download ?? 0) >= 100 ? t("speed.suggestGreat") : t("speed.suggestDecent");
  } else {
    subtitle.textContent = t("speed.suggestIssues", issueLabels.join(", "));
  }

  const baseDetail = t(
    "verdict.speedDetail",
    SpeedTest.formatSpeed(results.download),
    SpeedTest.formatSpeed(results.upload),
    results.latency ?? "—",
    results.jitter ?? "—"
  );
  const detail = results.bufferbloatIncrease !== null
    ? `${baseDetail} ${t("verdict.speedDetailBb", results.bufferbloatIncrease, SpeedTest.getBufferbloatGrade(results.bufferbloatIncrease).grade)}`
    : baseDetail;
  renderVerdict(
    "speed-verdict",
    level,
    issueLabels.length === 0 ? t("verdict.speedPass") : issueHeadline(issueLabels),
    detail,
    SpeedTest.getGrade(results.download).grade
  );

  setHtml(grid, html`${suggestions.map((s) => suggestionCardHtml(s, s === topFix, "speed.noSetup"))}`);

  section.classList.add("visible");
}
