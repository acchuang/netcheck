import { RESOLVERS, type ResolverInfo } from "../shared/resolvers.ts";
import {
  dohQuery, parseWhoami, DNSSEC_BOGUS_DOMAIN, ECS_PROBE_DOMAIN, AD_PROBE_DOMAIN, type DnsMessage,
} from "../shared/dns-wire.ts";
import { ipScope, isIp, toReversePtrName } from "../shared/ip-classify.ts";
import { evaluateCookies, evaluateHeaders } from "../shared/headers-grade.ts";
import { rdapCountry } from "../shared/rdap.ts";
import { withHttpsScheme } from "../shared/url.ts";

/**
 * Cloudflare's Rate Limiting binding. Counts across every isolate in every
 * colo, which is the part an in-process Map can't do. `limit()` is the whole
 * surface: the budget itself lives in wrangler.toml.
 */
interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  PROBE_SERVER_URL?: string;
  PROBE_SECRET?: string;
  PROBE_ZONE?: string;
  API_RATE_LIMITER?: RateLimiterBinding;
  PROBE_RATE_LIMITER?: RateLimiterBinding;
  [key: string]: unknown;
}

export default {
  async fetch(request: Request, env?: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    const url = new URL(request.url);
    const clientIp = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown";

    if (url.pathname === "/api/ip") {
      return handleIpCheck(request);
    }

    if (url.pathname === "/api/dns") {
      if (await isRateLimited(env, clientIp, "dns")) return rateLimitedResponse();
      return handleDnsCheck(request);
    }

    if (url.pathname === "/api/dns/probe-result") {
      if (await isRateLimited(env, clientIp, "probe")) return rateLimitedResponse();
      return handleProbeResult(request, env);
    }

    if (url.pathname === "/api/dns/resolver-country") {
      if (await isRateLimited(env, clientIp, "dns")) return rateLimitedResponse();
      return handleResolverCountry(url);
    }

    if (url.pathname === "/api/headers") {
      return handleHeaders(request);
    }

    if (url.pathname === "/api/headers/check") {
      if (await isRateLimited(env, clientIp, "headers-check")) return rateLimitedResponse();
      return handleHeadersCheck(request);
    }

    if (url.pathname === "/api/dns/check-resolvers") {
      if (await isRateLimited(env, clientIp, "dns")) return rateLimitedResponse();
      return handleResolverCheck();
    }

    if (url.pathname === "/api/dns/compare") {
      if (await isRateLimited(env, clientIp, "dns")) return rateLimitedResponse();
      return handleDnsCompare(url);
    }

    if (url.pathname === "/api/dns/health") {
      if (await isRateLimited(env, clientIp, "dns")) return rateLimitedResponse();
      return handleDnsHealth(url);
    }

    if (url.pathname === "/api/speedtest/ping") {
      const cf = getCf(request);
      const colo = cf.colo || "";
      return new Response("pong", {
        headers: {
          ...corsHeaders(),
          "Content-Type": "text/plain",
          "x-colo": colo,
          "x-lat": cf?.latitude || "",
          "x-lon": cf?.longitude || "",
          "Access-Control-Expose-Headers": "x-colo, x-lat, x-lon",
        },
      });
    }

    if (url.pathname === "/api/speedtest/down") {
      const asked = Math.min(Math.max(parseInt(url.searchParams.get("bytes") || "0", 10) || 0, 0), MAX_DOWNLOAD_BYTES);
      if (!chargeSpeedBudget(clientIp, asked)) return budgetExceededResponse();
      return handleSpeedDown(url);
    }

    if (url.pathname === "/api/speedtest/up" && request.method === "POST") {
      // Charged before the body is read, so it has to go on what the caller
      // declares — clamped to the cap, and charged at the cap when the header
      // is absent (chunked). Content-Length is caller-controlled, so the real
      // count is billed afterwards too: understating it buys one request's
      // worth of egress, not an unlimited supply of them.
      const declared = Number(request.headers.get("content-length"));
      const upfront = Number.isFinite(declared) && declared > 0
        ? Math.min(declared, MAX_UPLOAD_BYTES)
        : MAX_UPLOAD_BYTES;
      if (!chargeSpeedBudget(clientIp, upfront)) return budgetExceededResponse();
      return handleSpeedUp(request, (actual) => {
        if (actual > upfront) chargeSpeedBudget(clientIp, actual - upfront);
      });
    }

    // Static assets handled by wrangler assets binding
    return new Response("Not Found", { status: 404 });
  },
};

