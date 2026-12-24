import { test } from "node:test";
import assert from "node:assert/strict";
import entry from "../worker/index.mjs";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

const host = "https://gyschord-login.pas-presensi.workers.dev";
const site = "https://gyspnk.github.io/gyschordweb/";
const config = { version: 2, type: "note-aligned", pages: { 1: [{ noteIdx: 1, chord: "Dm" }] } };
const draft = { filename: "032_Satu, Dua.chord.json", base: null, config };
const app = { id: "app-id", secret: "test-client-secret", origin: host };
const access = { token: "test-grant", refresh: "test-refresh", login: "editor", refreshAt: Date.now() - 1, until: Date.now() + 60000 };

async function fixture() {
  const db = new DatabaseSync(":memory:");
  const AUTH = {
    prepare(query) {
      const statement = db.prepare(query);
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        first: async () => statement.get(...params) ?? null,
        run: async () => statement.run(...params),
      };
    },
  };
  const worker = { fetch: req => entry.fetch(req, { AUTH }) };
  const run = (url, init) => worker.fetch(new Request(host + url, init));
  await run("/setup");
  const data = {
    set: (k,v) => db.prepare("INSERT OR REPLACE INTO auth(id,value,expires) VALUES(?,?,?)").run(k, JSON.stringify(v), v.until ?? Number.MAX_SAFE_INTEGER),
    get: k => JSON.parse(db.prepare("SELECT value FROM auth WHERE id=?").get(k)?.value ?? "null"),
    has: k => !!db.prepare("SELECT id FROM auth WHERE id=?").get(k),
    delete: k => db.prepare("DELETE FROM auth WHERE id=?").run(k),
  };
  data.set("app", app);
  return { worker, data, run };
}
const put = (origin = host, body = draft) => ({
  method: "POST", headers: { Cookie: "__Host-gys=client", Origin: origin, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("reject cross-site writes, malformed chords, unsolicited callbacks and expired sessions", async () => {
  const { run, data } = await fixture();
  data.set("session:client", { ...access, refreshAt: Date.now() + 60000 });
  for (const pages of [{}, { 1: [{ noteIdx: 0, chord: "<script>" }] }]) {
    assert.equal((await run("/push", put(host, { ...draft, config: { ...config, pages } }))).status, 400);
  }
  data.delete("session:client");
  assert.equal((await run("/callback?state=bad&code=fake")).status, 400);
  assert.equal((await run("/push", put("https://wrong.test"))).status, 400);
  assert.equal((await run("/push", put())).status, 401);
  data.set("session:client", { ...access, until: Date.now() - 1000 });
  assert.equal((await run("/push", put())).status, 401);
});

test("only gyspnk can bootstrap the private app and setup cannot overwrite a registration", async t => {
  const { data, run } = await fixture();
  data.delete("app");
  const page = await run("/setup");
  const manifest = JSON.parse((await page.text()).match(/name="manifest" type="hidden" value="([^"]+)"/)[1].replaceAll("&quot;", "\""));
  assert.deepEqual(manifest.hook_attributes, { url: host + "/webhook", active: false });
  assert.deepEqual(manifest.default_permissions, { contents: "write" });
  assert.equal(manifest.public, false);
  const cookie = page.headers.get("set-cookie").split(";")[0];
  const path = "/registered?code=sample&state=" + cookie.split("=")[1];
  let id = 123;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    owner: { id }, client_id: app.id, client_secret: app.secret, pem: "unused",
    slug: "test", permissions: { contents: "write" },
  }));
  assert.equal((await run(path, { headers: { cookie } })).status, 400);
  assert.equal(data.has("app"), false);
  id = 306061080;
  assert.equal((await run(path, { headers: { cookie } })).status, 303);
  assert.deepEqual(data.get("app"), { ...app, slug: "test" });
  assert.equal((await run(path, { headers: { cookie } })).status, 400);
});

test("parallel tabs share one refresh, keep credentials server-side, and logout invalidates the cookie", async t => {
  const { run, data } = await fixture();
  data.set("session:client", access);
  const refresh = t.mock.method(globalThis, "fetch", async (_, options) => {
    assert.equal(options.body.get("refresh_token"), access.refresh);
    return Response.json({ access_token: "rotated-token", refresh_token: "rotated-refresh", expires_in: 28800 });
  });
  const review = () => run("/review", { headers: { Cookie: "__Host-gys=client" } });
  for (const result of await Promise.all([review(), review()])) {
    const html = await result.text();
    assert.match(html, /@editor/);
    assert.doesNotMatch(html, /rotated-|test-grant|test-client-secret/);
  }
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(data.get("session:client").refresh, "rotated-refresh");
  assert.equal((await run("/logout", put())).status, 303);
  assert.equal((await run("/push", put())).status, 401);
});

