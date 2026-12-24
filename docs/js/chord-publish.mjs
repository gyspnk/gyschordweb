// The default flow uses a top-level Worker tab with a first-party HttpOnly
// cookie. Only the optional manual token fallback uses in-memory credentials.
const worker = "https://gyschord-login.pas-presensi.workers.dev";
const repo = "gyspnk/gyschordweb";
const branch = "main";
const api = "https://api.github.com";
let session = null;
let timer;

function disconnect() {
  clearTimeout(timer);
  session = null;
}
globalThis.addEventListener?.("pagehide", () => {
  disconnect();
  const dialog = document.getElementById("chord-publish-dialog");
  if (dialog) {
    dialog.querySelector("input").value = "";
    dialog.close();
  }
});

async function request(path, token, payload) {
  let response;
  try {
    response = await fetch(api + path, {
      method: payload ? "PUT" : "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        ...(payload && { "Content-Type": "application/json" }),
      },
      ...(payload && { body: JSON.stringify(payload) }),
      cache: "no-store", credentials: "omit", redirect: "error",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new Error(payload
      ? "Status push belum diketahui. Periksa koneksi dan coba lagi untuk mengecek hasilnya."
      : "GitHub tidak dapat dijangkau. Periksa koneksi internet.");
  }
  if (response.status === 401) {
    disconnect();
    throw new Error("Token ditolak atau kedaluwarsa. Hubungkan ulang akun GitHub.");
  }
  if (response.status === 403) {
    throw new Error("Akses ditolak. Periksa izin Contents, aturan cabang main, atau batas permintaan GitHub.");
  }
  if (!payload && response.status === 404 && path.includes("/contents/")) return null;
  if (response.status === 409 || response.status === 422) {
    throw new Error("GitHub menolak perubahan. Periksa versi file terbaru dan aturan cabang main.");
  }
  if (!response.ok) throw new Error("GitHub gagal memproses permintaan (" + response.status + "). Periksa akses repositori.");
  try {
    return await response.json();
  } catch {
    throw new Error("Respons GitHub tidak terbaca. Periksa file sebelum mencoba lagi.");
  }
}

function encodeData(config) {
  const bytes = new TextEncoder().encode(JSON.stringify(config, null, 2) + "\n");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function readFile(file) {
  if (!file) return null;
  try {
    if (file.type !== "file" || !file.sha || file.encoding !== "base64") throw new Error();
    const bytes = Uint8Array.from(atob(file.content), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Isi file GitHub tidak dapat diverifikasi. Push dibatalkan.");
  }
}

export async function publish(snapshot, token) {
  const { filename, base, config, isCurrent } = snapshot;
  if (!/^\d{3}[A-Za-z]?_[^/\\\x00-\x1F]+\.chord\.json$/.test(filename) || base === undefined) {
    throw new Error("File asal belum terverifikasi. Buka kembali pujian.");
  }
  const path = "/repos/" + repo + "/contents/docs/assets/chord/" + encodeURIComponent(filename);
  const file = await request(path + "?ref=" + branch, token);
  const remote = readFile(file);
  if (!isCurrent()) throw new Error("Pujian atau chord telah berubah. Buka kembali dialog GitHub.");
  if (JSON.stringify(remote) === JSON.stringify(config)) return null;
  // Compare with the file actually loaded by the editor, not just the SHA
  // returned now. The SHA then guards the interval between GET and PUT.
  if ((file && !remote) || JSON.stringify(remote) !== JSON.stringify(base)) {
    throw new Error("File di GitHub sudah berbeda. Unduh salinan edit Anda, lalu buka ulang versi terbaru. Tidak ada file yang ditimpa.");
  }
  const result = await request(path, token, {
    branch, message: (file ? "Update " : "Add ") + filename,
    content: encodeData(config),
    ...(file && { sha: file.sha }),
  });
  return result.commit.sha;
}

export function openPublisher(snapshot) {
  if (document.getElementById("chord-publish-dialog")) return;
  if (!window.isSecureContext || window.top !== window.self) {
    throw new Error("Buka situs langsung lewat HTTPS untuk menghubungkan GitHub.");
  }
  const dialog = document.createElement("dialog");
  dialog.id = "chord-publish-dialog";
  dialog.setAttribute("aria-labelledby", "publish-title");
  dialog.innerHTML = `
    <form autocomplete="off">
      <h2 id="publish-title">Simpan ke GitHub</h2>
      <strong id="publish-filename"></strong>
      <small id="publish-summary"></small>
      <div id="publish-oauth">
        <p>Konfirmasi di tab GitHub. Sesi tersimpan hingga 30 hari di browser ini.</p>
        <button type="button" id="github-login">Masuk dengan GitHub</button>
      </div>
      <button id="publish-manual" type="button">Gunakan token manual</button>
      <div id="publish-login">
        <a href="https://github.com/settings/personal-access-tokens/new?name=Kidung+Rohani&amp;target_name=gyspnk&amp;expires_in=7&amp;contents=write"
          target="_blank" rel="noopener noreferrer">Masuk GitHub dan buat token</a>
        <p>Pilih <b>Only select repositories</b> lalu <b>gyschordweb</b>. Pastikan izin Contents diatur ke <b>Read and write</b>.</p>
        <label for="publish-token">Token GitHub fine-grained</label>
        <input type="password" id="publish-token" autocomplete="off" spellcheck="false" autocapitalize="none" placeholder="github_pat_…">
        <small>Token hanya dipakai di tab ini selama 15 menit. Jangan masukkan kata sandi.</small>
      </div>
      <div id="publish-account" hidden>
        <span></span>
        <button type="button" id="publish-logout">Keluar</button>
      </div>
      <p role="status" aria-live="polite"></p>
      <a id="publish-commit" target="_blank" rel="noopener noreferrer" hidden>Lihat commit</a>
      <footer>
        <button type="button" id="publish-close">Batal</button>
        <button type="submit"></button>
      </footer>
    </form>`;
  const find = selector => dialog.querySelector(selector);
  const login = find("#publish-login");
  const account = find("#publish-account");
  const input = find("input");
  const status = find("[role=status]");
  const submit = find("[type=submit]");
  const logout = find("#publish-logout");
  const close = find("#publish-close");
  const count = Object.values(snapshot.config.pages).reduce((n, entries) => n + entries.length, 0);
  find("#publish-filename").textContent = snapshot.filename;
  find("#publish-summary").textContent = repo + " · " + branch + " · " + count + " chord";
  const oauth = find("#publish-oauth");
  const manual = find("#publish-manual");
  let manualMode = !!session;
  let done = false;
  let channel;
  manual.onclick = () => {
    manualMode = !manualMode;
    input.value = "";
    status.textContent = "";
    update();
  };
  find("#github-login").onclick = () => {
    if (!count || !snapshot.isCurrent()) {
      status.textContent = "Pastikan pujian aktif dan berisi chord.";
      return;
    }
    // POST the snapshot in a new tab so the unsaved PDF editor stays open.
    // Use a unique reply channel because GitHub may sever window.opener.
    const id = crypto.randomUUID();
    channel?.close();
    channel = new BroadcastChannel("chord-save-" + id);
    channel.onmessage = ({ data }) => {
      if (done || (data !== "same" && !/^[a-f0-9]{40}$/.test(data))) return;
      channel.postMessage("received");
      channel.close();
      complete(data === "same" ? null : data);
      update();
    };
    const form = document.createElement("form");
    form.target = "_blank";
    form.rel = "noopener";
    form.method = "post";
    form.action = worker + "/editor";
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = "draft";
    field.value = JSON.stringify({ id, filename: snapshot.filename, config: snapshot.config, base: snapshot.base });
    form.append(field);
    document.body.append(form);
    form.submit();
    form.remove();
    status.textContent = "Lanjutkan di tab baru, lalu pilih Push ke main.";
  };
  function complete(sha) {
    done = true;
    status.textContent = sha ? "Chord tersimpan di main." : "Chord sudah sama dengan versi di main.";
    if (sha) {
      const link = find("#publish-commit");
      link.href = "https://github.com/" + repo + "/commit/" + encodeURIComponent(sha);
      link.hidden = false;
    }
    snapshot.saved();
  }
  function update() {
    if (session && Date.now() >= session.expires) disconnect();
    oauth.hidden = done || manualMode;
    manual.hidden = done || !!session;
    manual.textContent = manualMode ? "Kembali ke login GitHub" : "Gunakan token manual";
    login.hidden = !manualMode || !!session || done;
    account.hidden = !session;
    find("#publish-account span").textContent = session ? "@" + session.login : "";
    submit.textContent = session ? "Push ke main" : "Hubungkan GitHub";
    submit.hidden = !manualMode || done;
    close.textContent = done ? "Tutup" : "Batal";
  }
  logout.onclick = () => {
    disconnect();
    status.textContent = "Akun telah diputus.";
    update();
  };
  close.onclick = () => dialog.close();
  dialog.addEventListener("keydown", event => event.stopPropagation());
  dialog.addEventListener("cancel", event => { if (submit.disabled) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    input.value = "";
    channel?.close();
    dialog.remove();
  }, { once: true });
  find("form").onsubmit = async event => {
    event.preventDefault();
    if (!manualMode || submit.disabled || done) return;
    if (login.hidden && (!session || Date.now() >= session.expires)) {
      update();
      status.textContent = "Sesi berakhir. Hubungkan kembali GitHub.";
      return;
    }
    close.disabled = logout.disabled = submit.disabled = input.disabled = true;
    status.removeAttribute("data-error");
    try {
      if (!session) {
        const token = input.value.trim();
        input.value = "";
        if (!/^github_pat_[a-zA-Z0-9_]+$/.test(token)) throw new Error("Gunakan token fine-grained GitHub.");
        status.textContent = "Memeriksa akun…";
        const user = await request("/user", token);
        if (!dialog.open || !user.login) return;
        const duration = 15 * 60 * 1000;
        session = { token, login: user.login, expires: Date.now() + duration };
        timer = setTimeout(disconnect, duration);
        status.textContent = "Akun terhubung. Periksa nama file sebelum push.";
      } else {
        if (!count) throw new Error("Chord masih kosong. Tambahkan chord sebelum push.");
        if (!snapshot.isCurrent()) throw new Error("Pujian sudah berubah. Buka kembali dialog GitHub.");
        status.textContent = "Memeriksa versi file dan menyimpan ke GitHub…";
        const active = session;
        const sha = await publish({
          ...snapshot,
          isCurrent: () => session === active && Date.now() < active.expires && snapshot.isCurrent(),
        }, active.token);
        complete(sha);
      }
    } catch (error) {
      status.dataset.error = "true";
      status.textContent = error.message;
    } finally {
      close.disabled = logout.disabled = submit.disabled = input.disabled = false;
      update();
    }
  };
  update();
  document.body.append(dialog);
  dialog.showModal();
}
