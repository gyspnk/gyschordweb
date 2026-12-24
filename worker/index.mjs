// Single module for deploying from the Cloudflare dashboard.

const repo = "gyspnk/gyschordweb";
const pages = "https://gyspnk.github.io/gyschordweb/";
const orgID = 306061080;
const ttl = 30 * 86400;
const api = "https://api.github.com";
const headers = { "User-Agent": "gyschord-login", Accept: "application/vnd.github+json" };
const random = () => crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
const cookie = (key, value, seconds) =>
  "__Host-" + key + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds;
const readCookie = (req, key) => (req.headers.get("Cookie") || "").split(/;\s*/)
  .find(s => s.startsWith("__Host-" + key + "="))?.split("=")[1];
function redirect(to, ...cookies) {
  const h = new Headers({ Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) h.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers: h });
}
const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const invalid = () => page("Permintaan tidak valid", "Buka kembali GitHub dari Chord Editor.", 400);
const github = (url, init) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000), ...init });
function apiCall(token, path, payload) {
  return github(api + path, {
    method: payload ? "PUT" : "GET",
    headers: { ...headers, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: payload && JSON.stringify(payload),
  });
}
async function exchange(app, params) {
  const response = await github("https://github.com/login/oauth/access_token", {
    method: "POST", headers: { ...headers, Accept: "application/json" },
    body: new URLSearchParams({ client_id: app.id, client_secret: app.secret, ...params }),
  });
  if (!response.ok && response.status >= 500) throw new Error();
  const data = await response.json();
  if (!response.ok || !data.access_token || !data.refresh_token || !data.expires_in) return null;
  return { token: data.access_token, refresh: data.refresh_token, refreshAt: Date.now() + (data.expires_in - 120) * 1000 };
}

function validConfig(config) {
  if (config?.version !== 2 || config.type !== "note-aligned" || !config.pages ||
      typeof config.pages !== "object" || Array.isArray(config.pages) ||
      Object.keys(config).length !== 3) return false;
  let count = 0;
  for (const [page, entries] of Object.entries(config.pages)) {
    if (!/^[1-9]\d{0,2}$/.test(page) || !Array.isArray(entries)) return false;
    const seen = new Set();
    for (const item of entries) {
      if (!Number.isSafeInteger(item?.noteIdx) || seen.has(item.noteIdx) || Object.keys(item).length !== 2 ||
          typeof item.chord !== "string" || !/^[A-Ga-g1-7][A-Za-z0-9#♭♯/()+°,Δø. -]{0,47}$/.test(item.chord)) return false;
      seen.add(item.noteIdx);
      count++;
    }
  }
  return count > 0;
}

async function push(token, { filename, base, config }) {
  if (typeof filename !== "string" || !/^\d{3}[A-Za-z]?_[^/\\\x00-\x1f]{1,190}\.chord\.json$/.test(filename)
      || !validConfig(config) || base === undefined) return reply({ error: "Periksa nama file dan isi chord." }, 400);
  const root = "/repos/" + repo + "/contents/docs/assets/";
  const name = encodeURIComponent(filename);
  const pdf = await apiCall(token, root + "pdf/" + name.replace(/\.chord\.json$/, ".pdf") + "?ref=main");
  if (!pdf.ok) return reply({ error: "PDF asal tidak ditemukan atau akses ditolak." }, 403);
  await pdf.body?.cancel();
  const path = root + "chord/" + name;
  const file = await apiCall(token, path + "?ref=main");
  if (!file.ok && file.status !== 404) return reply({ error: "Gagal memeriksa file asal." }, 403);
  const data = file.ok ? await file.json() : null;
  if (file.ok && (data?.type !== "file" || !data.sha || data.encoding !== "base64")) return reply({ error: "File tidak dapat diverifikasi." }, 409);
  const remote = data ? JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
    Uint8Array.from(atob(data.content), c => c.charCodeAt(0)))) : null;
  if (JSON.stringify(remote) === JSON.stringify(config)) return reply({ sha: null });
  const conflict = () => reply({ error: "File sudah berubah. Unduh JSON lokal dan periksa versi terbaru sebelum mencoba lagi." }, 409);
  if ((data && !remote) || JSON.stringify(remote) !== JSON.stringify(base)) return conflict();
  let binary = "";
  for (const b of new TextEncoder().encode(JSON.stringify(config, null, 2) + "\n")) binary += String.fromCharCode(b);
  const result = await apiCall(token, path, {
    branch: "main", message: (data ? "Update " : "Add ") + filename,
    content: btoa(binary), ...(data && { sha: data.sha }),
  });
  if (result.status === 409 || result.status === 422) return conflict();
  if (!result.ok) return reply({ error: "Push ditolak. Periksa izin GitHub dan aturan main." }, 403);
  return reply({ sha: (await result.json()).commit.sha });
}

// D1 is bound only to the login Worker. Use bound parameters and never
// log request URLs, cookies or grants. A short lease serializes refresh
// across isolates without holding a transaction open during a network call.
export default {
  fetch(req, env) {
    return new ChordAuth(env.AUTH).fetch(req);
  },
};

const schema = "CREATE TABLE IF NOT EXISTS auth (id TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL, lease INTEGER NOT NULL DEFAULT 0)";
class ChordAuth {
  constructor(db) {
    this.db = db;
  }
  sql(query, ...args) {
    const statement = this.db.prepare(query);
    return args.length ? statement.bind(...args) : statement;
  }
  async init() {
    await this.sql(schema).run();
    await this.sql("CREATE INDEX IF NOT EXISTS expiry ON auth(expires)").run();
  }
  async get(key) {
    const row = await this.sql("SELECT value FROM auth WHERE id = ? AND expires > ?", key, Date.now()).first();
    return row ? JSON.parse(row.value) : null;
  }
  async insert(key, value) {
    return this.sql("INSERT INTO auth(id,value,expires) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id",
      key, JSON.stringify(value), value.until ?? Number.MAX_SAFE_INTEGER).first();
  }
  async remove(key) {
    await this.sql("DELETE FROM auth WHERE id = ?", key).run();
  }
  async session(key, app) {
    for (let i = 0; i < 5; i++) {
      const value = await this.get(key);
      if (!value || value.refreshAt > Date.now()) return value;
      const lease = Date.now() + 30000;
      const locked = await this.sql("UPDATE auth SET lease=? WHERE id=? AND lease < ? AND value=? RETURNING id",
        lease, key, Date.now(), JSON.stringify(value)).first();
      if (!locked) {
        await new Promise(resolve => setTimeout(resolve, 250 * (i + 1)));
        continue;
      }
      const next = await exchange(app, { grant_type: "refresh_token", refresh_token: value.refresh });
      if (!next) {
        await this.sql("DELETE FROM auth WHERE id=? AND lease=?", key, lease).run();
        return null;
      }
      const updated = { ...value, ...next };
      const saved = await this.sql("UPDATE auth SET value=?,lease=0 WHERE id=? AND lease=? AND expires>? RETURNING id",
        JSON.stringify(updated), key, lease, Date.now()).first();
      return saved ? updated : null;
    }
    throw new Error("Session busy");
  }
  async fetch(req) {
    try {
      return await this.route(req);
    } catch {
      if (new URL(req.url).pathname === "/push") return reply({ error: "Periksa status commit di GitHub sebelum mencoba lagi." }, 502);
      return page("Koneksi GitHub terputus", "Tutup tab ini dan coba lagi dari editor.", 502);
    }
  }
  async route(req) {
    const { origin, pathname: path, searchParams } = new URL(req.url);
    const source = req.headers.get("Origin");
    const get = req.method === "GET", post = req.method === "POST";
    const key = "session:" + readCookie(req, "gys");
    if (post && Number(req.headers.get("Content-Length")) > 262144) return invalid();
    if (post && path === "/editor") {
      if (source !== new URL(pages).origin) return invalid();
      const body = await req.formData();
      const draft = body.get("draft");
      if (typeof draft !== "string" || draft.length > 98304) return invalid();
      return receiveDraft(draft);
    }
    if (post && source !== origin) return invalid();
    if (post && path === "/logout") {
      await this.remove(key);
      return redirect("/signed-out", cookie("gys", "", 0));
    }
    if (get && path === "/signed-out") return page("Sudah keluar", "Sesi GitHub untuk editor ini sudah dihapus.");
    if (get && path === "/setup") await this.init();
    const app = await this.get("app");
    if (get && path === "/setup" && !app) {
      const state = random();
      const manifest = {
        name: "GYS Chord Editor PNK", url: pages, public: false,
        redirect_url: origin + "/registered", callback_urls: [origin + "/callback"],
        hook_attributes: { url: origin + "/webhook", active: false }, default_permissions: { contents: "write" },
      };
      return page("Hubungkan organisasi gyspnk", "Daftarkan aplikasi privat, lalu pasang hanya pada gyschordweb.", 200,
        { manifest, state, cookie: cookie("setup", state, 600) });
    }
    const code = searchParams.get("code");
    const state = searchParams.get("state");
    if (get && path === "/registered" && !app) {
      if (!code || !state || state !== readCookie(req, "setup")) return invalid();
      const result = await github(api + "/app-manifests/" + encodeURIComponent(code) + "/conversions", { method: "POST", headers });
      if (!result.ok) return invalid();
      const data = await result.json();
      if (data.owner?.id !== orgID || !data.client_id || !data.client_secret || !data.slug || data.permissions?.contents !== "write") return invalid();
      if (!await this.insert("app", { id: data.client_id, secret: data.client_secret, slug: data.slug, origin })) return invalid();
      return redirect("/setup", cookie("setup", "", 0));
    }
    if (!app || app.origin !== origin) return page("Login belum aktif", "Administrator perlu menyelesaikan pemasangan GitHub App.", 503);
    if (get && path === "/setup") return page("Pasang GitHub App", "Pilih Only select repositories dan centang gyschordweb.", 200, { slug: app.slug });
    const callback = origin + "/callback";
    if (get && path === "/callback") {
      const [expected, verifier] = (readCookie(req, "oauth") || "").split(".");
      if (!code || !state || state !== expected || !verifier) return invalid();
      const grant = await exchange(app, { code, code_verifier: verifier, redirect_uri: callback });
      if (!grant) return invalid();
      const user = await apiCall(grant.token, "/user");
      const access = await apiCall(grant.token, "/repos/" + repo);
      if (!user.ok || !access.ok || !(await access.json()).permissions?.push) {
        return page("Akses belum tersedia", "Periksa izin tulis akun dan pemasangan GitHub App pada gyschordweb.", 403);
      }
      const id = random();
      await this.remove(key);
      await this.insert("session:" + id, { ...grant, login: (await user.json()).login, until: Date.now() + ttl * 1000 });
      await this.sql("DELETE FROM auth WHERE expires <= ?", Date.now()).run();
      return redirect("/review", cookie("gys", id, ttl), cookie("oauth", "", 0));
    }
    if (get && (path === "/review" || path === "/")) {
      const session = await this.session(key, app);
      if (session) return review(session.login);
      const nonce = random(), verifier = random();
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      const params = new URLSearchParams({ client_id: app.id, redirect_uri: callback, scope: "offline_access",
        state: nonce, code_challenge_method: "S256", code_challenge: challenge });
      return redirect("https://github.com/login/oauth/authorize?" + params, cookie("oauth", nonce + "." + verifier, 600));
    }
    if (post && path === "/push" && req.headers.get("Content-Type") === "application/json") {
      const session = await this.session(key, app);
      if (!session) return reply({ error: "Sesi berakhir." }, 401);
      const body = await req.text();
      if (body.length > 98304) return invalid();
      return push(session.token, JSON.parse(body));
    }
    return invalid();
  }
}

const escape = input => String(input).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
function html(content, script = "", status = 200, cookie) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(`<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GitHub · Kidung Rohani</title><style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f3eee6;color:#30291e;font:16px/1.5 system-ui}
main{margin:16px;width:min(calc(100% - 32px),420px);padding:26px;border-radius:22px;box-shadow:0 8px 32px #68450017;background:#fffcf7;overflow-wrap:anywhere}
small{font-weight:700;color:#805927}h1{font:700 26px/1.18 Georgia,serif;margin:.5em 0}
button,a{display:inline-block;font:600 15px system-ui;color:white;background:#805927;text-decoration:none;border:0;border-radius:32px;padding:13px 20px;cursor:pointer}
button:disabled{opacity:.5}form{margin:0}#logout{background:transparent;color:#805927;padding-left:0}strong{display:block;margin-top:14px}
[hidden]{display:none}p:empty{display:none}
</style></head><body><main><small>KIDUNG ROHANI · GITHUB</small>${content}</main>
<script nonce="${nonce}">${script}</script></body></html>`, { status, headers: {
    "Content-Type": "text/html;charset=UTF-8", "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin",
    ...(cookie && { "Set-Cookie": cookie }),
  } });
}
function page(title, description, status, options = {}) {
  let markup = "<h1>" + escape(title) + "</h1><p>" + escape(description) + "</p>";
  if (options.manifest) markup += `<form method="post" action="https://github.com/organizations/gyspnk/settings/apps/new?state=${options.state}">
    <input name="manifest" type="hidden" value="${escape(JSON.stringify(options.manifest))}">
    <button>Daftarkan GitHub App</button></form>`;
  if (options.slug) markup += `<a href="https://github.com/apps/${encodeURIComponent(options.slug)}/installations/new">Pasang di GitHub</a>`;
  return html(markup, "", status, options.cookie);
}