interface CfProperties {
  colo?: string;
  asn?: number;
  asOrganization?: string;
  city?: string;
  region?: string;
  timezone?: string;
  latitude?: string;
  longitude?: string;
  httpProtocol?: string;
  tlsVersion?: string;
  tlsCipher?: string;
  clientTcpRtt?: number;
}

function getCf(request: Request): CfProperties {
  return (request as unknown as { cf?: CfProperties }).cf || {};
}

function handleIpCheck(request: Request): Response {
  // Missing values go out as null, not a placeholder string: the client reads
  // any truthy value as a real reading.
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || null;
  const country = request.headers.get("cf-ipcountry") || null;
  const cf = getCf(request);

  return Response.json({
    ip,
    country,
    colo: cf.colo || null,
    asn: cf.asn || null,
    asOrganization: cf.asOrganization || null,
    city: cf.city || null,
    region: cf.region || null,
    timezone: cf.timezone || null,
    httpProtocol: cf.httpProtocol || null,
    tlsVersion: cf.tlsVersion || null,
    tlsCipher: cf.tlsCipher || null,
    clientTcpRtt: cf.clientTcpRtt || null,
  }, { headers: corsHeaders() });
}

// Hostnames get encoded straight into a DNS packet, so validate at the boundary
// rather than letting a malformed label produce a garbage query.
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.?$/i;

function isValidHostname(name: string): boolean {
  return HOSTNAME_RE.test(name);
}

const SINGLE_DNS_TYPES = new Set([
  "A", "AAAA", "MX", "NS", "TXT", "CNAME", "SOA", "SRV", "PTR",
  "CAA", "HTTPS", "DS", "DNSKEY", "TLSA",
]);
const ALL_DNS_TYPES = ["A", "AAAA", "MX", "NS", "TXT", "CNAME", "SOA"] as const;

async function handleDnsCheck(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawDomain = (url.searchParams.get("domain") || "example.com").trim();
  const type = (url.searchParams.get("type") || "A").trim().toUpperCase();

  if (type !== "ALL" && !SINGLE_DNS_TYPES.has(type)) {
    return Response.json({ error: "Invalid record type" }, { status: 400, headers: corsHeaders() });
  }

  let domain = rawDomain;
  if (type === "PTR") {
    const ptrName = toReversePtrName(rawDomain);
    if (ptrName) domain = ptrName;
  }

  if (!isValidHostname(domain)) {
    return Response.json({ error: "Invalid domain" }, { status: 400, headers: corsHeaders() });
  }

  try {
    if (type === "ALL") {
      const settled = await Promise.allSettled(
        ALL_DNS_TYPES.map((rt) => dohQuery("cloudflare-dns.com", domain, rt, { dnssecOk: true }))
      );
      const records: Record<string, DnsMessage | { error: string }> = {};
      ALL_DNS_TYPES.forEach((rt, i) => {
        const res = settled[i];
        records[rt] = res.status === "fulfilled" ? res.value : { error: "DNS lookup failed" };
      });
      return Response.json({ records }, { headers: corsHeaders() });
    }

    const msg = await dohQuery("cloudflare-dns.com", domain, type, { dnssecOk: true });
    return Response.json(msg, { headers: corsHeaders() });
  } catch (err) {
    console.error("DNS lookup error:", err);
    return Response.json(
      { error: "DNS lookup failed" },
      { status: 500, headers: corsHeaders() }
    );
  }
}

function handleHeaders(request: Request): Response {
  return Response.json({ headers: Object.fromEntries(request.headers) }, { headers: corsHeaders() });
}

const MAX_DOWNLOAD_BYTES = 100_000_000;

