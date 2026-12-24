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
export function page(title, description, status, options = {}) {
  let markup = "<h1>" + escape(title) + "</h1><p>" + escape(description) + "</p>";
  if (options.manifest) markup += `<form method="post" action="https://github.com/organizations/gyspnk/settings/apps/new?state=${options.state}">
    <input name="manifest" type="hidden" value="${escape(JSON.stringify(options.manifest))}">
    <button>Daftarkan GitHub App</button></form>`;
  if (options.slug) markup += `<a href="https://github.com/apps/${encodeURIComponent(options.slug)}/installations/new">Pasang di GitHub</a>`;
  return html(markup, "", status, options.cookie);
}

// Store the draft in this top-level tab only. No third-party cookies, tokens
// in the opener, or credentials in the redirect to the static site.
export function receiveDraft(draft) {
  return html("<p>Membuka GitHub…</p>", `
    sessionStorage.setItem("draft", ${JSON.stringify(draft).replaceAll("<", "\\u003c")});
    location.replace("/review");`);
}
export function review(login) {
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
