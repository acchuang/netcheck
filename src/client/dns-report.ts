import type { ResolverInfo } from "../shared/resolvers.ts";
import type { Tell } from "../shared/tells.ts";
import { ipFamily } from "../shared/ip-classify.ts";
import { t } from "./i18n.ts";
import { CF_POPS } from "./ui-utils.ts";

export interface ResolverResult extends ResolverInfo {
  reachable: boolean;
  /** Median warm round trip from the browser; null when only the Worker reached it. */
  latency: number | null;
  /** First browser query, including DoH lookup, TCP and TLS setup. */
  coldLatency?: number | null;
  /** null when the probe couldn't reach a verdict. */
  validatesDnssec: boolean | null;
  /** Extended DNS Error explaining the SERVFAIL, when the resolver sends one. */
  dnssecDetail: string | null;
  forwardsEcs: boolean | null;
  ecsSubnet: string | null;
  egressIp: string | null;
  filtering: boolean;
  /** True once a browser-side probe replaced the Worker's numbers for this row. */
  measuredFromBrowser?: boolean;
}

export function blankResult(resolver: ResolverInfo): ResolverResult {
  return {
    ...resolver,
    reachable: false,
    latency: null,
    validatesDnssec: null,
    dnssecDetail: null,
    forwardsEcs: null,
    ecsSubnet: null,
    egressIp: null,
    filtering: false,
  };
}

export type SecurityStatus = "pass" | "warn" | "fail" | "info";
export type SecurityCheckId = "dnssec" | "doh" | "ecs" | "malware" | "webrtc" | "lan";

// Stores identifiers + i18n keys (not display strings) so locale switches
// can re-render the card without re-running the checks.
export interface SecurityCheck {
  id: SecurityCheckId;
  status: SecurityStatus;
  detailKey: string;
  detailArg?: string;
}

export interface IpData {
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  asOrganization?: string;
  asn?: string;
  timezone?: string;
  colo?: string;
  httpProtocol?: string;
  tlsVersion?: string;
  tlsCipher?: string;
  clientTcpRtt?: number;
  error?: string;
}

export interface ProbeResult {
  resolvers: { ip: string; ecs: string | null; count: number }[];
  /** The nameserver could not be read at all — not the same as seeing nothing. */
  unreachable?: boolean;
  /** Read-back failed partway; the list is what arrived before it did. */
  incomplete?: boolean;
}

/**
 * Everything one station run has observed. The UI renders from this, and so
 * will the export, so what's on screen and what's in the report can't drift.
 * Unset fields mean "not seen yet"; they are never filled with a guess.
 */
export interface DnsReport {
  ip: IpData | null;
  /** undefined = not yet probed. */
  ipv4: string | null | undefined;
  /** undefined = not yet probed. */
  ipv6: string | null | undefined;
  resolvers: ResolverResult[] | null;
  /** undefined = probe still running, null = this deployment has no probe. */
  probe: ProbeResult | null | undefined;
  security: SecurityCheck[] | null;
  tells: Tell[] | null;
  clientHeaders: Record<string, string> | null;
}

export function emptyReport(): DnsReport {
  return { ip: null, ipv4: undefined, ipv6: undefined, resolvers: null, probe: undefined, security: null, tells: null, clientHeaders: null };
}

// --- Rows ---
// The screen and the export both render from these, so a row's status and
// wording can only be decided in one place.

export type RowStatus = "pass" | "warn" | "fail" | "info";

export interface DnsRow {
  status: RowStatus;
  label: string;
  value: string;
  sublabel?: string;
}

const DASH = "—";

export function ipFields(ip: IpData | null, ipv4?: string | null) {
  const pop = ip?.colo ? CF_POPS[ip.colo] : null;
  const resolvedV4 = ipv4 !== undefined
    ? ipv4
    : ip?.ip && ipFamily(ip.ip) === 4 ? ip.ip : null;
  return {
    ip: resolvedV4 || DASH,
    location: [ip?.city, ip?.region, ip?.country].filter(Boolean).join(", ") || DASH,
    asn: ip?.asOrganization ? (ip.asn ? `${ip.asOrganization} (AS${ip.asn})` : ip.asOrganization) : DASH,
    timezone: ip?.timezone || DASH,
    colo: pop ? `${pop[0]} (${ip!.colo})` : ip?.colo || DASH,
    http: ip?.httpProtocol || DASH,
    tls: ip?.tlsVersion || DASH,
    tlsCipher: ip?.tlsCipher || DASH,
  };
}

export interface ResolverRow {
  status: RowStatus;
  reachable: boolean;
  name: string;
  ip: string;
  badges: { text: string; kind: "pass" | "leak" | "filter" }[];
  egressIp: string | null;
  value: string;
  /** The label as plain text, the way a reader of the export sees it. */
  label: string;
}