export function handleSpeedDown(url: URL): Response {
  const parsed = parseInt(url.searchParams.get("bytes") || "0", 10);
  const bytes = Number.isFinite(parsed) ? Math.min(parsed, MAX_DOWNLOAD_BYTES) : 0;
  if (bytes <= 0) {
    return new Response("", { headers: corsHeaders() });
  }

  const CHUNK_SIZE = 64 * 1024;
  const chunk = new Uint8Array(CHUNK_SIZE);
  for (let i = 0; i < CHUNK_SIZE; i += 1024) {
    chunk[i] = (i * 7 + 13) & 0xff;
  }

  let remaining = bytes;
  const stream = new ReadableStream({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const sendSize = Math.min(remaining, CHUNK_SIZE);
      controller.enqueue(sendSize === CHUNK_SIZE ? chunk : chunk.subarray(0, sendSize));
      remaining -= sendSize;
    },
  });

  return new Response(stream, {
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes),
      "Cache-Control": "no-store",
    },
  });
}

// The largest body the client ever sends is 5 MB (speed-test.ts ulSizes), so
// 10 MB is 2x headroom. Buffering instead of streaming let any caller push an
// isolate past its 128 MB ceiling, which takes unrelated in-flight requests on
// that isolate down with it — and the handler only ever needed the length.
const MAX_UPLOAD_BYTES = 10_000_000;

async function handleSpeedUp(request: Request, onBytes?: (bytes: number) => void): Promise<Response> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    return uploadTooLarge();
  }

  if (!request.body) {
    return Response.json({ bytes: 0 }, { headers: corsHeaders() });
  }

  // Content-Length is caller-controlled and absent under chunked encoding, so
  // the streaming count below is the actual enforcement.
  const reader = request.body.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_UPLOAD_BYTES) {
      await reader.cancel();
      onBytes?.(bytes);
      return uploadTooLarge();
    }
  }

  onBytes?.(bytes);
  return Response.json({ bytes }, { headers: corsHeaders() });
}

function uploadTooLarge(): Response {
  return Response.json(
    { error: `Upload exceeds ${MAX_UPLOAD_BYTES} bytes` },
    { status: 413, headers: corsHeaders() }
  );
}

interface ResolverProbe extends ResolverInfo {
  reachable: boolean;
  latency: number | null;
  /** null when the probe couldn't reach a verdict. */
  validatesDnssec: boolean | null;
  /** Extended DNS Error text explaining a SERVFAIL, when the resolver sends one. */
  dnssecDetail: string | null;
  forwardsEcs: boolean | null;
  /** Subnet the resolver forwarded — of *this Worker*, not the visitor. */
  ecsSubnet: string | null;
  egressIp: string | null;
  filtering: boolean;
}

