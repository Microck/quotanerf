import { chromium } from "playwright";
import { createServer } from "vite";

const browser = await chromium.launch();
let server;
try {
  server = await createServer({ server: { port: 0, open: false, hmr: false } });
  await server.listen();
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.goto(new URL("/proto.html", server.resolvedUrls.local[0]).href);
  const failures = [];
  // In the 5-hour demo data every provider's headline has a figure to measure.
  await page.getByRole("button", { name: "5 hours", exact: true }).click();
  await page.getByRole("button", { name: "History", exact: true }).click();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const expanded of [false, true]) {
      if (expanded) await page.getByRole("button", { name: "Expand", exact: true }).click();
      for (const provider of ["Claude Code", "Codex", "Antigravity"]) {
        await page.locator(".qn-providers").getByText(provider, { exact: true }).click();
        await page.locator(expanded ? ".qn-tier-strip button" : ".qn-plan-grid.qn-plan-row").first().waitFor();
        if (provider === "Antigravity") await page.locator(".qn-headline .font-adapter-mono").waitFor();
        const issues = await page.evaluate(async () => {
          await document.fonts.ready;
          for (const family of ["Neue Haas Unica Pro", "Adapter Mono"]) {
            if (!document.fonts.check('14px "' + family + '"')) throw new Error(family + " failed to load");
          }
          const ctx = document.createElement("canvas").getContext("2d");
          const issues = [];
          // A zero-height inline box ends on the baseline. Measure capital height
          // from there because centering line boxes hides differences between fonts.
          for (const row of document.querySelectorAll(".qn-plan-row, .qn-headline, .qn-cmd-btn, .qn-ranges button")) {
            const rect = row.getBoundingClientRect();
            if (!rect.height) continue;
            for (const label of row.querySelectorAll(":scope > span, :scope > code")) {
              if (!label.textContent.trim()) continue;
              const style = getComputedStyle(label);
              ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
              const mark = document.createElement("span");
              mark.style.display = "inline-block";
              label.append(mark);
              const baseline = mark.getBoundingClientRect().top;
              mark.remove();
              const center = baseline - ctx.measureText("H").actualBoundingBoxAscent / 2;
              const offset = center - rect.top - rect.height / 2;
              if (Math.abs(offset) > 1) issues.push(label.textContent + " " + offset.toFixed(2) + "px");
            }
          }
          return issues;
        });
        if (issues.length) failures.push({ width, expanded, provider, issues });
      }
      if (expanded) await page.getByRole("button", { name: "Close", exact: true }).click();
    }
  }
  if (failures.length) throw new Error(JSON.stringify(failures, null, 2));
  console.log("Alignment passed for all three providers in compact and expanded views.");
} finally {
  await Promise.all([browser.close(), server?.close()]);
}
