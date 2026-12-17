// Pure domain email-authentication & transport policy evaluator.
// Kept free of DOM/network calls so unit tests can exercise every RFC rule.

export type HealthStatus = "pass" | "warn" | "fail" | "info";

export interface HealthDnsAnswer {
  type: number;
  data: string;
}

export interface HealthDnsQueryResult {
  Status?: number;
  Answer?: HealthDnsAnswer[];
}

export interface EmailHealthInput {
  domain: string;
  mx: HealthDnsQueryResult;
  txt: HealthDnsQueryResult;
  dmarc: HealthDnsQueryResult;
  mtaSts: HealthDnsQueryResult;
  tlsRpt: HealthDnsQueryResult;
  dkim: HealthDnsQueryResult | null;
  selector: string;
}

export interface EmailHealthItem {
  id: "nxdomain" | "mx" | "spf" | "dmarc" | "dkim" | "mtaSts" | "tlsRpt";
  status: HealthStatus;
  labelKey: string;
  valueKey: string;
  valueArgs?: (string | number)[];
  sublabel?: string;
}

/**
 * Counts DNS-querying mechanisms in an SPF record (RFC 7208 section 4.6.4:
 * max 10 per evaluation). Counts include:, a, mx, ptr, exists:, and redirect=.
 */
export function countSpfLookups(record: string): number {
  const unquoted = record.replace(/^"|"$/g, "").replace(/"\s+"/g, "");
  const tokens = unquoted.trim().split(/\s+/);
  let count = 0;
  for (const raw of tokens) {
    const tok = raw.replace(/^[+\-~?]/, "").toLowerCase();
    if (
      tok === "a" || tok.startsWith("a:") || tok.startsWith("a/") ||
      tok === "mx" || tok.startsWith("mx:") || tok.startsWith("mx/") ||
      tok === "ptr" || tok.startsWith("ptr:") ||
      tok.startsWith("include:") ||
      tok.startsWith("exists:") ||
      tok.startsWith("redirect=")
    ) {
      count++;
    }
  }
  return count;
}

function unquoteTxt(data: string): string {
  return data.replace(/^"|"$/g, "").replace(/"\s+"/g, "");
}

