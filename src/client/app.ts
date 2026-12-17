import { initTheme } from "./theme.ts";
import { initI18n, onLocaleChange, t } from "./i18n.ts";
import { runDnsChecks } from "./dns-check.ts";
import { runDnsLookup, runDnsCompare, runDomainHealthCheck } from "./dns-tools.ts";
import { ReportExporter } from "./export-report.ts";
import { initHeadersCheck } from "./headers-check.ts";
import { initSnapshots } from "./snapshots.ts";
import { initAdblockHistory } from "./adblock-history.ts";
import { initDnsHistory } from "./dns-history.ts";
import { renderSkeletonRows } from "./ui-utils.ts";
import { startAdBlock, initAdblockUI, renderAdBlockIdle, refreshAdblockLocaleTexts } from "./adblock-ui.ts";
import { initSpeedTest, startSpeedTab, refreshSpeedLocaleTexts } from "./speed-ui.ts";

// i18n first: initTheme renders the theme menu through t(), and onLocaleChange
// only fires on a *change*, so a saved zh-TW visitor got an English menu.
initI18n();
initTheme();

if ("serviceWorker" in navigator && location.protocol === "https:") {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js"));
}

function initTooltips(): void {
  const tip = document.createElement("div");
  tip.className = "tooltip";
  tip.id = "tooltip";
  tip.setAttribute("role", "tooltip");
  document.body.appendChild(tip);

  let activeTarget: HTMLElement | null = null;

  function showTip(target: HTMLElement): void {
    const text = target.dataset.tooltip;
    if (!text) return;
    activeTarget?.removeAttribute("aria-describedby");
    activeTarget = target;
    target.setAttribute("aria-describedby", "tooltip");
    tip.textContent = text;
    tip.classList.add("visible");

    const rect = target.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
    let top = rect.top - tipRect.height - 6;
    if (top < 8) top = rect.bottom + 6;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function hideTip(): void {
    activeTarget?.removeAttribute("aria-describedby");
    activeTarget = null;
    tip.classList.remove("visible");
  }

  document.addEventListener("mouseenter", (e) => {
    if (!(e.target instanceof Element)) return;
    const target = e.target.closest("[data-tooltip]") as HTMLElement | null;
    if (!target) return;
    showTip(target);
  }, true);

  document.addEventListener("mouseleave", (e) => {
    if (e.target instanceof Element && e.target.closest("[data-tooltip]")) {
      hideTip();
    }
  }, true);

  // Keyboard accessibility: focusin/focusout
  document.addEventListener("focusin", (e) => {
    if (!(e.target instanceof Element)) return;
    const target = e.target.closest("[data-tooltip]") as HTMLElement | null;
    if (target) showTip(target);
  }, true);

  document.addEventListener("focusout", (e) => {
    if (e.target instanceof Element && e.target.closest("[data-tooltip]")) {
      hideTip();
    }
  }, true);

  // Mobile tap-to-toggle
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const target = e.target.closest("[data-tooltip]") as HTMLElement | null;
    if (target) {
      if (activeTarget === target) {
        hideTip();
      } else {
        showTip(target);
      }
    } else {
      hideTip();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideTip();
  });

  // Ensure all elements with data-tooltip are keyboard focusable
  const ensureFocusable = (el: HTMLElement) => {
    if (
      !el.hasAttribute("tabindex") &&
      !["BUTTON", "INPUT", "SELECT", "A", "TEXTAREA"].includes(el.tagName) &&
      !el.closest("button, a")
    ) {
      el.setAttribute("tabindex", "0");
      if (!el.hasAttribute("role")) el.setAttribute("role", "note");
    }
  };
  const makeFocusableIn = (root: Element | Document) => {
    if (root instanceof HTMLElement && root.hasAttribute("data-tooltip")) ensureFocusable(root);
    root.querySelectorAll<HTMLElement>("[data-tooltip]").forEach(ensureFocusable);
  };
  makeFocusableIn(document);
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node instanceof Element) makeFocusableIn(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initTooltips();
  renderInitialSkeletons();
  runDnsChecks();
  document.getElementById("dns-run-btn")?.addEventListener("click", () => runDnsChecks());
  initSpeedTest();
  initHeadersCheck();
  initSnapshots();
  initAdblockHistory();
  initDnsHistory();
  initAdblockUI();
  initShortcuts();

  initDnsWorkstation();

  // A deep link opens its tab through the same click handler, so #adblock
  // starts the probes. The browser's own jump is cancelled in CSS (.section).
  // #headers predates the Tools tab; old links still land there.
  const raw = location.hash.slice(1);
  const hash = raw === "headers" ? "tools" : raw;
  if (hash && document.getElementById(hash)?.classList.contains("section")) showTab(hash);

  // Idle-state texts live in the HTML in English; localize them on first load
  // and re-render all dynamic content when the locale changes.
  refreshSpeedLocaleTexts();
  onLocaleChange(() => {
    refreshAdblockLocaleTexts();
    refreshSpeedLocaleTexts();
  });
});