export function resolverRows(resolvers: ResolverResult[]): ResolverRow[] {
  const reachable = resolvers.filter((r) => r.reachable);
  if (reachable.length === 0) return [];
  const timed = reachable.filter((r) => r.latency !== null);
  const fastest = timed.length ? timed.reduce((a, b) => (a.latency! <= b.latency! ? a : b)) : null;

  const up = reachable.map((r): ResolverRow => {
    const badges: ResolverRow["badges"] = [];
    if (r.validatesDnssec === true) badges.push({ text: "DNSSEC", kind: "pass" });
    if (r.validatesDnssec === false) badges.push({ text: "NO DNSSEC", kind: "leak" });
    if (r.forwardsEcs === true) badges.push({ text: "ECS", kind: "filter" });
    if (r.filtering) badges.push({ text: "Filtering", kind: "filter" });
    return {
      status: r === fastest ? "pass" : "info",
      reachable: true,
      name: r.name,
      ip: r.ip,
      badges,
      egressIp: r.egressIp,
      value: r.latency === null
        ? t("dns.reachedFromEdge")
        : r.coldLatency != null
          ? t("dns.latencyWarmCold", r.latency, r.coldLatency)
          : `${r.latency}ms`,
      label: [r.name, r.ip, ...badges.map((b) => b.text)].join(" "),
    };
  });
  const down = resolvers.filter((r) => !r.reachable).map((r): ResolverRow => ({
    status: "fail",
    reachable: false,
    name: r.name,
    ip: r.ip,
    badges: [],
    egressIp: null,
    value: t("dns.unreachable"),
    label: `${r.name} (${r.ip})`,
  }));
  return [...up, ...down];
}

export interface EcsView {
  known: ResolverResult[];
  forwarding: ResolverResult[];
  /** Only a browser-side probe sees the visitor's own subnet; the Worker's would be Cloudflare's edge. */
  leakedSubnet: string | null;
  rows: DnsRow[];
}

export function ecsView(resolvers: ResolverResult[]): EcsView {
  const known = resolvers.filter((r) => r.reachable && r.forwardsEcs !== null);
  const forwarding = known.filter((r) => r.forwardsEcs);
  return {
    known,
    forwarding,
    leakedSubnet: known.find((r) => r.measuredFromBrowser && r.ecsSubnet)?.ecsSubnet ?? null,
    rows: known.map((r) => ({
      // A property of each public resolver, not of the visitor's own path. Only the
      // probe's "ecs" security check can say the visitor is exposed.
      status: r.forwardsEcs ? "info" : "pass",
      label: r.name,
      value: r.forwardsEcs
        ? (r.measuredFromBrowser && r.ecsSubnet ? r.ecsSubnet : t("dns.ecsYes"))
        : t("dns.ecsNo"),
    })),
  };
}

/** `wrapSubnet` lets the screen style the subnet; the export leaves it plain. */
export function ecsSummary(e: EcsView, wrapSubnet: (subnet: string) => string = (s) => s): string {
  if (e.known.length === 0) return t("dns.ecsUnknown");
  if (e.leakedSubnet) return t("dns.ecsLeaking", wrapSubnet(e.leakedSubnet));
  if (e.forwarding.length > 0) return t("dns.ecsForwardOnly", String(e.forwarding.length), String(e.known.length));
  return t("dns.ecsNone");
}

export function securityRows(checks: SecurityCheck[]): DnsRow[] {
  return checks.map((c) => ({
    status: c.status,
    label: t(`dns.check.${c.id}`),
    value: "",
    sublabel: c.detailArg !== undefined ? t(c.detailKey, c.detailArg) : t(c.detailKey),
  }));
}

const TELL_STATUS: Record<Tell["status"], RowStatus> = { ok: "pass", warn: "warn", info: "info", unknown: "info" };

export function tellRows(tells: Tell[]): DnsRow[] {
  return tells.map((x) => ({
    status: TELL_STATUS[x.status],
    label: t(`tell.${x.id}`),
    // The value slot names the layer: when a site gets to read this, not a verdict.
    value: t(`tell.layer.${x.layer}`),
    sublabel: t(`tell.${x.id}.${x.status}`, x.network ?? "", x.browser ?? ""),
  }));
}

export function clientHeaderRows(headers: Record<string, string>): DnsRow[] {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;

  const gpc = lower["sec-gpc"];
  const dnt = lower["dnt"];
  const ua = lower["user-agent"];
  const chUa = lower["sec-ch-ua"];
  const chPlat = lower["sec-ch-ua-platform"];
  const acceptLang = lower["accept-language"];
  const acceptEnc = lower["accept-encoding"];

  const rows: DnsRow[] = [
    {
      status: gpc === "1" ? "pass" : "info",
      label: "Sec-GPC",
      value: gpc === "1" ? t("dns.ch.enabled") : t("dns.ch.notSent"),
    },
    {
      status: "info",
      label: "DNT",
      value: dnt ? dnt : t("dns.ch.notSent"),
    },
    {
      status: "info",
      label: "User-Agent",
      value: ua || DASH,
    },
  ];

  if (chUa || chPlat) {
    rows.push({
      status: "info",
      label: "Client Hints",
      value: [chPlat, chUa].filter(Boolean).join(" · "),
    });
  }

  rows.push(
    { status: "info", label: "Accept-Language", value: acceptLang || DASH },
    { status: "info", label: "Accept-Encoding", value: acceptEnc || DASH }
  );

  return rows;
}
