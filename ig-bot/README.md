# IG Follow Bot (PR.SOCIAL)

Bot + dashboard web dalam satu file: `server.mjs`.

Fungsi:
- Mengerjakan task **Follow Instagram** di PR.SOCIAL.
- Verifikasi follow (tombol `Follow/Ikuti` berubah ke `Following/Mengikuti/Diikuti/Requested`) sebelum klik `Check my follow`.
- Dashboard web dengan tombol **Start/Stop** + log tracking.
- Jeda otomatis **20 detik setiap 5 task** berhasil.
- Jika task kosong/habis, cek ulang tiap **20 detik** lalu lanjut otomatis saat task ada.
- Stop otomatis pada warning keras Instagram (login wall / challenge / akun dibatasi sementara / suspicious activity).
- Untuk warning rate-limit (`try again later` / action blocked / restrict activity), bot cancel task, skip, cooldown, lalu lanjut.

## Dependensi

- Node.js 18+ (disarankan 20+)
- NPM
- Playwright (`playwright`)
- Browser Chromium untuk Playwright
- Profil browser Chromium yang sudah login ke PR.SOCIAL dan Instagram (`chrome-profile`)

## Instalasi (Linux / Ubuntu / Debian)

```bash
# 1) install Node.js (contoh Ubuntu/Debian)
sudo apt update
sudo apt install -y nodejs npm

# 2) siapkan folder project
mkdir -p ig-bot && cd ig-bot
# salin server.mjs ke folder ini

# 3) install playwright
npm init -y
npm i playwright

# 4) install browser chromium + dependency sistem
npx playwright install chromium
sudo npx playwright install-deps chromium
```

## Instalasi (Termux)

> Catatan: Playwright Chromium tidak selalu tersedia native di Termux. Jalankan di distro Linux di dalam Termux (proot-distro) untuk hasil paling stabil.

```bash
# 1) update Termux
pkg update -y && pkg upgrade -y
pkg install -y proot-distro

# 2) install Ubuntu di Termux
proot-distro install ubuntu
proot-distro login ubuntu

# 3) di dalam Ubuntu (proot)
apt update
apt install -y nodejs npm curl
mkdir -p ~/ig-bot && cd ~/ig-bot
# salin server.mjs ke folder ini

npm init -y
npm i playwright
npx playwright install chromium
npx playwright install-deps chromium
```

Jika Chromium Playwright gagal di perangkat Anda, alternatif: jalankan bot di VPS/Linux PC, lalu buka dashboard lewat browser Termux.

## Profil Login (wajib)

Bot memakai profil Chrome/Chromium yang sudah login:
- PR.SOCIAL
- Instagram (akun yang terhubung ke PR.SOCIAL)

Default path profil di kode: `/tmp/kilo2/vnc/chrome-profile`

Ubah path ini di `server.mjs` jika profil Anda berbeda:

```js
const PROFILE_BASE = '/tmp/kilo2/vnc/chrome-profile';
```

Cara mudah: login PR.SOCIAL dan Instagram di browser Chromium dengan `--user-data-dir=/path/profil`, lalu pakai path itu sebagai `PROFILE_BASE`.

## Menjalankan

```bash
cd ig-bot
PORT=8787 node server.mjs
```

Buka dashboard:

```text
http://localhost:8787
```

Tekan **Start** untuk mulai, **Stop** untuk berhenti.

## Menjalankan di background (opsional)

```bash
nohup env PORT=8787 node server.mjs > server.log 2>&1 &
```

## Catatan

- Gunakan jeda/cadence yang wajar untuk mengurangi risiko pembatasan Instagram.
- Bot ini otomatis berhenti saat warning keras Instagram terdeteksi.
- `state.json` berisi log/status runtime (sudah di-ignore oleh git).

## Deploy ke Fly.io

File yang disiapkan: `Dockerfile`, `fly.toml`.

### 1) Install flyctl dan login

```bash
curl -L https://fly.io/install.sh | sh
fly auth login
```

### 2) Buat app + volume

Edit `fly.toml` (`app = "nama-app-kamu"`), lalu:

```bash
cd ig-bot
fly launch --no-deploy
fly volumes create igbot_data --region sin --size 1
```

### 3) Deploy

```bash
fly deploy
```

### 4) Login PR.SOCIAL + Instagram (wajib, sekali)

Bot butuh profil browser yang sudah login. Cara praktis:
- Jalankan bot lokal/VPS dengan VNC, login PR.SOCIAL + Instagram.
- Salin folder profil (`chrome-profile`) ke volume Fly (`/data/chrome-profile`).

Alternatif: buat mesin sementara untuk login via VNC/noVNC di Fly, lalu pakai volume yang sama.

### 5) Cek

```bash
fly status
fly logs
```

Buka URL app Fly.io untuk dashboard (Start/Stop).

Catatan:
- Set `auto_stop_machines = "off"` dan `min_machines_running = 1` agar tetap jalan.
- Profil login harus di volume persisten (`/data`).
