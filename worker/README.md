# Login GitHub untuk Chord Editor

Worker ini melayani satu repositori, `gyspnk/gyschordweb`. Tombol JSON tetap berfungsi tanpa Worker atau akun GitHub.

## Pemasangan awal

1. Buat satu Worker bernama `gyschord-login` di dasbor Cloudflare. Buat D1 privat `gyschord-login` dan tambahkan sebagai binding `AUTH` hanya pada Worker ini. Nonaktifkan log permintaan dan preview publik. Tempel seluruh `index.mjs` di Edit code dan deploy sebagai modul ES. Ini tidak memerlukan token build atau integrasi Git. Untuk deployment CLI dari folder ini, cocokkan database_id di konfigurasi Wrangler dengan database tersebut sebelum menjalankan `npx wrangler deploy`.
2. Cocokkan URL deployment dengan konstanta `worker` di `docs/js/chord-publish.mjs`. Jika berbeda, perbaiki konstanta itu, naikkan versi URL modul di `docs/js/viewer-core.js`, lalu jalankan `npm run version:bump` dari root repo sebelum merilis frontend.
3. Sebagai pemilik organisasi gyspnk, buka `/setup` pada URL Worker. Setujui pembuatan GitHub App privat dengan izin Contents read/write, lalu pilih **Only select repositories** dan hanya **gyschordweb**. Pastikan user access tokens memiliki masa kedaluwarsa. App ini tidak memerlukan webhook.
4. Di situs resmi, buka editor dan pilih **GitHub → Masuk dengan GitHub**. Periksa aplikasi yang meminta akses, akun, nama file, dan cabang sebelum memilih **Push ke main**. Login tidak membuat commit. Gunakan **Keluar** pada tab konfirmasi jika perangkat dipakai bersama.

## Data dan verifikasi

- Manifest dikonversi oleh Worker. Hanya konfigurasi OAuth yang diperlukan disimpan di D1. Private key instalasi dan webhook secret tidak disimpan. Jangan menyertakan rahasia dalam HTML, log, atau repositori.
- Cookie HttpOnly acak berlaku maksimal 30 hari di tab dan browser yang menggunakan profil yang sama. Worker memperbarui kredensial GitHub saat dibutuhkan. Keluar menghapus sesi server. Sesi kedaluwarsa langsung ditolak dan dibersihkan saat login berhasil berikutnya. Untuk mencabut izin aplikasi sepenuhnya, gunakan pengaturan akun GitHub.
- Tab konfirmasi menyimpan draf chord sementara di sessionStorage selama pengalihan login. Hanya ID permintaan dan SHA commit atau status tanpa perubahan yang dikembalikan ke editor.
- Jalankan `npm test` di root dengan Chromium. Tes menggunakan respons GitHub simulasi. Periksa Worker secara terpisah dengan `npx wrangler deploy --dry-run` dari folder ini.