// 4 subrequests per resolver x 8 resolvers = 32, under the 50 of the Workers
// free plan. Add probes here with that ceiling in mind.
async function testOneResolver(resolver: ResolverInfo): Promise<ResolverProbe> {
  const base: ResolverProbe = {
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

  let control: DnsMessage & { latency: number };
  try {
    control = await dohQuery(resolver.host, "example.com", "A", { dnssecOk: true, timeoutMs: 4000 });
  } catch {
    return base;
  }
  if (control.Status !== 0) return base;

  const [bogus, whoami, filter] = await Promise.all([
    dohQuery(resolver.host, DNSSEC_BOGUS_DOMAIN, "A", { dnssecOk: true, timeoutMs: 4000 }).catch(() => null),
    dohQuery(resolver.host, ECS_PROBE_DOMAIN, "TXT", { timeoutMs: 4000 }).catch(() => null),
    dohQuery(resolver.host, AD_PROBE_DOMAIN, "A", { timeoutMs: 4000 }).catch(() => null),
  ]);

  // SERVFAIL on the bogus zone is the validation signal. The control query
  // already proved the resolver works, so a failure here is about DNSSEC, not
  // reachability. NXDOMAIN means the resolver blocked it for some other reason
  // (filtering), which tells us nothing about validation.
  let validatesDnssec: boolean | null = null;
  let dnssecDetail: string | null = null;
  if (bogus) {
    if (bogus.Status === 2) {
      validatesDnssec = true;
      dnssecDetail = bogus.ede?.text || null;
    } else if (bogus.Status === 0 && bogus.Answer.length > 0) {
      validatesDnssec = false;
    }
  }

  const { egressIp, ecsSubnet } = whoami ? parseWhoami(whoami) : { egressIp: null, ecsSubnet: null };

  const filtering = filter
    ? filter.Status === 3 ||
      filter.Answer.length === 0 ||
      filter.Answer.some((a) => a.data === "0.0.0.0" || a.data === "127.0.0.1" || a.data === "::")
    : false;

  // Worker edge-to-resolver latency is discarded client-side in refineFromBrowser
  // so visitors never see Cloudflare's ~1 ms edge hop presented as their own.
  return {
    ...base,
    reachable: true,
    latency: null,
    validatesDnssec,
    dnssecDetail,
    forwardsEcs: whoami ? ecsSubnet !== null : null,
    ecsSubnet,
    egressIp,
    filtering,
  };
}

async function handleResolverCheck(): Promise<Response> {
  const results = await Promise.all(RESOLVERS.map(testOneResolver));
  return Response.json(results, { headers: corsHeaders() });
}

const COMPARE_DNS_TYPES = new Set(["A", "AAAA", "TXT", "MX", "CNAME", "NS"]);

// Resolve the same domain through every resolver so the client can diff
// answers (hijack / captive-portal signal; CDN geo-routing causes benign diffs).
async function handleDnsCompare(url: URL): Promise<Response> {
  const domain = (url.searchParams.get("domain") || "example.com").trim();
  const type = (url.searchParams.get("type") || "A").trim().toUpperCase();
  if (!isValidHostname(domain)) {
    return Response.json({ error: "Invalid domain" }, { status: 400, headers: corsHeaders() });
  }
  if (!COMPARE_DNS_TYPES.has(type)) {
    return Response.json({ error: "Invalid record type" }, { status: 400, headers: corsHeaders() });
  }
  const results = await Promise.all(RESOLVERS.map(async (r) => {
    try {
      const msg = await dohQuery(r.host, domain, type, { timeoutMs: 4000 });
      const ips = msg.Answer.map((a) => a.data).sort();
      const ttl = msg.Answer.length > 0 ? Math.min(...msg.Answer.map((a) => a.TTL)) : null;
      return { name: r.name, ok: true, ips, latency: msg.latency, ttl };
    } catch {
      return { name: r.name, ok: false, ips: [] as string[], latency: null, ttl: null };
    }
  }));
  return Response.json(results, { headers: corsHeaders() });
}

async function handleDnsHealth(url: URL): Promise<Response> {
  const domain = (url.searchParams.get("domain") || "example.com").trim();
  const selector = (url.searchParams.get("selector") || "").trim();
  if (!isValidHostname(domain)) {
    return Response.json({ error: "Invalid domain" }, { status: 400, headers: corsHeaders() });
  }
  if (selector && !isValidHostname(`${selector}._domainkey.${domain}`)) {
    return Response.json({ error: "Invalid selector" }, { status: 400, headers: corsHeaders() });
  }

  try {
    const emptyMsg: DnsMessage = { Status: 0, rcodeName: "NOERROR", AD: false, CD: false, Answer: [], Authority: [], ede: null };
    const [mx, txt, dmarc, mtaSts, tlsRpt, dkim] = await Promise.all([
      dohQuery("cloudflare-dns.com", domain, "MX", { timeoutMs: 5000 }).catch(() => null),
      dohQuery("cloudflare-dns.com", domain, "TXT", { timeoutMs: 5000 }).catch(() => null),
      dohQuery("cloudflare-dns.com", `_dmarc.${domain}`, "TXT", { timeoutMs: 5000 }).catch(() => emptyMsg),
      dohQuery("cloudflare-dns.com", `_mta-sts.${domain}`, "TXT", { timeoutMs: 5000 }).catch(() => emptyMsg),
      dohQuery("cloudflare-dns.com", `_smtp._tls.${domain}`, "TXT", { timeoutMs: 5000 }).catch(() => emptyMsg),
      selector
        ? dohQuery("cloudflare-dns.com", `${selector}._domainkey.${domain}`, "TXT", { timeoutMs: 5000 }).catch(() => emptyMsg)
        : Promise.resolve(null),
    ]);
    if (!mx && !txt) {
      return Response.json({ error: "DNS lookup failed" }, { status: 502, headers: corsHeaders() });
    }
    return Response.json({
      domain,
      selector,
      mx: mx ?? emptyMsg,
      txt: txt ?? emptyMsg,
      dmarc,
      mtaSts,
      tlsRpt,
      dkim,
    }, { headers: corsHeaders() });
  } catch (err) {
    console.error("DNS health lookup error:", err);
    return Response.json({ error: "DNS lookup failed" }, { status: 500, headers: corsHeaders() });
  }
}

// --- SSRF guard ---
//
// This endpoint fetches an arbitrary caller-supplied URL server-side. Reject
// non-http(s) schemes outright, and resolve the hostname via DoH (Workers have
// no raw socket DNS) so we can block private/loopback/link-local/multicast
// targets — including the 169.254.169.254 cloud metadata address — before the
// real fetch ever goes out.
//
// ponytail: this is check-then-use, not a hard pin — `fetch()`'s own DNS
// resolution happens independently of the DoH check above, so a rebinding
// attacker who flips A/AAAA between the two lookups could slip through.
// Workers' only IP-pinning knob (`cf.resolveOverride`) only works for
// hostnames proxied on this zone, so it can't pin a fetch to an arbitrary
// external target — a real fix needs a hand-rolled TLS+HTTP client over
// `cloudflare:sockets`. Not worth it here: Workers egress has no metadata
// service or internal network behind it, so the worst a rebind reaches is
// the sandboxed runtime's own loopback. Revisit if this Worker ever gets a
// service binding, Tunnel, or VPC route into something private.
// ipBytes() (used by ipScope) already strips brackets from IPv6 literals and
// handles IPv4-mapped v6 addresses, so this is a thin wrapper — the range
// math itself lives once in ip-classify.ts, shared with the WebRTC leak
// check, instead of duplicated here (a prior duplicate copy missed the CGNAT
// range that ip-classify.ts carries after an earlier false-positive fix).
function isPrivateOrReservedIp(ip: string): boolean {
  return ipScope(ip) !== "public";
}

// Two independent resolvers, because the attacker owns the authoritative
// nameserver for the target and therefore chooses what any single resolver is
// told. 4 lookups per redirect hop x 6 hops + 6 real fetches = 30 subrequests,
// under the 50/request cap — MAX_REDIRECTS cannot grow without redoing this sum.
const SSRF_CHECK_RESOLVERS = ["cloudflare-dns.com", "dns.google"];

/**
 * True only when every lookup completed and the hostname resolves to at least
 * one public address with no private/loopback/link-local/multicast/reserved
 * address anywhere in the results.
 *
 * Anything else is a refusal, including "could not resolve". The previous
 * version skipped rejected lookups and fell through to "not private", so
 * stalling one resolver — trivial for whoever runs the target's nameserver —
 * was a complete bypass with no timing window needed.
 */
async function targetAllowed(hostname: string): Promise<boolean> {
  // A bare IP literal as the hostname — no DNS involved. Test `isIp` first:
  // ipScope() reports "unspecified" for anything it cannot parse (fail-closed
  // for its own purpose), so asking isPrivateOrReservedIp() about a *hostname*
  // answers "yes" and rejects every domain name on earth.
  if (isIp(hostname)) return ipScope(hostname) === "public";

  const lookups = await Promise.allSettled(
    SSRF_CHECK_RESOLVERS.flatMap((resolver) => [
      dohQuery(resolver, hostname, "A", { timeoutMs: 4000 }),
      dohQuery(resolver, hostname, "AAAA", { timeoutMs: 4000 }),
    ])
  );

  let sawPublicAddress = false;
  for (const lookup of lookups) {
    if (lookup.status !== "fulfilled") return false;
    for (const answer of lookup.value.Answer) {
      if (answer.type !== 1 && answer.type !== 28) continue;
      if (isPrivateOrReservedIp(answer.data)) return false;
      sawPublicAddress = true;
    }
  }
  return sawPublicAddress;
}

// --- per-IP rate limit ---
//
// The Rate Limiting binding when the deployment has one, an in-isolate counter
// when it doesn't. The counter alone was never a real limit: each isolate has
// its own Map, Cloudflare runs many per colo and many colos, so an attacker got
// the configured budget multiplied by however many isolates they happened to
// land on. The binding counts across all of them. The counter stays as the
// fallback because `wrangler dev` and the tests have no binding, and having no
// limit there is worse than having a weak one.
// "dns" also covers /api/dns/check-resolvers and /api/dns/compare, which each
// fan out per request — same abuse shape as headers-check. /api/dns/probe-result
// gets its own, looser bucket: one check polls it up to ten times, and each poll
// is a single fetch to our own nameserver. Sharing "dns" meant a second run
// inside a minute got 429s mid-poll and showed a cut-off resolver list.
const RATE_WINDOW_MS = 60_000;
const RATE_LIMITS: Record<string, number> = { "headers-check": 20, dns: 20, probe: 60 };
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

async function isRateLimited(env: Env | undefined, ip: string, bucket: keyof typeof RATE_LIMITS): Promise<boolean> {
  const key = `${bucket}:${ip}`;
  const limiter = bucket === "probe" ? env?.PROBE_RATE_LIMITER : env?.API_RATE_LIMITER;
  if (limiter) {
    try {
      const { success } = await limiter.limit({ key });
      return !success;
    } catch {
      // Binding failure falls through to the local counter rather than opening
      // the endpoint up: a limiter that errors must not read as "allowed".
    }
  }

  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    if (rateBuckets.size >= 10_000) {
      for (const [k, e] of rateBuckets) if (now > e.resetAt) rateBuckets.delete(k);
      if (rateBuckets.size >= 10_000) {
        const oldest = rateBuckets.keys().next().value;
        if (oldest !== undefined) rateBuckets.delete(oldest);
      }
    }
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMITS[bucket];
}

// --- speed-test byte budget ---
//
// The speed endpoints are not abusive by request count — one run is a handful
// of requests — they are abusive by volume: a single GET can ask for 100 MB,
// and nothing stopped a script from asking forever. Egress is the cost, so the
// budget is in bytes. A full run moves ~185 MB now that the measured steps run
// four streams wide (~162 MB down, ~24 MB up), so the budget has to be a
// multiple of that or a visitor who re-tests twice gets cut off mid-run and
// reads the truncated number as their line getting slower. 1 GB/minute is five
// runs.
//
// ponytail: per-isolate like the counter above, for the same reason — the Rate
// Limiting binding counts requests, not bytes, so there is nothing to delegate
// this to. It bounds one client on one isolate, which is the casual case.
const SPEED_BUDGET_BYTES = 1_000_000_000;
const SPEED_BUDGET_WINDOW_MS = 60_000;
const MAX_SPEED_TRACKED_IPS = 10_000;
const speedBudgets = new Map<string, { bytes: number; resetAt: number }>();

/** Charges `bytes` against the IP's budget. Returns false once it is spent. */
function chargeSpeedBudget(ip: string, bytes: number): boolean {
  const now = Date.now();
  const entry = speedBudgets.get(ip);
  if (!entry || now > entry.resetAt) {
    if (speedBudgets.size >= MAX_SPEED_TRACKED_IPS) {
      for (const [k, e] of speedBudgets) if (now > e.resetAt) speedBudgets.delete(k);
      // Still full means every entry is live: drop the oldest-inserted rather
      // than let the map grow without bound on a spread-out flood.
      if (speedBudgets.size >= MAX_SPEED_TRACKED_IPS) {
        const oldest = speedBudgets.keys().next().value;
        if (oldest !== undefined) speedBudgets.delete(oldest);
      }
    }
    speedBudgets.set(ip, { bytes, resetAt: now + SPEED_BUDGET_WINDOW_MS });
    return bytes <= SPEED_BUDGET_BYTES;
  }
  entry.bytes += bytes;
  return entry.bytes <= SPEED_BUDGET_BYTES;
}

function budgetExceededResponse(): Response {
  return Response.json(
    { error: "Speed-test transfer budget exceeded, try again shortly" },
    { status: 429, headers: corsHeaders() }
  );
}

function rateLimitedResponse(): Response {
  return Response.json({ error: "Rate limit exceeded, try again shortly" }, { status: 429, headers: corsHeaders() });
}

const TOKEN_RE = /^[a-f0-9]{16,64}$/;

/**
 * The recursion probe needs an authoritative nameserver we run ourselves, so it
 * is off unless a deployment supplies all three pieces. There are deliberately
 * no defaults: a localhost fallback made "unconfigured" indistinguishable from
 * "configured and broken", which is how this shipped dead to production and
 * stayed there. Absent config is now a fact the client can read and act on.
 */
function probeConfig(env?: Env): { url: string; secret: string; zone: string } | null {
  const url = env?.PROBE_SERVER_URL;
  const secret = env?.PROBE_SECRET;
  const zone = env?.PROBE_ZONE;
  if (!url || !secret || !zone) return null;
  // The request carries PROBE_SECRET in a header. Over http:// that is a
  // replayable credential in the clear across the open internet, and the reply
  // is a visitor's resolver IPs — so a plaintext URL reads as "not configured"
  // rather than as something to use. Localhost is exempt: it never leaves the
  // machine, and `wrangler dev` has no certificate to offer.
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(url);
  if (!url.startsWith("https://") && !isLocal) {
    console.error("PROBE_SERVER_URL must be https — refusing to send PROBE_SECRET over plaintext");
    return null;
  }
  return { url, secret, zone };
}

async function handleProbeResult(request: Request, env?: Env): Promise<Response> {
  const config = probeConfig(env);
  const url = new URL(request.url);
  // `key` is the read credential, not the queried name. The name is the key's
  // SHA-256, so every resolver in the path and every log on the nameserver sees
  // the name while only this visitor's tab holds the key. We forward it and let
  // the nameserver do the hashing — the Worker never needs to know either.
  const key = url.searchParams.get("key");

  // No key is the client asking whether the probe exists here at all, which it
  // has to know before spending a DNS lookup and a wait on it.
  if (key === null) {
    return Response.json(
      config ? { enabled: true, zone: config.zone } : { enabled: false },
      { headers: corsHeaders() }
    );
  }

  if (!TOKEN_RE.test(key)) {
    return Response.json({ error: "Invalid or missing key" }, { status: 400, headers: corsHeaders() });
  }

  if (!config) {
    return Response.json({ resolvers: [], enabled: false }, { headers: corsHeaders() });
  }

  try {
    const res = await fetch(`${config.url}/lookup?key=${encodeURIComponent(key)}`, {
      headers: { "x-probe-secret": config.secret },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data = await res.json();
      return Response.json(data, { headers: corsHeaders() });
    }
  } catch {
    // Falls through to the unreachable reply.
  }
  // Not the same as an empty list: that means the probe ran and nothing reached
  // the nameserver, which is a finding. A dead box is not.
  return Response.json({ resolvers: [], unreachable: true }, { headers: corsHeaders() });
}

const RDAP_CACHE_TTL = 7 * 86400;

/**
 * Registry country for one public IP, null when RDAP can't say. Only a found
 * country is cached (a week: allocations rarely move) — a miss may be a
 * registry having a bad minute, and shouldn't stick.
 */
async function lookupRdapCountry(ip: string): Promise<string | null> {
  // v2: v1 also cached nulls.
  const cacheKey = new Request(`https://rdap-cache.internal/v2/${ip}`);
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  const hit = await cache?.match(cacheKey);
  if (hit) return ((await hit.json()) as { country: string }).country;

  // rdap.org 403s a fetch with no User-Agent.
  const init = { headers: { accept: "application/rdap+json", "user-agent": "netcheck-site" } };
  try {
    let res = await fetch(`https://rdap.org/ip/${encodeURIComponent(ip)}`, { ...init, signal: AbortSignal.timeout(2500) });
    // ARIN fails the TLS handshake from Workers (Cloudflare 525) but answers the
    // same path over plain HTTP. ponytail: unauthenticated, so a path attacker
    // could spoof the country — tolerable for public data behind an advisory
    // tell; drop this if ARIN starts accepting Workers over TLS.
    if (res.status === 525 && new URL(res.url).hostname === "rdap.arin.net") {
      const plain = new URL(res.url);
      plain.protocol = "http:";
      res = await fetch(plain, { ...init, signal: AbortSignal.timeout(2500) });
    }
    if (!res.ok) {
      console.warn(`rdap ${ip}: HTTP ${res.status} from ${res.url}`);
      return null;
    }
    const country = rdapCountry(await res.json());
    if (!country) {
      console.warn(`rdap ${ip}: no country in ${res.url}`);
      return null;
    }
    await cache?.put(cacheKey, Response.json({ country }, { headers: { "cache-control": `max-age=${RDAP_CACHE_TTL}` } }));
    return country;
  } catch (err) {
    console.warn(`rdap ${ip}: ${err}`);
    return null;
  }
}

// Resolver IPs come from the probe the client already read back, so this only
// looks up what the visitor could have looked up themselves — and only public
// addresses, capped, so it can't be turned into a free RDAP relay.
async function handleResolverCountry(url: URL): Promise<Response> {
  const ips = [...new Set(url.searchParams.getAll("ip"))]
    .filter((ip) => isIp(ip) && ipScope(ip) === "public")
    .slice(0, 8);
  const resolvers = await Promise.all(ips.map(async (ip) => ({ ip, country: await lookupRdapCountry(ip) })));
  return Response.json({ resolvers }, { headers: corsHeaders() });
}

function isAllowedPort(portStr: string, protocol: string): boolean {
  const port = portStr ? Number(portStr) : (protocol === "https:" ? 443 : 80);
  return [80, 443, 8080, 8443].includes(port);
}

async function handleHeadersCheck(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = url.searchParams.get("url");

  if (!target) {
    return Response.json({ error: "Missing ?url= parameter" }, { status: 400, headers: corsHeaders() });
  }

  let targetUrl: string;
  try {
    // Only skip the https:// prefix when the input already names a scheme —
    // `target.startsWith("http")` alone let "ftp://…" through un-prefixed,
    // which `new URL` then parsed as host "ftp" under an https:// scheme
    // instead of the ftp: scheme it should have been rejected for.
    const parsed = new URL(withHttpsScheme(target));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return Response.json({ error: "Only http(s) URLs are allowed" }, { status: 400, headers: corsHeaders() });
    }
    if (!isAllowedPort(parsed.port, parsed.protocol)) {
      return Response.json({ error: "Only standard web ports (80, 443, 8080, 8443) are allowed" }, { status: 400, headers: corsHeaders() });
    }
    targetUrl = parsed.href;
  } catch {
    return Response.json({ error: "Invalid URL" }, { status: 400, headers: corsHeaders() });
  }

  try {
    let currentUrl = targetUrl;
    let res: Response | null = null;
    const redirectChain: { url: string; status: number }[] = [];
    const MAX_REDIRECTS = 5;

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      const parsedUrl = new URL(currentUrl);
      if (!(await targetAllowed(parsedUrl.hostname))) {
        return Response.json(
          { error: "Target did not resolve to a verified public address" },
          { status: 400, headers: corsHeaders() }
        );
      }

      res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "NetCheck Security Scanner/1.0" },
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        const location = res.headers.get("location");
        if (!location) break;
        redirectChain.push({ url: currentUrl, status: res.status });
        try {
          const nextUrl = new URL(location, currentUrl);
          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            return Response.json({ error: "Redirected to non-http(s) URL" }, { status: 400, headers: corsHeaders() });
          }
          if (!isAllowedPort(nextUrl.port, nextUrl.protocol)) {
            return Response.json({ error: "Redirected to non-standard port" }, { status: 400, headers: corsHeaders() });
          }
          currentUrl = nextUrl.href;
          if (redirectCount === MAX_REDIRECTS) {
            return Response.json({ error: "Too many redirects" }, { status: 400, headers: corsHeaders() });
          }
          continue;
        } catch {
          break;
        }
      }
      break;
    }

    if (!res) {
      return Response.json({ error: "Failed to fetch URL" }, { status: 500, headers: corsHeaders() });
    }

    const headers: Record<string, string> = {};
    for (const [key, value] of res.headers) {
      headers[key.toLowerCase()] = value;
    }
    const rawSetCookies = typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
    await res.body?.cancel();

    const { grade, score, checks } = evaluateHeaders(headers);
    const cookies = evaluateCookies(rawSetCookies);

    return Response.json({
      url: currentUrl,
      statusCode: res.status,
      grade,
      score,
      checks,
      redirectChain,
      cookies,
      server: headers["server"] || null,
      poweredBy: headers["x-powered-by"] || null,
    }, { headers: corsHeaders() });
  } catch (err) {
    console.error("handleHeadersCheck error:", err);
    return Response.json(
      { error: "Failed to fetch URL" },
      { status: 500, headers: corsHeaders() }
    );
  }
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Range",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
  };
}
