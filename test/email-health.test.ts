import { test } from "node:test";
import assert from "node:assert/strict";
import { countSpfLookups, evaluateEmailHealth } from "../src/shared/email-health.ts";

const ok = (records: { type: number; data: string }[] = []) => ({ Status: 0, Answer: records });

test("countSpfLookups counts RFC 7208 DNS-querying mechanisms accurately", () => {
  assert.equal(countSpfLookups('"v=spf1 ip4:192.0.2.0/24 -all"'), 0);
  assert.equal(
    countSpfLookups('"v=spf1 include:_spf.google.com include:mailgun.org a mx:mail.example.com exists:%{i}.spf.example.com redirect=_spf.example.net -all"'),
    6
  );
  const elevenIncludes = Array.from({ length: 11 }, (_, i) => `include:s${i}.example.com`).join(" ");
  assert.equal(countSpfLookups(`"v=spf1 ${elevenIncludes} -all"`), 11);
});

test("evaluateEmailHealth flags >10 SPF lookups, ?all, partial DMARC, and checks MTA-STS/TLS-RPT", () => {
  const eleven = Array.from({ length: 11 }, (_, i) => `include:s${i}.example.com`).join(" ");
  const items = evaluateEmailHealth({
    domain: "example.com",
    mx: ok([{ type: 15, data: "10 mx.example.com." }]),
    txt: ok([{ type: 16, data: `"v=spf1 ${eleven} -all"` }]),
    dmarc: ok([{ type: 16, data: '"v=DMARC1; p=reject; pct=50; rua=mailto:d@example.com"' }]),
    mtaSts: ok([{ type: 16, data: '"v=STSv1; id=20260101"' }]),
    tlsRpt: ok([]),
    dkim: ok([{ type: 16, data: '"v=DKIM1; k=rsa; p=ABC"' }]),
    selector: "s1",
  });

  const byId = Object.fromEntries(items.map((x) => [x.id, x]));
  assert.equal(byId.mx.status, "pass");
  assert.equal(byId.spf.status, "warn");
  assert.equal(byId.spf.valueKey, "dns.healthSpfTooManyLookups");
  assert.deepEqual(byId.spf.valueArgs, [11]);
  assert.equal(byId.dmarc.status, "warn");
  assert.equal(byId.dmarc.valueKey, "dns.healthDmarcPartial");
  assert.equal(byId.dkim.status, "pass");
  assert.equal(byId.mtaSts.status, "pass");
  assert.equal(byId.tlsRpt.status, "info");
});

test("evaluateEmailHealth handles NXDOMAIN domain cleanly", () => {
  const items = evaluateEmailHealth({
    domain: "missing.example",
    mx: { Status: 3, Answer: [] },
    txt: { Status: 3, Answer: [] },
    dmarc: ok([]),
    mtaSts: ok([]),
    tlsRpt: ok([]),
    dkim: null,
    selector: "",
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "nxdomain");
  assert.equal(items[0].status, "fail");
});

test("evaluateEmailHealth flags bare all / split SPF strings as permissive and invalid DMARC policy as warn", () => {
  const items = evaluateEmailHealth({
    domain: "example.com",
    mx: ok([{ type: 15, data: "10 mx.example.com." }]),
    txt: ok([{ type: 16, data: '"v=spf1 " "ip4:192.0.2.0/24 all"' }]),
    dmarc: ok([{ type: 16, data: '"v=DMARC1; p=bogus"' }]),
    mtaSts: ok([]),
    tlsRpt: ok([]),
    dkim: null,
    selector: "",
  });
  const byId = Object.fromEntries(items.map((x) => [x.id, x]));
  assert.equal(byId.spf.status, "warn");
  assert.equal(byId.spf.valueKey, "dns.healthSpfPermissive");
  assert.equal(byId.dmarc.status, "warn");
  assert.equal(byId.dmarc.valueKey, "dns.healthDmarcWeak");
});