function renderInitialSkeletons(): void {
  const observedEl = document.getElementById("dns-observed-results");
  if (observedEl) renderSkeletonRows(observedEl, 1);

  const resolverEl = document.getElementById("dns-resolver-results");
  if (resolverEl) renderSkeletonRows(resolverEl, 3);

  const securityEl = document.getElementById("dns-security-results");
  if (securityEl) renderSkeletonRows(securityEl, 4);

  renderAdBlockIdle();
}

// Sections without a nav tab (About) are opened from links elsewhere, so no tab
// is left selected while they're showing.
function showTab(tab: string): void {
  document.querySelectorAll<HTMLElement>(".nav-link[data-tab]").forEach((l) => {
    const on = l.dataset.tab === tab;
    l.classList.toggle("active", on);
    l.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll(".section").forEach((s) => s.classList.toggle("active", s.id === tab));

  history.replaceState(null, "", `#${tab}`);
  window.scrollTo(0, 0);
  if (tab === "adblock") startAdBlock();
  if (tab === "speed") startSpeedTab();
}

// Tab navigation
function initTabs(): void {
  const links = document.querySelectorAll<HTMLAnchorElement>(".nav-link[data-tab]");
  links.forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      showTab(link.dataset.tab!);
    });
  });
  document.querySelectorAll<HTMLAnchorElement>("[data-show]").forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      showTab(a.dataset.show!);
    });
  });

  const keyStep: Record<string, (i: number, n: number) => number> = {
    ArrowRight: (i, n) => (i + 1) % n,
    ArrowLeft: (i, n) => (i - 1 + n) % n,
    Home: () => 0,
    End: (_, n) => n - 1,
  };
  links.forEach((link, i) => {
    link.addEventListener("keydown", (e) => {
      const step = keyStep[e.key];
      if (!step) return;
      e.preventDefault();
      const next = links[step(i, links.length)];
      next.focus();
      next.click();
    });
  });

  // Export button
  const exportBtn = document.getElementById("export-btn")!;
  exportBtn.setAttribute("aria-haspopup", "menu");
  exportBtn.setAttribute("aria-expanded", "false");
  exportBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    ReportExporter.showExportMenu();
  });
  document.querySelectorAll<HTMLButtonElement>(".export-option").forEach((btn) => {
    btn.addEventListener("click", () => {
      const format = btn.dataset.format;
      if (format === "markdown") ReportExporter.downloadMarkdown();
      else if (format === "pdf") ReportExporter.downloadPdf();
      else if (format === "json") ReportExporter.downloadJson();
      ReportExporter.hideExportMenu();
    });
  });
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof Element) || !e.target.closest(".export-dropdown")) ReportExporter.hideExportMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || exportBtn.getAttribute("aria-expanded") !== "true") return;
    ReportExporter.hideExportMenu();
    exportBtn.focus();
  });
}

