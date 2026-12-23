// Use the browser shipped on GitHub Actions, or set CHROMIUM_PATH locally.
// Run against the actual built site, including the worker and real scores.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const executablePath = process.env.CHROMIUM_PATH ||
  [chromium.executablePath(), "/usr/bin/google-chrome", "/usr/bin/chromium"].find(p => existsSync(p));
const base = "https://viewer.test/gyschordweb/";
const docs = fileURLToPath(new URL("../docs/", import.meta.url));

test("PDF text segmentation, chord rows, editor and mobile headers", {
  skip: !executablePath && !process.env.CI && "Set CHROMIUM_PATH or install Playwright Chromium",
  timeout: 90000,
}, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, serviceWorkers: "block",
  });
  await page.route("**/*", route => {
    const url = route.request().url();
    if (!url.startsWith(base)) return route.abort();
    const path = decodeURIComponent(new URL(url).pathname.slice(new URL(base).pathname.length));
    if (path.includes("..")) return route.abort();
    const file = docs + (path || "index.html");
    if (!existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file, ...(file.endsWith(".mjs") && { contentType: "text/javascript" }) });
  });
  await page.goto(base);
  await page.waitForFunction(() => typeof pujianItems !== "undefined" && pujianItems.length > 430);
  async function centered(selector) {
    const el = page.locator(selector);
    await el.waitFor();
    assert.ok((await el.textContent()).trim());
    const box = await el.boundingBox();
    assert.ok(Math.abs(box.x + box.width / 2 - page.viewportSize().width / 2) < 1, selector);
  }
  await centered(".app-brand h1");
  await page.evaluate(() => openPdfViewer(pujianItems.findIndex(s => s.fileHref.includes("432_"))));
  await page.locator(".note-chord-marker").first().waitFor();
  const stats = await page.evaluate(() => {
    const notes = pageNotesCache[1].notes;
    const rows = {};
    for (const marker of document.querySelectorAll(".note-chord-marker")) {
      const row = notes[marker.dataset.noteIdx].rowIndex;
      rows[row] = (rows[row] || 0) + 1;
    }
    return [notes.length, rows];
  });
  assert.deepEqual(stats, [384, { 0: 5, 4: 5, 8: 5, 12: 6, 16: 3 }]);
  assert.deepEqual(await page.evaluate(async () => {
    const counts = [];
    for (const [number, n] of [["343", 2], ["367", 1], ["437", 1]]) {
      const song = pujianItems.find(s => s.fileHref.includes(number + "_"));
      const task = pdfjsLib.getDocument({ url: song.fileHref });
      try {
        const data = await _computePageNotes(await (await task.promise).getPage(n));
        counts.push(data.notes.length);
        if (number === "437") counts.push(data.notes[16].str);
      } finally {
        await task.destroy();
      }
    }
    return counts;
  }), [232, 593, 532, "7"]);
  await centered(".song-title-wrapper");
  await page.evaluate(() => {
    if (!chordsHidden) onToggleChordsHidden();
    for (let i = 0; i < EDITOR_ON_TAPS; ++i) handleTitleActivatorTap();
  });
  const target = page.locator('.note-target[data-note-idx="5"]');
  await target.waitFor();
  assert.equal(await page.evaluate(() => chordsHidden), false);
  const marker = page.locator('.note-chord-marker[data-note-idx="5"]');
  const original = await marker.innerText();
  await target.click();
  await page.locator("#chord-input").fill("Am7");
  await page.locator("#chord-input-dialog button[type=button]").click();
  assert.equal(await marker.innerText(), original);
  await target.click();
  await page.locator("#chord-input").fill("Am7");
  await page.locator("#chord-input-dialog button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector('.note-chord-marker[data-note-idx="5"]')?.textContent === "Am7");
  if (await page.locator("#chord-editor-toolbar.is-collapsed").count()) {
    await page.locator("#chord-editor-toggle-btn").click();
  }
  const download = page.waitForEvent("download");
  await page.locator("#chord-save-btn").click();
  const saved = await download;
  const buffer = readFileSync(await saved.path());
  assert.equal(JSON.parse(buffer).pages["1"].length, 24);
  await marker.click();
  await page.locator("#chord-input").fill("");
  await page.locator("#chord-input").press("Enter");
  await marker.waitFor({ state: "detached" });
  const picker = page.waitForEvent("filechooser");
  await page.locator("#chord-load-btn").click();
  await (await picker).setFiles({ name: saved.suggestedFilename(), mimeType: "application/json", buffer });
  assert.equal(await marker.innerText(), "Am7");
  assert.equal(await page.locator(".note-chord-marker").count(), 24);
  await page.waitForFunction(() => typeof toggleLyricsView === "function");
  await page.evaluate(() => toggleLyricsView());
  await page.locator(".lh-title").filter({ hasText: "432" }).waitFor();
  await centered(".lh-title");
});
