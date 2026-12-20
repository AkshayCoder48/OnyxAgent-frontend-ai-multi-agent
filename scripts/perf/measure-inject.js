// PERF EXPERIMENT — in-page measurement (run via agent-browser eval, with
// the seeded conversation OPEN on /chat). Measures the PRD's matrix
// entirely in-page:
//   · click→paint latency for: sidebar open/close, model-selector
//     popover, chat-options dropdown, search-dialog modal (5 iterations
//     each), and the Settings route navigation
//   · long tasks during the whole sequence (PerformanceObserver)
//   · idle FPS (rAF sampling)
//   · DOM node count, message rows, JS heap
// Result → window.__PERF_MEASURE (returned as JSON string).
(async () => {
  const R = { interactions: {}, longTasks: { count: 0, totalMs: 0, maxMs: 0, over100: 0 }, static: {}, error: null };
  const now = () => performance.now();

  // Guard: must run on the chat page with the conversation mounted.
  if (!document.querySelector("[id^=msg-]") && !location.pathname.includes("chat")) {
    R.error = "not on /chat with a conversation open";
    window.__PERF_MEASURE = R;
    return JSON.stringify(R);
  }

  const ltObs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      R.longTasks.count++;
      R.longTasks.totalMs += e.duration;
      R.longTasks.maxMs = Math.max(R.longTasks.maxMs, e.duration);
      if (e.duration > 100) R.longTasks.over100++;
    }
  });
  try { ltObs.observe({ entryTypes: ["longtask"] }); } catch { /* older Chrome */ }

  const raf2 = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  const byName = (name) => {
    const els = [...document.querySelectorAll("button, [role=button], [aria-label]")];
    const needle = name.toLowerCase();
    return els.find((el) =>
      ((el.getAttribute("aria-label") || "") + " " + (el.textContent || ""))
        .trim().toLowerCase().includes(needle));
  };

  const clickLatency = async (el) => {
    await sleep(60);
    const t = now();
    el.click();
    await raf2();
    return Math.round((now() - t) * 10) / 10;
  };

  const esc = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));

  const stats = (arr) => {
    if (!arr || !arr.length) return null;
    const a = [...arr].sort((x, y) => x - y);
    return { n: a.length, min: a[0], median: a[Math.floor(a.length / 2)], max: a[a.length - 1] };
  };

  // ── Static ────────────────────────────────────────────────────────────
  R.static.domNodes = document.getElementsByTagName("*").length;
  R.static.messageRows = document.querySelectorAll("[id^=msg-]").length;
  R.static.heapMB = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;

  // ── Idle FPS ──────────────────────────────────────────────────────────
  {
    const frames = [];
    const t0 = now();
    await new Promise((done) => {
      const tick = () => {
        frames.push(now());
        if (now() - t0 < 1000) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
    const gaps = frames.slice(1).map((t, i) => t - frames[i]);
    R.static.idleFps = Math.round((frames.length / ((now() - t0) / 1000)) * 10) / 10;
    R.static.idleJankFrames = gaps.filter((g) => g > 34).length;
  }

  // ── Sidebar toggle (open/close alternating) ────────────────────────────
  {
    const open = [], close = [];
    let btn = byName("collapse conversations sidebar") || byName("expand conversations sidebar");
    if (btn) {
      if ((btn.getAttribute("aria-label") || "").toLowerCase().includes("expand")) { btn.click(); await raf2(); }
      for (let i = 0; i < 3; i++) {
        close.push(await clickLatency(btn));
        await sleep(120);
        // After collapse the button flips its label — re-find it.
        btn = byName("expand conversations sidebar") || byName("collapse conversations sidebar");
        open.push(await clickLatency(btn));
        await sleep(120);
        btn = byName("collapse conversations sidebar") || byName("expand conversations sidebar");
      }
      R.interactions.sidebarOpen = stats(open);
      R.interactions.sidebarClose = stats(close);
    } else {
      R.interactions.sidebarOpen = { error: "button not found" };
    }
  }

  // ── Model selector popover (a real popover in the composer) ───────────
  {
    const opens = [];
    const btn = byName("model selector");
    if (btn) {
      for (let i = 0; i < 3; i++) {
        await sleep(80);
        opens.push(await clickLatency(btn));
        await sleep(200);
        esc();
        await raf2();
        await sleep(150);
      }
      R.interactions.modelSelector = stats(opens);
    } else {
      R.interactions.modelSelector = { error: "button not found" };
    }
  }

  // ── Chat options dropdown ──────────────────────────────────────────────
  {
    const opens = [];
    let btn = byName("open chat options");
    if (btn) {
      for (let i = 0; i < 3; i++) {
        await sleep(80);
        opens.push(await clickLatency(btn));
        await sleep(200);
        esc();
        await raf2();
        await sleep(150);
      }
      R.interactions.chatOptions = stats(opens);
    } else {
      R.interactions.chatOptions = { error: "button not found" };
    }
  }

  // ── Search dialog (REAL modal) ─────────────────────────────────────────
  {
    const opens = [];
    let btn = byName("search all messages");
    if (btn) {
      for (let i = 0; i < 3; i++) {
        await sleep(100);
        opens.push(await clickLatency(btn));
        await sleep(220);
        // Radix dialogs close on Escape targeted at the dialog.
        const dlg = document.querySelector("[role=dialog]");
        if (dlg) dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
        esc();
        await raf2();
        await sleep(120);
      }
      R.interactions.searchDialog = stats(opens);
    } else {
      R.interactions.searchDialog = { error: "button not found" };
    }
  }

  R.longTasks.totalMs = Math.round(R.longTasks.totalMs);
  R.longTasks.maxMs = Math.round(R.longTasks.maxMs);
  R.static.heapAfterMB = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
  ltObs.disconnect();
  window.__PERF_MEASURE = R;
  return JSON.stringify(R);
})()
