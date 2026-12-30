// Glass-while-typing probe: apply custom backgrounds via an init script,
// type into the composer, screenshot resting + typing states.
import { chromium } from "playwright";
import fs from "node:fs";

const outDir = "/tmp/glass-probe";
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const base = "http://localhost:3001";

const browser = await chromium.launch();

async function withCanvas(hex, label) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript((h) => {
    try { localStorage.setItem("onyx.app-background", h); } catch {}
  }, hex);
  const page = await ctx.newPage();
  // Establish the guest session first (the app names a guest on first visit).
  await page.goto(base + "/login", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(2500);
  await page.goto(base + "/chat", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4000);
  await page.screenshot({ path: `${outDir}/${label}-rest.png` });
  const ta = page.locator("textarea").first();
  if (await ta.count()) {
    await ta.click();
    await ta.type("Testing the glass appearance while typing a message here", { delay: 10 });
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${outDir}/${label}-typing.png` });
    console.log("OK", label);
  } else {
    console.log("FAIL", label, "no textarea");
  }
  await ctx.close();
}

await withCanvas("#f7f2ec", "paper");
await withCanvas("#04121c", "deepsea");
await withCanvas("#ff8a3d", "brightorange");

await browser.close();
console.log("DONE");
