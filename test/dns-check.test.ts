// checkDnsSecurity decides which rows the DNS security card shows and what
// status each carries. renderSecurity grades every non-"info" row, so a status
// chosen here decides whether the card badge can ever read "secure" — which is
// exactly how a permanent "Partial" shipped to every visitor for a month.
//
// No RTCPeerConnection stub is needed: gatherIceCandidates catches the missing
// constructor and resolves to no candidates, which is the honest answer here.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DnsCheck, DNSSEC_OK_URL, DNSSEC_FAIL_URL, planDnsSuggestions } from "../src/client/dns-check.ts";
import type { ResolverResult } from "../src/client/dns-report.ts";
import { parseWhoami } from "../src/shared/dns-wire.ts";

const realFetch = globalThis.fetch;
const CLIENT = { ipv4: "203.0.113.5", ipv6: null };

interface StubOpts {
  malware?: "resolves" | "rejects" | "offline" | "timeout";
  dnssec?: "validates" | "insecure" | "okFail" | "failTimeout";
}

function stubFetch(opts: StubOpts = {}): void {
  const malware = opts.malware ?? "rejects";
  const dnssec = opts.dnssec ?? "validates";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(DNSSEC_OK_URL)) {
      if (dnssec === "okFail" || malware === "offline") throw new TypeError("fetch failed");
      if (malware === "timeout") throw new DOMException("timed out", "TimeoutError");
      return new Response("", { status: 200 });
    }
    if (url.startsWith(DNSSEC_FAIL_URL)) {
      if (dnssec === "insecure") return new Response("", { status: 200 });
      if (dnssec === "failTimeout" || malware === "timeout") throw new DOMException("timed out", "TimeoutError");
      throw new TypeError("DNSSEC SERVFAIL");
    }
    if (malware === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (malware === "offline" || (malware === "rejects" && url.includes("malware.testcategory.com"))) {
      throw new TypeError("fetch failed");
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => stubFetch());
afterEach(() => { globalThis.fetch = realFetch; });

const resolver = (validatesDnssec: boolean | null) => ({
  name: "test", host: "example.test", cors: false,
  reachable: true, latency: 10, validatesDnssec, dnssecDetail: null,
  forwardsEcs: null, ecsSubnet: null, egressIp: null, filtering: false,
} as unknown as ResolverResult);

const idsIn = (checks: { id: string }[]) => checks.map((c) => c.id);
const statusOf = (checks: { id: string; status: string }[], id: string) =>
  checks.find((c) => c.id === id)?.status;

test("no probe nameserver means no encrypted-DNS row at all", async () => {
  const checks = await DnsCheck.checkDnsSecurity(null, CLIENT);
  assert.ok(!idsIn(checks).includes("doh"), "a check that cannot be answered must not be shown");
});

test("a probe that observed nothing reports info, not warn", async () => {
  const checks = await DnsCheck.checkDnsSecurity([], CLIENT);
  assert.equal(statusOf(checks, "doh"), "info");

  // The reason it must be "info": renderSecurity grades every non-info row, so
  // a warn here makes allPass false for everyone and the badge never says secure.
  const graded = checks.filter((c) => c.status !== "info");
  assert.ok(graded.every((c) => c.status === "pass"), "an unobservable resolver must not block a clean card");
});

test("an observed public resolver is a pass with the operator named", async () => {
  const checks = await DnsCheck.checkDnsSecurity([{ ip: "1.1.1.1" }], CLIENT);
  assert.equal(statusOf(checks, "doh"), "pass");
  assert.match(checks.find((c) => c.id === "doh")!.detailArg!, /1\.1\.1\.1/);
});

test("visitor dnssec reports pass, warn, or info honestly", async () => {
  stubFetch({ dnssec: "validates" });
  const passChecks = await DnsCheck.checkDnsSecurity([], CLIENT);
  assert.equal(statusOf(passChecks, "dnssec"), "pass");
  assert.equal(passChecks.find((c) => c.id === "dnssec")!.detailKey, "dns.dnssecValidated");

  stubFetch({ dnssec: "insecure" });
  const warnChecks = await DnsCheck.checkDnsSecurity([], CLIENT);
  assert.equal(statusOf(warnChecks, "dnssec"), "warn");
  assert.equal(warnChecks.find((c) => c.id === "dnssec")!.detailKey, "dns.dnssecNotValidated");

  for (const mode of ["okFail", "failTimeout"] as const) {
    stubFetch({ dnssec: mode });
    const unknownChecks = await DnsCheck.checkDnsSecurity([], CLIENT);
    assert.equal(statusOf(unknownChecks, "dnssec"), "info", mode);
    assert.equal(unknownChecks.find((c) => c.id === "dnssec")!.detailKey, "dns.dnssecUnknown");
  }
});

test("malware filtering is inferred from the probe fetch failing, not succeeding", async () => {
  const filtered = await DnsCheck.checkDnsSecurity([], CLIENT);
  assert.equal(statusOf(filtered, "malware"), "pass");

  stubFetch({ malware: "resolves" });
  const unfiltered = await DnsCheck.checkDnsSecurity([], CLIENT);
  assert.equal(statusOf(unfiltered, "malware"), "warn");
});

test("a dead link or a timeout is not read as malware filtering", async () => {
  for (const malware of ["offline", "timeout"] as const) {
    stubFetch({ malware });
    const checks = await DnsCheck.checkDnsSecurity([], CLIENT);
    assert.equal(statusOf(checks, "malware"), "info", malware);
  }
});

// A failed read-back used to return whatever the last poll saw, so a 429 or a
// dead nameserver looked like a finished, complete answer.
function stubProbe(polls: (() => Response)[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "/api/dns/probe-result") return Response.json({ enabled: true, zone: "p.example.com" });
    if (url.startsWith("/api/dns/probe-result?key=")) return polls.shift()!();
    return new Response(null);
  }) as typeof fetch;
}