export function evaluateEmailHealth(input: EmailHealthInput): EmailHealthItem[] {
  const { domain, mx, txt, dmarc, mtaSts, tlsRpt, dkim, selector } = input;

  if (mx.Status === 3 && txt.Status === 3) {
    return [{
      id: "nxdomain",
      status: "fail",
      labelKey: domain,
      valueKey: "dns.err.nxdomain",
      valueArgs: [domain],
    }];
  }

  const items: EmailHealthItem[] = [];

  // 1. MX
  const mxHosts = (mx.Answer || []).filter((a) => a.type === 15);
  if (mxHosts.length === 0) {
    items.push({ id: "mx", status: "fail", labelKey: "dns.healthMx", valueKey: "dns.healthMxNone" });
  } else {
    items.push({
      id: "mx",
      status: "pass",
      labelKey: "dns.healthMx",
      valueKey: "dns.healthMxFound",
      valueArgs: [mxHosts.length],
      sublabel: mxHosts.map((a) => a.data).join(", "),
    });
  }

  // 2. SPF
  const spfRecords = (txt.Answer || []).filter((a) => a.type === 16 && /^v=spf1(?:\s|$)/i.test(unquoteTxt(a.data)));
  if (spfRecords.length === 0) {
    items.push({ id: "spf", status: "fail", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfNone" });
  } else if (spfRecords.length > 1) {
    items.push({ id: "spf", status: "warn", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfMultiple" });
  } else {
    const spf = spfRecords[0].data;
    const spfText = unquoteTxt(spf);
    const lookups = countSpfLookups(spfText);
    if (/(?:^|\s)\+?all(?:\s|$)/i.test(spfText)) {
      items.push({ id: "spf", status: "warn", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfPermissive", sublabel: spf });
    } else if (/(?:^|\s)\?all(?:\s|$)/i.test(spfText)) {
      items.push({ id: "spf", status: "warn", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfNeutral", sublabel: spf });
    } else if (lookups > 10) {
      items.push({ id: "spf", status: "warn", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfTooManyLookups", valueArgs: [lookups], sublabel: spf });
    } else if (/(?:^|\s)~all(?:\s|$)/i.test(spfText)) {
      items.push({ id: "spf", status: "pass", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfSoftfail", valueArgs: [lookups], sublabel: spf });
    } else {
      items.push({ id: "spf", status: "pass", labelKey: "dns.healthSpf", valueKey: "dns.healthSpfOkLookups", valueArgs: [lookups], sublabel: spf });
    }
  }

  // 3. DMARC
  const dmarcRecords = (dmarc.Answer || []).filter((a) => a.type === 16 && /v=dmarc1\b/i.test(a.data));
  if (dmarcRecords.length === 0) {
    items.push({ id: "dmarc", status: "fail", labelKey: "dns.healthDmarc", valueKey: "dns.healthDmarcNone" });
  } else {
    const raw = dmarcRecords[0].data;
    const text = unquoteTxt(raw);
    const policy = /\bp=(\w+)/i.exec(text)?.[1]?.toLowerCase() ?? "none";
    const pctMatch = /\bpct=(\d+)/i.exec(text);
    const pct = pctMatch ? Number(pctMatch[1]) : 100;
    const hasRua = /\brua=/i.test(text);
    if (policy !== "quarantine" && policy !== "reject") {
      items.push({ id: "dmarc", status: "warn", labelKey: "dns.healthDmarc", valueKey: "dns.healthDmarcWeak", sublabel: raw });
    } else if (pct < 100) {
      items.push({ id: "dmarc", status: "warn", labelKey: "dns.healthDmarc", valueKey: "dns.healthDmarcPartial", valueArgs: [policy, pct], sublabel: raw });
    } else {
      items.push({
        id: "dmarc",
        status: "pass",
        labelKey: "dns.healthDmarc",
        valueKey: hasRua ? "dns.healthDmarcOk" : "dns.healthDmarcOkNoRua",
        valueArgs: [policy],
        sublabel: raw,
      });
    }
  }

  // 4. DKIM
  if (!selector) {
    items.push({ id: "dkim", status: "warn", labelKey: "dns.healthDkim", valueKey: "dns.healthDkimNoSelector" });
  } else {
    const dkimRecords = (dkim?.Answer || []).filter((a) => a.type === 16);
    if (dkimRecords.length === 0) {
      items.push({ id: "dkim", status: "fail", labelKey: "dns.healthDkim", valueKey: "dns.healthDkimNone", valueArgs: [selector] });
    } else {
      items.push({ id: "dkim", status: "pass", labelKey: "dns.healthDkim", valueKey: "dns.healthDkimFound", valueArgs: [selector], sublabel: dkimRecords[0].data });
    }
  }

  // 5. MTA-STS & TLS-RPT (informational / bonus hardening)
  const mtaRecords = (mtaSts.Answer || []).filter((a) => a.type === 16 && /v=STSv1\b/i.test(a.data));
  items.push(
    mtaRecords.length > 0
      ? { id: "mtaSts", status: "pass", labelKey: "dns.healthMtaSts", valueKey: "dns.healthMtaStsOk", sublabel: mtaRecords[0].data }
      : { id: "mtaSts", status: "info", labelKey: "dns.healthMtaSts", valueKey: "dns.healthMtaStsNone" }
  );

  const tlsRptRecords = (tlsRpt.Answer || []).filter((a) => a.type === 16 && /v=TLSRPTv1\b/i.test(a.data));
  items.push(
    tlsRptRecords.length > 0
      ? { id: "tlsRpt", status: "pass", labelKey: "dns.healthTlsRpt", valueKey: "dns.healthTlsRptOk", sublabel: tlsRptRecords[0].data }
      : { id: "tlsRpt", status: "info", labelKey: "dns.healthTlsRpt", valueKey: "dns.healthTlsRptNone" }
  );

  return items;
}