function initDnsWorkstation(): void {
  const tabs = document.querySelectorAll<HTMLButtonElement>(".workstation-tab");
  const panels = document.querySelectorAll<HTMLElement>(".workstation-panel");

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const tool = tab.dataset.tool;
      tabs.forEach((t) => {
        t.classList.remove("active");
        t.setAttribute("aria-selected", "false");
      });
      tab.classList.add("active");
      tab.setAttribute("aria-selected", "true");

      panels.forEach((p) => {
        const isTarget = p.id === `dns-panel-${tool}`;
        p.classList.toggle("active", isTarget);
        p.hidden = !isTarget;
      });
    });
  });

  const wsKeyStep: Record<string, (i: number, n: number) => number> = {
    ArrowRight: (i, n) => (i + 1) % n,
    ArrowLeft: (i, n) => (i - 1 + n) % n,
    Home: () => 0,
    End: (_, n) => n - 1,
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("keydown", (e) => {
      const step = wsKeyStep[e.key];
      if (!step) return;
      e.preventDefault();
      const next = tabs[step(i, tabs.length)];
      next.focus();
      next.click();
    });
  });

  // Domain sync across workstation inputs
  const lookupInput = document.getElementById("dns-lookup-domain") as HTMLInputElement | null;
  const compareInput = document.getElementById("dns-compare-domain") as HTMLInputElement | null;
  const healthInput = document.getElementById("dns-health-domain") as HTMLInputElement | null;

  const syncDomain = (val: string) => {
    if (lookupInput && lookupInput.value !== val) lookupInput.value = val;
    if (compareInput && compareInput.value !== val) compareInput.value = val;
    if (healthInput && healthInput.value !== val) healthInput.value = val;
  };

  lookupInput?.addEventListener("input", () => syncDomain(lookupInput.value));
  compareInput?.addEventListener("input", () => syncDomain(compareInput.value));
  healthInput?.addEventListener("input", () => syncDomain(healthInput.value));

  // Button handlers
  document.getElementById("dns-lookup-btn")?.addEventListener("click", runDnsLookup);
  document.getElementById("dns-compare-btn")?.addEventListener("click", () => {
    // Ensure compare domain is synced to lookup domain
    if (compareInput && lookupInput && !compareInput.value) compareInput.value = lookupInput.value;
    runDnsCompare();
  });
  document.getElementById("dns-health-btn")?.addEventListener("click", () => {
    if (healthInput && lookupInput && !healthInput.value) healthInput.value = lookupInput.value;
    runDomainHealthCheck();
  });

  // Enter key listeners
  lookupInput?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") runDnsLookup();
  });
  compareInput?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") runDnsCompare();
  });
  healthInput?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") runDomainHealthCheck();
  });
  document.getElementById("dns-health-selector")?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") runDomainHealthCheck();
  });

  // Copy JSON button
  const copyBtn = document.getElementById("dns-copy-json-btn") as HTMLButtonElement | null;
  let copyJsonTimer: ReturnType<typeof setTimeout> | null = null;
  copyBtn?.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const codeEl = document.getElementById("dns-lookup-output");
    if (!codeEl || !codeEl.textContent) return;
    try {
      await navigator.clipboard.writeText(codeEl.textContent);
      copyBtn.textContent = t("dns.copied") || "Copied!";
      copyBtn.classList.add("btn-copied");
      if (copyJsonTimer) clearTimeout(copyJsonTimer);
      copyJsonTimer = setTimeout(() => {
        copyBtn.textContent = t("dns.copyJson");
        copyBtn.classList.remove("btn-copied");
        copyJsonTimer = null;
      }, 2000);
    } catch {
      // Ignore clipboard permission issues
    }
  });
}

function initShortcuts(): void {
  const dialog = document.getElementById("shortcuts-dialog") as HTMLElement | null;
  const openBtn = document.getElementById("shortcuts-open-btn") as HTMLButtonElement | null;
  const closeBtn = document.getElementById("shortcuts-close-btn") as HTMLButtonElement | null;
  let lastFocused: HTMLElement | null = null;

  const openDialog = () => {
    if (!dialog || !dialog.hidden) return;
    lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.hidden = false;
    closeBtn?.focus();
  };

  const closeDialog = () => {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    lastFocused?.focus();
    lastFocused = null;
  };

  openBtn?.addEventListener("click", openDialog);
  closeBtn?.addEventListener("click", closeDialog);
  dialog?.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog();
  });
  dialog?.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  const tabKeys: Record<string, string> = { "1": "dns", "2": "speed", "3": "adblock", "4": "tools" };

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dialog && !dialog.hidden) {
      closeDialog();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;

    if (tabKeys[e.key]) {
      e.preventDefault();
      showTab(tabKeys[e.key]);
      return;
    }
    if (e.key === "?") {
      e.preventDefault();
      if (dialog && !dialog.hidden) closeDialog();
      else openDialog();
      return;
    }
    if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      const activeSection = document.querySelector<HTMLElement>(".section.active")?.id;
      if (activeSection === "dns") (document.getElementById("dns-run-btn") as HTMLButtonElement | null)?.click();
      else if (activeSection === "speed") (document.getElementById("speed-start-btn") as HTMLButtonElement | null)?.click();
      else if (activeSection === "adblock") (document.getElementById("adblock-rerun-btn") as HTMLButtonElement | null)?.click();
      else if (activeSection === "tools") (document.getElementById("headers-url-input") as HTMLInputElement | null)?.focus();
    }
  });
}