test("a probe read-back cut off by a 429 is marked incomplete", async () => {
  const seen = { resolvers: [{ ip: "198.51.100.1", ecs: null, count: 1 }] };
  stubProbe([() => Response.json(seen), () => new Response(null, { status: 429 })]);
  assert.deepEqual(await DnsCheck.probeRecursionPath(), { ...seen, incomplete: true });
});

test("an unreachable probe nameserver is not reported as an empty result", async () => {
  stubProbe([() => Response.json({ resolvers: [], unreachable: true })]);
  assert.deepEqual(await DnsCheck.probeRecursionPath(), { resolvers: [], unreachable: true });
});

// The first DoH request to a host pays for hostname lookup, TCP and TLS. Its
// latency used to be shown as the resolver's, and anything over 100 ms was
// graded "slow" — a cold handshake on a phone is enough to trip that.
test("browser-measured resolver latency ignores the cold first request", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    if (calls++ === 0) await new Promise((r) => setTimeout(r, 120));
    // Header-only DNS response: id 0, QR+RD+RA, no sections.
    return new Response(new Uint8Array([0, 0, 0x81, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]));
  }) as typeof fetch;
  const rows = [{ ...resolver(true), cors: true, latency: null }];
  await DnsCheck.refineFromBrowser(rows as unknown as Parameters<typeof DnsCheck.refineFromBrowser>[0]);
  assert.equal(calls, 4);
  assert.ok(rows[0].latency! < 100, `cold request leaked into latency: ${rows[0].latency}ms`);
  assert.ok((rows[0] as { coldLatency: number }).coldLatency >= 100, "cold request should be reported separately");
});

// Rows the browser can't reach carried the Worker's timing: ~1 ms from
// Cloudflare's edge to Cloudflare's resolver, which then won "fastest".
test("a resolver timed only from the Worker shows no latency", async () => {
  globalThis.fetch = (async () => { throw new Error("should not fetch"); }) as typeof fetch;
  const rows = [{ ...resolver(true), cors: false, latency: 1 }];
  await DnsCheck.refineFromBrowser(rows as unknown as Parameters<typeof DnsCheck.refineFromBrowser>[0]);
  assert.equal(rows[0].latency, null);
  assert.equal(planDnsSuggestions([], rows as unknown as Parameters<typeof planDnsSuggestions>[1]).issues.some((i) => i.id === "slow"), false);
});

type Checks = Parameters<typeof planDnsSuggestions>[0];
const passing = (...ids: string[]) =>
  ids.map((id) => ({ id, status: "pass", detailKey: "x" })) as Checks;
const row = (name: string, extra: object = {}) => ({ ...resolver(true), name, latency: 20, ...extra });
const table = [row("Cloudflare"), row("Quad9"), row("Cloudflare Families")];