const executablePath = process.env.CHROMIUM_PATH ||
  [chromium.executablePath(), "/usr/bin/google-chrome", "/usr/bin/chromium"].find(p => existsSync(p));
test("editor opens a first-party tab, authenticates once and reports the saved commit", {
  skip: !executablePath && !process.env.CI, timeout: 60000,
}, async t => {
  const { worker } = await fixture();
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const files = p => readFileSync(new URL("../docs/" + p, import.meta.url), "utf8");
  let authCount = 0, pushed, challenge;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/access_token")) {
      const verifier = init.body.get("code_verifier");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      assert.equal(Buffer.from(digest).toString("base64url"), challenge);
      return Response.json({ access_token: access.token, refresh_token: access.refresh, expires_in: 28800 });
    }
    assert.equal(init.headers.Authorization, "Bearer " + access.token);
    if (url.endsWith("/user")) return Response.json({ login: access.login });
    if (url.endsWith("/gyschordweb")) return Response.json({ permissions: { push: true } });
    if (url.includes("/pdf/")) return Response.json({});
    if (init.method === "GET") return new Response(null, { status: 404 });
    pushed = JSON.parse(init.body);
    return Response.json({ commit: { sha: "a".repeat(40) } });
  });
  await context.route("**/*", async route => {
    const r = route.request(), url = new URL(r.url());
    if (r.url() === site) return route.fulfill({ contentType: "text/html", body: "<!doctype html><body>editor</body>" });
    if (r.url() === site + "js/chord-publish.mjs") return route.fulfill({ contentType: "text/javascript", body: files("js/chord-publish.mjs") });
    if (r.url() === site + "github-saved.html") return route.fulfill({ contentType: "text/html", body: files("github-saved.html") });
    if (url.origin === "https://github.com") {
      authCount++;
      challenge = url.searchParams.get("code_challenge");
      const back = host + "/callback?code=test&state=" + url.searchParams.get("state");
      return route.fulfill({ contentType: "text/html", body: "<script>location.replace(" + JSON.stringify(back) + ")</script>" });
    }
    if (url.origin !== host) return route.abort();
    const result = await worker.fetch(new Request(url, { method: r.method(), headers: await r.allHeaders(), body: r.postDataBuffer() }));
    const h = Object.fromEntries(result.headers);
    if (h["set-cookie"]) h["set-cookie"] = result.headers.getSetCookie().join("\n");
    // Playwright only intercepts the first hop of a redirect chain. Navigate
    // from each response so no request leaves the mocked browser context.
    if (result.status === 303) {
      const target = h.location;
      delete h.location;
      return route.fulfill({ headers: { ...h, "content-type": "text/html" },
        body: "<script>location.replace(" + JSON.stringify(target) + ")</script>" });
    }
    return route.fulfill({ status: result.status, headers: h, body: await result.text() });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(site);
  for (let i = 0; i < 2; i++) {
    await page.evaluate(async snapshot => {
      const { openPublisher } = await import("./js/chord-publish.mjs");
      openPublisher({ ...snapshot, isCurrent: () => true, saved: () => document.body.dataset.saved = "1" });
    }, draft);
    const next = context.waitForEvent("page");
    await page.locator("#github-login").click();
    const popup = await next;
    await popup.locator("#push").waitFor({ timeout: 8000 });
    assert.equal(authCount, 1);
    if (i === 0) {
      assert.equal(pushed, undefined);
      await popup.locator("#push").click();
      await page.locator("#publish-commit").waitFor();
      assert.equal(pushed.branch, "main");
      assert.deepEqual(JSON.parse(Buffer.from(pushed.content, "base64")), config);
      assert.equal(await page.locator("body").getAttribute("data-saved"), "1");
      await page.locator("#publish-close").click();
    } else {
      await popup.locator("#logout").click();
      await popup.waitForURL(host + "/signed-out", { timeout: 5000 });
    }
  }
});
