import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDnsSnapshot, diffDnsSnapshots, isSameDnsSnapshot } from "../src/client/dns-history.ts";
import { emptyReport, type DnsReport } from "../src/client/dns-report.ts";

function sampleReport(over: Partial<DnsReport> = {}): DnsReport {
  return {
    ...emptyReport(),
    ip: {
      ip: "203.0.113.10",
      asOrganization: "ExampleISP",
      asn: "64500",
      colo: "TPE",
    },
    ipv4: "203.0.113.10",
    probe: { resolvers: [{ ip: "172.68.24.7", ecs: null, count: 1 }] },
    resolvers: [
      {
        name: "Cloudflare", host: "cloudflare-dns.com", ip: "1.1.1.1", desc: "", cors: true,
        reachable: true, latency: 14, validatesDnssec: true, dnssecDetail: null,
        forwardsEcs: false, ecsSubnet: null, egressIp: "172.68.24.7", filtering: false,
      },
    ],
    security: [
      { id: "dnssec", status: "pass", detailKey: "x" },
      { id: "doh", status: "pass", detailKey: "x" },
      { id: "malware", status: "warn", detailKey: "x" },
      { id: "webrtc", status: "pass", detailKey: "x" },
    ],
    ...over,
  };
}

test("buildDnsSnapshot returns null for an empty failed report", () => {
  assert.equal(buildDnsSnapshot(emptyReport()), null);
  assert.equal(buildDnsSnapshot({ ...emptyReport(), ip: { error: "fail" } }), null);
});

test("buildDnsSnapshot captures IP, observed operator, fastest latency, and issue count", () => {
  const snap = buildDnsSnapshot(sampleReport(), 1000);
  assert.ok(snap);
  assert.equal(snap.ip, "203.0.113.10");
  assert.equal(snap.asn, "ExampleISP (AS64500)");
  assert.equal(snap.colo, "TPE");
  assert.equal(snap.resolver, "Cloudflare");
  assert.equal(snap.fastestMs, 14);
  assert.equal(snap.issuesCount, 1);
  assert.equal(snap.checks.malware, "warn");
});

test("isSameDnsSnapshot deduplicates near-identical consecutive runs", () => {
  const a = buildDnsSnapshot(sampleReport(), 1000)!;
  const b = buildDnsSnapshot(sampleReport({
    resolvers: [{
      name: "Cloudflare", host: "cloudflare-dns.com", ip: "1.1.1.1", desc: "", cors: true,
      reachable: true, latency: 16, validatesDnssec: true, dnssecDetail: null,
      forwardsEcs: false, ecsSubnet: null, egressIp: "172.68.24.7", filtering: false,
    }],
  }), 2000)!;
  assert.equal(isSameDnsSnapshot(a, b), true);

  const c = buildDnsSnapshot(sampleReport({
    probe: { resolvers: [{ ip: "198.51.100.99", ecs: null, count: 1 }] },
  }), 3000)!;
  assert.equal(isSameDnsSnapshot(a, c), false);
});

test("diffDnsSnapshots detects resolver switches, latency delta, and security transitions", () => {
  const prev = buildDnsSnapshot(sampleReport(), 1000)!;
  const cur = buildDnsSnapshot(sampleReport({
    probe: { resolvers: [{ ip: "9.9.9.9", ecs: null, count: 1 }] },
    resolvers: [{
      name: "Quad9", host: "dns.quad9.net", ip: "9.9.9.9", desc: "", cors: true,
      reachable: true, latency: 22, validatesDnssec: true, dnssecDetail: null,
      forwardsEcs: false, ecsSubnet: null, egressIp: "9.9.9.9", filtering: true,
    }],
    security: [
      { id: "dnssec", status: "pass", detailKey: "x" },
      { id: "doh", status: "pass", detailKey: "x" },
      { id: "malware", status: "pass", detailKey: "x" },
      { id: "webrtc", status: "pass", detailKey: "x" },
    ],
  }), 2000)!;

  const diff = diffDnsSnapshots(cur, prev);
  assert.equal(diff.ipChanged, false);
  assert.equal(diff.resolverChanged, true);
  assert.equal(diff.fastestDeltaMs, 8);
  assert.deepEqual(diff.checkChanges, [{ id: "malware", from: "warn", to: "pass" }]);
});

test("diffDnsSnapshots detects ECS leak appearing and disappearing when doh is present", () => {
  const clean = buildDnsSnapshot(sampleReport(), 1000)!;
  const leaking = buildDnsSnapshot(sampleReport({
    security: [
      { id: "dnssec", status: "pass", detailKey: "x" },
      { id: "doh", status: "pass", detailKey: "x" },
      { id: "ecs", status: "warn", detailKey: "x" },
      { id: "malware", status: "warn", detailKey: "x" },
      { id: "webrtc", status: "pass", detailKey: "x" },
    ],
  }), 2000)!;

  assert.deepEqual(diffDnsSnapshots(leaking, clean).checkChanges, [{ id: "ecs", from: "pass", to: "warn" }]);
  assert.deepEqual(diffDnsSnapshots(clean, leaking).checkChanges, [{ id: "ecs", from: "warn", to: "pass" }]);
});
