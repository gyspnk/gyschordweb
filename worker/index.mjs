import { page, review, receiveDraft } from "./pages.mjs";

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

export function validConfig(config) {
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
  const remote = data ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(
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

// The only public entry point is fetch. App secrets and user grants stay
// inside one SQLite-backed object. Never log request URLs, cookies or tokens.
export default {
  fetch(req, env) {
    return env.AUTH.get(env.AUTH.idFromName("gyspnk/gyschordweb")).fetch(req);
  },
};

export class ChordAuth {
  constructor(state) {
    this.db = state.storage;
    this.refreshes = new Map();
  }
  async alarm() {
    const rows = await this.db.list({ prefix: "session:" });
    for (const [key, value] of rows) if (value.until <= Date.now()) await this.db.delete(key);
    if (rows.size) await this.db.setAlarm(Date.now() + 86400000);
  }
  async refresh(key, session, app) {
    const next = await exchange(app, { grant_type: "refresh_token", refresh_token: session.refresh });
    return this.db.transaction(async tx => {
      const current = await tx.get(key);
      if (!current || current.until <= Date.now()) return null;
      if (!next) {
        await tx.delete(key);
        return null;
      }
      const updated = { ...session, ...next };
      await tx.put(key, updated);
      return updated;
    });
  }
  async session(key, app) {
    const value = await this.db.get(key);
    if (!value || value.until <= Date.now()) return null;
    if (value.refreshAt > Date.now()) return value;
    // Refresh tokens are single-use, even when two tabs submit together.
    if (!this.refreshes.has(key)) {
      this.refreshes.set(key, this.refresh(key, value, app).finally(() => this.refreshes.delete(key)));
    }
    return this.refreshes.get(key);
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
      await this.db.delete(key);
      return redirect("/signed-out", cookie("gys", "", 0));
    }
    if (get && path === "/signed-out") return page("Sudah keluar", "Sesi GitHub untuk editor ini sudah dihapus.");
    const app = await this.db.get("app");
    if (get && path === "/setup" && !app) {
      const state = random();
      const manifest = {
        name: "GYS Chord Editor PNK", url: pages, public: false,
        redirect_url: origin + "/registered", callback_urls: [origin + "/callback"],
        hook_attributes: { active: false }, default_permissions: { contents: "write" },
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
      await this.db.transaction(async tx => {
        if (await tx.get("app")) throw new Error();
        await tx.put("app", { id: data.client_id, secret: data.client_secret, slug: data.slug, origin });
      });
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
      await this.db.delete(key);
      await this.db.put("session:" + id, { ...grant, login: (await user.json()).login, until: Date.now() + ttl * 1000 });
      if (!(await this.db.getAlarm())) await this.db.setAlarm(Date.now() + 86400000);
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
