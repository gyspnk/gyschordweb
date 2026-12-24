# Login GitHub untuk Chord Editor

Worker ini melayani satu repositori, `gyspnk/gyschordweb`. Tombol JSON tetap berfungsi tanpa Worker atau akun GitHub.

## Pemasangan awal

1. Deploy dari folder `worker` dengan `npx wrangler deploy` atau melalui Workers Builds dengan root directory `worker`. Gunakan nama `gyschord-login`. Binding SQLite Durable Object `AUTH` dibuat melalui migrasi pada konfigurasi Wrangler. Jangan menghapus namespace saat memperbarui kode.
2. Cocokkan URL deployment dengan konstanta `worker` di `docs/js/chord-publish.mjs`. Jika berbeda, perbaiki konstanta itu, naikkan versi URL modul di `docs/js/viewer-core.js`, lalu jalankan `npm run version:bump` dari root repo sebelum merilis frontend.
3. Sebagai pemilik organisasi gyspnk, buka `/setup` pada URL Worker. Setujui pembuatan GitHub App privat dengan izin Contents read/write, lalu pilih **Only select repositories** dan hanya **gyschordweb**. Pastikan user access tokens memiliki masa kedaluwarsa. App ini tidak memerlukan webhook.
4. Di situs resmi, buka editor dan pilih **GitHub → Masuk dengan GitHub**. Periksa aplikasi yang meminta akses, akun, nama file, dan cabang sebelum memilih **Push ke main**. Login tidak membuat commit. Gunakan **Keluar** pada tab konfirmasi jika perangkat dipakai bersama.

## Data dan verifikasi

- Manifest dikonversi oleh Worker. Hanya konfigurasi OAuth yang diperlukan disimpan di Durable Object. Private key instalasi dan webhook secret tidak disimpan. Jangan menyertakan rahasia dalam HTML, log, atau repositori.
- Cookie HttpOnly acak berlaku maksimal 30 hari di tab dan browser yang menggunakan profil yang sama. Worker memperbarui kredensial GitHub saat dibutuhkan. Keluar menghapus sesi server. Untuk mencabut izin aplikasi sepenuhnya, gunakan pengaturan akun GitHub.
- Tab konfirmasi menyimpan draf chord sementara di sessionStorage selama pengalihan login. Hanya ID permintaan dan SHA commit atau status tanpa perubahan yang dikembalikan ke editor.
- Jalankan `npm test` di root dengan Chromium. Tes menggunakan respons GitHub simulasi. Periksa Worker secara terpisah dengan `npx wrangler deploy --dry-run` dari folder ini.
