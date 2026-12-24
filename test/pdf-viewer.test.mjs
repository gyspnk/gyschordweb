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
    // Wait for the transition after rotating or resizing the viewer.
    await page.waitForFunction(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return Math.abs(rect.left + rect.width / 2 - innerWidth / 2) < 1;
    }, selector, { timeout: 3000 });
    const box = await el.boundingBox();
    assert.ok(Math.abs(box.x + box.width / 2 - page.viewportSize().width / 2) < 1, selector);
  }
  const brand = await page.locator(".app-brand").boundingBox();
  const heading = await page.locator(".app-brand h1").boundingBox();
  assert.ok(Math.abs(heading.x - brand.x) < 1, "Kidung Rohani should stay left aligned");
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
  // All viewer controls are nested in .header-left. A portrait grid that
  // places this container in the first column pushes the title to the edge.
  for (const [width, height] of [[1024, 1366], [1025, 1366], [1280, 1920], [1280, 800], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await centered("#pdf-viewer-title");
    await centered("#pdf-viewer-number");
  }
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
  const githubRequests = [];
  page.on("request", req => {
    if (req.url().startsWith("https://api.github.com/")) githubRequests.push(req.method());
  });
  await page.context().setOffline(true);
  const download = page.waitForEvent("download");
  await page.locator("#chord-save-btn").click();
  const saved = await download;
  const buffer = readFileSync(await saved.path());
  await page.context().setOffline(false);
  assert.deepEqual(githubRequests, []);
  assert.equal(saved.suggestedFilename(), "432_Pengertian Yang Mendalam.chord.json");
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
  await t.test("publish via GitHub without persisting credentials or overwriting concurrent edits", async () => {
    const token = "github_pat_" + "example";
    const filename = saved.suggestedFilename();
    const path = "/repos/gyspnk/gyschordweb/contents/docs/assets/chord/" + filename;
    const source = readFileSync(docs + "assets/chord/" + filename);
    let remote = source;
    const puts = [];
    await page.route("https://api.github.com/**", route => {
      const req = route.request();
      const url = new URL(req.url());
      assert.equal(req.headers().authorization, "Bearer " + token);
      if (url.pathname === "/user") return route.fulfill({ json: { login: "tester" } });
      assert.equal(decodeURIComponent(url.pathname), path);
      if (req.method() === "GET") {
        assert.equal(url.search, "?ref=main");
        return route.fulfill({ json: { type: "file", encoding: "base64", sha: "rev1",
          content: remote.toString("base64") } });
      }
      assert.equal(req.method(), "PUT");
      const body = req.postDataJSON();
      puts.push(body);
      remote = Buffer.from(body.content, "base64");
      return route.fulfill({ json: { commit: { sha: "abc123" } } });
    });
    const open = page.locator("#chord-publish-btn");
    const submit = page.locator("#chord-publish-dialog [type=submit]");
    const status = page.locator("#chord-publish-dialog [role=status]");
    await open.click();
    await page.locator("#github-login").waitFor();
    assert.ok(!await page.locator("#publish-token").isVisible());
    await page.locator("#publish-manual").click();
    await page.locator("#publish-token").fill(token);
    await submit.click();
    await page.locator("#publish-account").filter({ hasText: "@tester" }).waitFor();
    assert.equal(puts.length, 0);
    await submit.click();
    await page.locator("#publish-commit").waitFor();
    assert.equal(puts.length, 1);
    assert.equal(puts[0].sha, "rev1");
    assert.equal(puts[0].branch, "main");
    assert.deepEqual(JSON.parse(remote), JSON.parse(buffer));
    assert.ok(!JSON.stringify(puts).includes(token));
    assert.ok(!await page.evaluate(t => JSON.stringify([localStorage, sessionStorage]).includes(t), token));
    await page.locator("#publish-close").click();
    await open.click();
    await submit.click();
    await status.filter({ hasText: "sudah sama" }).waitFor();
    await page.locator("#publish-close").click();
    remote = source;
    await open.click();
    await submit.click();
    await status.filter({ hasText: "sudah berbeda" }).waitFor();
    assert.equal(puts.length, 1);
    await page.locator("#publish-logout").click();
    await page.locator("#publish-token").waitFor();
    await page.locator("#publish-close").click();
  });
  await page.waitForFunction(() => typeof toggleLyricsView === "function");
  await page.evaluate(() => toggleLyricsView());
  await page.locator(".lh-title").filter({ hasText: "432" }).waitFor();
  await centered(".lh-title");
});