// Store the draft in this top-level tab only. No third-party cookies, tokens
// in the opener, or credentials in the redirect to the static site.
function receiveDraft(draft) {
  return html("<p>Membuka GitHub…</p>", `
    sessionStorage.setItem("draft", ${JSON.stringify(draft).replaceAll("<", "\\u003c")});
    location.replace("/review");`);
}
function review(login) {
  return html(`<h1>Simpan chord</h1><div>Terhubung sebagai <b>@${escape(login)}</b></div>
    <strong id="song"></strong><p id="summary"></p>
    <button id="push" hidden>Push ke main</button>
    <p id="status" role="status"></p>
    <form action="/logout" method="post"><button id="logout">Keluar</button></form>`, `
    const draft = JSON.parse(sessionStorage.getItem("draft") || "null");
    const status = document.getElementById("status"), button = document.getElementById("push");
    if (!draft || !/^[a-f0-9-]{36}$/.test(draft.id)) {
      status.textContent = "Buka GitHub dari Chord Editor untuk menyimpan perubahan.";
    } else {
      document.getElementById("song").textContent = draft.filename;
      const count = Object.values(draft.config.pages).reduce((n, entries) => n + entries.length, 0);
      document.getElementById("summary").textContent = "gyspnk/gyschordweb · main · " + count + " chord";
      button.hidden = false;
      button.onclick = async () => {
        button.disabled = true;
        status.textContent = "Memeriksa versi dan menyimpan…";
        try {
          const r = await fetch("/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
          if (r.status === 401) return location.replace("/review");
          const result = await r.json();
          if (!r.ok) { status.textContent = result.error; button.disabled = false; return; }
          sessionStorage.removeItem("draft");
          location.replace("https://gyspnk.github.io/gyschordweb/github-saved.html#" + draft.id + "/" + (result.sha || "same"));
        } catch {
          status.textContent = "Periksa koneksi dan status commit sebelum mencoba lagi.";
          button.disabled = false;
        }
      };
    }
    document.getElementById("logout").onclick = () => sessionStorage.removeItem("draft");`);
}