test("no probe nameserver never produces a 'DNS not encrypted' issue", () => {
  const plan = planDnsSuggestions(passing("dnssec", "malware"), table);
  assert.equal(plan.dohUnverified, true);
  assert.deepEqual(plan.issues, []);
});

test("unknown (info) malware or dnssec never manufactures a verdict issue", () => {
  const checks: Checks = [
    { id: "dnssec", status: "info", detailKey: "dns.dnssecUnknown" },
    { id: "malware", status: "info", detailKey: "dns.malwareUnknown" },
    { id: "webrtc", status: "info", detailKey: "dns.webrtcUnknown" },
  ];
  const plan = planDnsSuggestions(checks, table);
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.topFix, null);
});

test("an observed plaintext resolver is an issue, and Top Fix is the encryption fix", () => {
  const checks = [...passing("dnssec", "malware"), { id: "doh", status: "warn", detailKey: "x" }] as Checks;
  const plan = planDnsSuggestions(checks, table);
  assert.deepEqual(plan.issues.map((i) => i.id), ["doh"]);
  assert.equal(plan.topFix?.name, "dns.sug.doh");
  assert.equal(plan.suggestions[0], plan.topFix);
});

test("an observed ECS leak raises an issue and skips resolvers forwarding ECS for Top Fix", () => {
  const checks = [...passing("dnssec", "malware", "doh"), { id: "ecs", status: "warn", detailKey: "dns.ecsForwarded" }] as Checks;
  const cfForwards = [row("Cloudflare", { forwardsEcs: true }), row("Quad9", { forwardsEcs: false })];
  const plan = planDnsSuggestions(checks, cfForwards);
  assert.deepEqual(plan.issues.map((i) => i.id), ["ecs"]);
  assert.equal(plan.topFix?.name, "dns.sug.quad9");
});

test("Top Fix resolves the issue and skips resolvers our own table shows failing", () => {
  const leaky = [row("Cloudflare"), row("Quad9"), row("Cloudflare Families", { forwardsEcs: true })];
  const checks = [...passing("dnssec"), { id: "malware", status: "warn", detailKey: "dns.malwareNotFiltered" }] as Checks;
  const plan = planDnsSuggestions(checks, leaky);
  assert.deepEqual(plan.issues.map((i) => i.id), ["malware"]);
  assert.equal(plan.topFix?.name, "dns.sug.quad9", "1.1.1.1 doesn't filter malware; Families is leaking ECS");
  assert.ok(!plan.suggestions.some((s) => s.name === "dns.sug.cfFamily"));
});

test("usingResolver skips recommending the operator the probe observed", () => {
  const observedCf = [{ ip: "172.68.24.7" }];
  const plan = planDnsSuggestions(passing("dnssec", "malware", "doh"), table, observedCf);
  assert.ok(!plan.suggestions.some((s) => s.name === "dns.sug.cf"));
});

test("parseWhoami accepts valid IP and drops non-IP or malicious values", () => {
  const validMsg = {
    Answer: [{ name: "whoami.example", type: 16, TTL: 60, data: '"ns" "198.51.100.1"' }]
  } as any;
  assert.equal(parseWhoami(validMsg).egressIp, "198.51.100.1");

  const xssMsg = {
    Answer: [{ name: "whoami.example", type: 16, TTL: 60, data: '"ns" "<script>alert(1)</script>"' }]
  } as any;
  assert.equal(parseWhoami(xssMsg).egressIp, null);
});

test("checkDnsSecurity runs DNSSEC, malware, and WebRTC checks concurrently and preserves order", async () => {
  const delayMs = 60;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(DNSSEC_OK_URL)) {
      await new Promise((r) => setTimeout(r, delayMs));
      return new Response("", { status: 200 });
    }
    if (url.startsWith(DNSSEC_FAIL_URL)) {
      await new Promise((r) => setTimeout(r, delayMs));
      throw new TypeError("DNSSEC SERVFAIL");
    }
    if (url.includes("malware.testcategory.com")) {
      await new Promise((r) => setTimeout(r, delayMs));
      return new Response("", { status: 200 });
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;

  const start = performance.now();
  const checks = await DnsCheck.checkDnsSecurity([{ ip: "1.1.1.1" }], CLIENT);
  const elapsed = performance.now() - start;

  assert.deepEqual(idsIn(checks), ["dnssec", "doh", "malware", "webrtc"]);
  assert.ok(elapsed < delayMs * 2.8, `expected concurrent execution, took ${elapsed.toFixed(1)}ms`);
});
