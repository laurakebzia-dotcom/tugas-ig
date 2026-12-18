# IG Follow Bot (PR.SOCIAL)

Bot + dashboard web dalam satu file: `server.mjs`.

- Login **pakai cookies saja** (PR.SOCIAL + Instagram), tanpa VNC.
- Dashboard: input cookies, **Cek Koneksi**, lalu **Start/Stop**.
- Mengerjakan task **Follow Instagram** di PR.SOCIAL.
- Verifikasi follow (`Follow/Ikuti` -> `Following/Mengikuti/Diikuti/Requested`) sebelum klik `Check my follow`.
- Jeda otomatis **20 detik setiap 1 task** berhasil (bisa diubah dengan `PAUSE_EVERY` / `PAUSE_SECONDS`).
- Jika task kosong/habis, cek ulang tiap **20 detik** lalu lanjut otomatis saat task ada.
- Warning keras Instagram (login wall/challenge/akun dibatasi sementara/suspicious activity) -> bot stop.
- Warning rate-limit (`try again later` / action blocked / restrict activity) -> cancel task, skip, cooldown, lanjut.

## Dependensi

- Node.js 18+ (disarankan 20+)
- NPM
- Playwright (`playwright`)
- Chromium Playwright

## Instalasi di proot Ubuntu (Termux) — lengkap

```bash
# 1) Di Termux (Android)
pkg update -y
pkg install -y proot-distro git

# 2) Install & masuk Ubuntu
proot-distro install ubuntu
proot-distro login ubuntu

# 3) Di dalam Ubuntu (proot)
apt update
apt install -y nodejs npm git ca-certificates

# 4) Ambil kode bot
git clone https://github.com/laurakebzia-dotcom/tugas-ig.git
cd tugas-ig/ig-bot

# 5) Install dependency Node
npm install
npm i playwright

# 6) Install Chromium untuk Playwright + dependency sistem
npx playwright install chromium
npx playwright install-deps chromium
```

Jika `npx playwright install-deps` butuh sudo:

```bash
apt install -y sudo
sudo npx playwright install-deps chromium
```

## Menjalankan bot

```bash
cd ~/tugas-ig/ig-bot
PORT=8787 node server.mjs
```

Lalu buka dashboard di browser:

```text
http://localhost:8787
```

## Login pakai cookies (wajib)

1. Buka dashboard `http://localhost:8787`.
2. Tempel **cookies PR.SOCIAL** dan **cookies Instagram** (format JSON array).
3. Klik **Simpan Cookies**.
4. Klik **Cek Koneksi** (bot akan membuka PR.SOCIAL + Instagram pakai cookies).
5. Jika keduanya `OK`, klik **Start** (atau tombol **Cek Koneksi & Start**).

Cookies disimpan lokal di file `COOKIES_FILE` (default: `/tmp/kilo2/ig-bot/cookies.json`). Jangan commit/share file cookies.

### Format cookies yang diterima

JSON array (disarankan):

```json
[
  {
    "name": "sessionid",
    "value": "...",
    "domain": ".instagram.com",
    "path": "/",
    "secure": true,
    "httpOnly": true,
    "sameSite": "None"
  }
]
```

Juga menerima format Netscape cookie file atau header `name=value; name2=value2`.

### Cookies yang dibutuhkan

- **PR.SOCIAL**: cookie login yang aktif (contoh: `token`, `kd`/session sesuai akun Anda).
- **Instagram**: minimal `sessionid` (biasanya juga `csrftoken`, `ds_user_id`, `mid`, `ig_did`).

Cara ambil: login di browser biasa, lalu export cookies dengan extension cookie exporter (format JSON), atau ambil dari DevTools.

## Variabel environment (opsional)

```bash
PORT=8787 \
COOKIES_FILE=/data/cookies.json \
STATE_FILE=/data/state.json \
PROFILE_BASE=/data/chrome-profile \
node server.mjs
```

- `PORT`: port dashboard (default `8787`)
- `COOKIES_FILE`: lokasi simpan cookies (default `/tmp/kilo2/ig-bot/cookies.json`)
- `STATE_FILE`: lokasi state/log runtime (default `/tmp/kilo2/ig-bot/state.json`)
- `PROFILE_BASE`: profil browser dasar opsional (default `/tmp/kilo2/ig-bot/chrome-profile`)

## Jalankan di background (opsional)

```bash
nohup env PORT=8787 node server.mjs > server.log 2>&1 &
tail -f server.log
```

Stop:

```bash
pkill -f "node server.mjs"
```

## Deploy ke Fly.io

File: `Dockerfile`, `fly.toml`.

```bash
curl -L https://fly.io/install.sh | sh
fly auth login
cd ig-bot
# edit fly.toml: app = "nama-app-kamu"
fly launch --no-deploy
fly volumes create igbot_data --region sin --size 1
fly deploy
```

Setelah deploy, buka URL app Fly.io, masukkan cookies PR.SOCIAL + Instagram di dashboard, lalu **Cek Koneksi & Start**.

Catatan:
- `auto_stop_machines = "off"` dan `min_machines_running = 1` agar tetap jalan.
- Simpan cookies/state di volume (`/data`) lewat env `COOKIES_FILE`/`STATE_FILE` bila perlu.

## Catatan penting

- Gunakan jeda/cadence wajar untuk mengurangi risiko pembatasan Instagram.
- Jika PR.SOCIAL logout / cookies expired, update cookies dari dashboard lalu cek koneksi lagi.
- Jangan commit cookies/token ke GitHub.
