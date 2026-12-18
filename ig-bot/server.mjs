import http from 'http';
import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT || 8787);
const PROFILE_BASE = process.env.PROFILE_BASE || '/tmp/kilo2/ig-bot/chrome-profile';
const STATE_FILE = process.env.STATE_FILE || '/tmp/kilo2/ig-bot/state.json';
const COOKIES_FILE = process.env.COOKIES_FILE || '/tmp/kilo2/ig-bot/cookies.json';
const PAUSE_EVERY = Math.max(1, Number(process.env.PAUSE_EVERY || 1));
const PAUSE_SECONDS = Math.max(0, Number(process.env.PAUSE_SECONDS || 20));

const state = {
  running: false,
  startedAt: null,
  stoppedAt: null,
  stopReason: null,
  processed: 0, // completed (followed+checked) count in this run
  attempted: 0,
  verifiedFollowed: 0,
  onReview: 0,
  skippedTaken: 0,
  errors: 0,
  lastTask: null,
  lastMessage: 'Idle',
  pauseEvery: PAUSE_EVERY,
  pauseSeconds: PAUSE_SECONDS,
  tasks: [], // log
};

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      // keep counters/logs but never auto-run
      Object.assign(state, saved, { running: false, stopReason: saved.stopReason || 'Server restarted' });
    }
  } catch {}
  // always apply current code/env pause settings
  state.pauseEvery = PAUSE_EVERY;
  state.pauseSeconds = PAUSE_SECONDS;
}
function saveState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch {}
}
function logTask(entry) {
  state.tasks.unshift({ ts: new Date().toISOString(), ...entry });
  if (state.tasks.length > 200) state.tasks.length = 200;
  state.lastTask = entry;
  saveState();
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function copyProfile() {
  const profile = `/tmp/kilo2/profile-igbot-${Date.now()}-${Math.random().toString(36).slice(2,7)}`;
  if (fs.existsSync(PROFILE_BASE)) {
    fs.cpSync(PROFILE_BASE, profile, { recursive: true });
  } else {
    fs.mkdirSync(profile, { recursive: true });
  }
  for (const f of ['SingletonLock','SingletonSocket','SingletonCookie','lockfile']) {
    try { fs.rmSync(path.join(profile, f)); } catch {}
  }
  return profile;
}
function cleanupProfile(profile) {
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}

function normalizeCookie(c) {
  const sameSiteMap = { '-1': 'None', '0': 'Lax', '1': 'Strict', '2': 'None', 'no_restriction': 'None', 'lax': 'Lax', 'strict': 'Strict', 'none': 'None' };
  let sameSite = c.sameSite ?? c.same_site;
  if (typeof sameSite === 'number') sameSite = sameSiteMap[String(sameSite)] || 'Lax';
  if (typeof sameSite === 'string') sameSite = sameSiteMap[sameSite.toLowerCase()] || (['Lax','Strict','None'].includes(sameSite) ? sameSite : 'Lax');
  if (!['Lax','Strict','None'].includes(sameSite)) sameSite = 'Lax';
  const domain = c.domain || c.host || c.Domain || '';
  const cookie = {
    name: c.name || c.Name,
    value: c.value ?? c.Value ?? '',
    domain: domain,
    path: c.path || c.Path || '/',
    httpOnly: !!(c.httpOnly ?? c.httponly ?? c.HttpOnly),
    secure: !!(c.secure ?? c.Secure),
    sameSite,
  };
  if (c.expires && Number(c.expires) > 0) {
    cookie.expires = Number(c.expires);
  } else if (c.expires_utc && Number(c.expires_utc) > 0) {
    const us = Number(c.expires_utc);
    const unixSeconds = (us / 1000000) - 11644473600;
    if (unixSeconds > 0) cookie.expires = Math.floor(unixSeconds);
  } else if (c.expirationDate && Number(c.expirationDate) > 0) {
    cookie.expires = Math.floor(Number(c.expirationDate));
  }
  if (!cookie.domain || !cookie.name) return null;
  return cookie;
}

function parseCookieInput(input, defaultDomain) {
  if (!input) return [];
  if (Array.isArray(input)) return input.map(normalizeCookie).filter(Boolean);
  if (typeof input === 'object') {
    if (Array.isArray(input.cookies)) return input.cookies.map(normalizeCookie).filter(Boolean);
    return [];
  }
  const s = String(input).trim();
  if (!s) return [];
  // JSON array/object
  if (s.startsWith('[') || s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      const arr = Array.isArray(parsed) ? parsed : (parsed.cookies || []);
      return arr.map(normalizeCookie).filter(Boolean);
    } catch {}
  }
  // Netscape cookie lines or "name=value; name2=value2" header
  const cookies = [];
  const lines = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const isNetscape = lines.some(l => l.includes('\t') && !l.startsWith('#'));
  if (isNetscape) {
    for (const line of lines) {
      if (line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length >= 7) {
        const [domain, , path, secure, expires, name, ...rest] = parts;
        cookies.push(normalizeCookie({ domain, path, secure: secure === 'TRUE', expires: Number(expires), name, value: rest.join('\t') }));
      }
    }
    return cookies.filter(Boolean);
  }
  // header style: name=value; name2=value2
  if (s.includes('=') && !s.includes('\n')) {
    for (const part of s.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!name) continue;
      cookies.push(normalizeCookie({ name, value, domain: defaultDomain, path: '/', secure: true, httpOnly: false, sameSite: 'Lax' }));
    }
  }
  return cookies.filter(Boolean);
}

function readCookieStore() {
  try {
    if (!fs.existsSync(COOKIES_FILE)) return { prsocial: [], instagram: [] };
    const raw = JSON.parse(fs.readFileSync(COOKIES_FILE, 'utf8'));
    // support old combined array format
    if (Array.isArray(raw)) {
      const prsocial = raw.filter(c => (c.domain||c.host||'').includes('pr.social')).map(normalizeCookie).filter(Boolean);
      const instagram = raw.filter(c => (c.domain||c.host||'').includes('instagram')).map(normalizeCookie).filter(Boolean);
      return { prsocial, instagram };
    }
    return {
      prsocial: parseCookieInput(raw.prsocial || raw.prSocial || raw.pr || [], 'pr.social'),
      instagram: parseCookieInput(raw.instagram || raw.ig || [], '.instagram.com'),
    };
  } catch (e) {
    return { prsocial: [], instagram: [] };
  }
}

function saveCookieStore(store) {
  fs.mkdirSync(path.dirname(COOKIES_FILE), { recursive: true });
  fs.writeFileSync(COOKIES_FILE, JSON.stringify({
    prsocial: store.prsocial || [],
    instagram: store.instagram || [],
    savedAt: new Date().toISOString(),
  }, null, 2));
}

function loadCookiesFromFile() {
  const store = readCookieStore();
  return [...(store.prsocial || []), ...(store.instagram || [])];
}

async function applyCookies(context) {
  const cookies = loadCookiesFromFile();
  if (cookies.length > 0) {
    await context.addCookies(cookies);
  }
  return cookies.length;
}

async function detectInstagramWarning(page) {
  try {
    const info = await page.evaluate(() => {
      const text = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
      const title = (document.title || '').toLowerCase();
      const url = location.href;
      return { text, title, url };
    });
    const t = info.text;
    const hardStop = [
      'your account has been temporarily',
      'akun anda untuk sementara',
      'challenge_required',
      'suspicious activity',
      'aktivitas mencurigakan',
    ];
    const skipAndContinue = [
      'try again later',
      'coba lagi nanti',
      'action blocked',
      'tindakan diblokir',
      'we restrict certain activity',
      'kami membatasi aktivitas tertentu',
      'please wait a few minutes',
      'tunggu beberapa menit',
      'something went wrong',
      'terjadi kesalahan',
    ];
    for (const p of hardStop) {
      if (t.includes(p) || info.title.includes(p)) return { kind: 'stop', reason: `Instagram warning/error detected: "${p}" (url=${info.url})` };
    }
    // login wall
    if (info.url.includes('/accounts/login')) return { kind: 'stop', reason: 'Instagram login wall detected (session logged out)' };
    for (const p of skipAndContinue) {
      if (t.includes(p) || info.title.includes(p)) return { kind: 'skip', reason: `Instagram warning/error detected: "${p}" (url=${info.url})` };
    }
    return null;
  } catch (e) {
    return null; // don't stop on inspection failure
  }
}

async function cancelTaskOnPrSocial(page, name) {
  try {
    await page.goto('https://pr.social/my-tasks', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(3000);
    const row = page.locator('a,button,div').filter({ hasText: name }).first();
    await row.click().catch(()=>{});
    await page.waitForTimeout(1500);
    // confirm cancel dialog flow if present
    const cancelBtn = page.locator('button', { hasText: /^Cancel task$|^Batalkan tugas$/ }).first();
    if (await cancelBtn.count() > 0) {
      await cancelBtn.click();
      await page.waitForTimeout(1500);
      // sometimes there is a confirm button
      const confirmBtn = page.locator('button', { hasText: /^Cancel task$|^Yes$|^Confirm$|^Batalkan$/ }).first();
      if (await confirmBtn.count() > 0) {
        await confirmBtn.click().catch(()=>{});
        await page.waitForTimeout(1500);
      }
      return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

async function getFollowTasks(page) {
  await page.goto('https://pr.social/tasks?net=instagram', { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(3000);
  return await page.evaluate(() => {
    return Array.from(document.querySelectorAll('button.trow')).map(b => b.innerText.trim().replace(/\s+/g,' ').slice(0,160))
      .filter(t => /^Follow on Instagram/i.test(t));
  });
}

function extractName(text) {
  const m = text.match(/Follow on Instagram\s+(@\S+)/i);
  return m ? m[1] : null;
}

let workerPromise = null;

async function runWorker() {
  state.running = true;
  state.startedAt = new Date().toISOString();
  state.stoppedAt = null;
  state.stopReason = null;
  state.lastMessage = 'Running';
  saveState();

  const skipped = new Set();
  let sincePause = 0;

  while (state.running) {
    const profile = copyProfile();
    let context;
    try {
      context = await chromium.launchPersistentContext(profile, {
        headless: true, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 },
        args: ['--no-sandbox','--disable-dev-shm-usage'],
      });
      await applyCookies(context);
      const page = context.pages()[0] || await context.newPage();

      // fetch tasks
      let tasks = [];
      try {
        tasks = await getFollowTasks(page);
      } catch (e) {
        state.errors++;
        state.lastMessage = `Failed to load tasks: ${e.message.slice(0,180)}`;
        logTask({ type: 'error', message: state.lastMessage });
        await context.close().catch(()=>{});
        cleanupProfile(profile);
        await sleep(10000);
        continue;
      }

      const available = tasks.map(t => ({ text: t, name: extractName(t) })).filter(x => x.name && !skipped.has(x.name));
      if (available.length === 0) {
        state.lastMessage = 'No available follow tasks found. Rechecking in 20s...';
        saveState();
        await context.close().catch(()=>{});
        cleanupProfile(profile);
        skipped.clear();
        await sleep(20000);
        continue;
      }

      const task = available[0];
      const name = task.name;
      state.lastMessage = `Processing ${name}`;
      saveState();

      const r = { name, started: false, link: null, followed: false, followState: null, checked: false, finalStatus: null, error: null };
      state.attempted++;

      try {
        // click row
        const row = page.locator('button.trow', { hasText: name }).first();
        if (await row.count() === 0) { r.error = 'ROW_NOT_FOUND'; skipped.add(name); logTask({ type: 'skip', ...r }); await context.close().catch(()=>{}); cleanupProfile(profile); continue; }
        await row.click();
        await page.waitForTimeout(1500);
        const startBtn = page.locator('button:has-text("Start")').first();
        if (await startBtn.count() > 0) { await startBtn.click(); await page.waitForTimeout(2500); }
        r.started = true;

        const linkInfo = await page.evaluate(() => {
          const p = document.querySelector('.card.s-task');
          const links = p ? Array.from(p.querySelectorAll('a')).map(a=>a.href).filter(h=>h.includes('instagram.com')) : [];
          const text = p ? p.innerText : '';
          const taken = /All places are taken|No places left/i.test(text);
          return { links, taken, text: text.slice(0,300) };
        });
        r.link = linkInfo.links[0] || null;
        if (!r.link) {
          r.error = linkInfo.taken ? 'TAKEN' : 'NO_LINK';
          if (linkInfo.taken) { skipped.add(name); state.skippedTaken++; logTask({ type: 'skip', ...r }); await context.close().catch(()=>{}); cleanupProfile(profile); continue; }
          state.errors++;
          logTask({ type: 'error', ...r });
          await context.close().catch(()=>{}); cleanupProfile(profile);
          await sleep(5000);
          continue;
        }

        // open IG and follow
        await page.goto(r.link, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(5000);

        // check for IG warning
        const warning = await detectInstagramWarning(page);
        if (warning) {
          r.error = warning.reason;
          if (warning.kind === 'stop') {
            state.errors++;
            state.running = false;
            state.stopReason = warning.reason;
            state.lastMessage = `Stopped: ${warning.reason}`;
            logTask({ type: 'warning_stop', ...r });
            await context.close().catch(()=>{});
            cleanupProfile(profile);
            break;
          } else {
            // skip: cancel task on pr.social, then continue
            const cancelled = await cancelTaskOnPrSocial(page, name).catch(()=>false);
            r.error = warning.reason + (cancelled ? ' (task cancelled)' : ' (cancel failed)');
            skipped.add(name);
            state.errors++;
            state.lastMessage = `Skipped ${name}: ${warning.reason}`;
            logTask({ type: 'skip_warning', ...r, cancelled });
            saveState();
            await context.close().catch(()=>{});
            cleanupProfile(profile);
            await sleep(20000); // cooldown before next
            continue;
          }
        }

        const followResult = await page.evaluate(() => {
          const norm = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
          const isFollowing = (t) => {
            const n = norm(t);
            return ['following','mengikuti','diikuti','requested','diminta','dikirim','following back','meminta'].includes(n)
              || n.startsWith('mengikuti') || n.startsWith('diikuti') || n.startsWith('requested') || n.startsWith('diminta');
          };
          const isFollow = (t) => {
            const n = norm(t);
            if (isFollowing(t)) return false;
            return n === 'follow' || n === 'ikuti' || n === 'follow back' || n === 'ikuti balik' || n.startsWith('ikuti balik');
          };
          const candidates = Array.from(document.querySelectorAll('button, div[role="button"], a[role="link"], div[role="none"] > div, header div[dir="auto"]'));
          const followBtn = candidates.find(b => isFollow(b.innerText || b.textContent));
          const followingBtn = candidates.find(b => isFollowing(b.innerText || b.textContent));
          return { hasFollow: !!followBtn, hasFollowing: !!followingBtn, followingText: followingBtn ? followingBtn.innerText.trim() : null, followText: followBtn ? followBtn.innerText.trim() : null };
        });

        if (followResult.hasFollowing) {
          r.followed = true; r.followState = followResult.followingText;
        } else if (followResult.hasFollow) {
          const followBtn = page.locator('button, div[role="button"]').filter({ hasText: /^\s*(Follow|Ikuti|Follow back|Ikuti balik)\s*$/i }).first();
          if (await followBtn.count() > 0) {
            await followBtn.click({ timeout: 5000 });
          } else {
            // fallback: click by evaluated handle
            await page.evaluate(() => {
              const norm = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
              const isFollowing = (t) => {
                const n = norm(t);
                return ['following','mengikuti','diikuti','requested','diminta','dikirim','following back','meminta'].includes(n)
                  || n.startsWith('mengikuti') || n.startsWith('diikuti') || n.startsWith('requested') || n.startsWith('diminta');
              };
              const isFollow = (t) => {
                const n = norm(t);
                if (isFollowing(t)) return false;
                return n === 'follow' || n === 'ikuti' || n === 'follow back' || n === 'ikuti balik' || n.startsWith('ikuti balik');
              };
              const candidates = Array.from(document.querySelectorAll('button, div[role="button"], a[role="link"], div[role="none"] > div, header div[dir="auto"]'));
              const btn = candidates.find(b => isFollow(b.innerText || b.textContent));
              if (btn) btn.click();
            });
          }
          await page.waitForTimeout(3000);

          // check warning after click
          const warning2 = await detectInstagramWarning(page);
          if (warning2) {
            r.error = warning2.reason;
            if (warning2.kind === 'stop') {
              state.errors++;
              state.running = false;
              state.stopReason = warning2.reason;
              state.lastMessage = `Stopped: ${warning2.reason}`;
              logTask({ type: 'warning_stop', ...r });
              await context.close().catch(()=>{});
              cleanupProfile(profile);
              break;
            } else {
              const cancelled = await cancelTaskOnPrSocial(page, name).catch(()=>false);
              r.error = warning2.reason + (cancelled ? ' (task cancelled)' : ' (cancel failed)');
              skipped.add(name);
              state.errors++;
              state.lastMessage = `Skipped ${name}: ${warning2.reason}`;
              logTask({ type: 'skip_warning', ...r, cancelled });
              saveState();
              await context.close().catch(()=>{});
              cleanupProfile(profile);
              await sleep(20000);
              continue;
            }
          }

          const after = await page.evaluate(() => {
            const norm = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
            const isFollowing = (t) => {
              const n = norm(t);
              return ['following','mengikuti','diikuti','requested','diminta','dikirim','following back','meminta'].includes(n)
                || n.startsWith('mengikuti') || n.startsWith('diikuti') || n.startsWith('requested') || n.startsWith('diminta');
            };
            const candidates = Array.from(document.querySelectorAll('button, div[role="button"], a[role="link"], div[role="none"] > div, header div[dir="auto"]'));
            const followingBtn = candidates.find(b => isFollowing(b.innerText || b.textContent));
            return { hasFollowing: !!followingBtn, followingText: followingBtn ? followingBtn.innerText.trim() : null };
          });
          r.followed = after.hasFollowing;
          r.followState = after.followingText;
          if (!after.hasFollowing) r.error = 'FOLLOW_NOT_CONFIRMED';
        } else {
          // maybe login wall or unexpected page
          const warning3 = await detectInstagramWarning(page);
          if (warning3) {
            r.error = warning3.reason;
            if (warning3.kind === 'stop') {
              state.errors++;
              state.running = false;
              state.stopReason = warning3.reason;
              state.lastMessage = `Stopped: ${warning3.reason}`;
              logTask({ type: 'warning_stop', ...r });
              await context.close().catch(()=>{});
              cleanupProfile(profile);
              break;
            } else {
              const cancelled = await cancelTaskOnPrSocial(page, name).catch(()=>false);
              r.error = warning3.reason + (cancelled ? ' (task cancelled)' : ' (cancel failed)');
              skipped.add(name);
              state.errors++;
              state.lastMessage = `Skipped ${name}: ${warning3.reason}`;
              logTask({ type: 'skip_warning', ...r, cancelled });
              saveState();
              await context.close().catch(()=>{});
              cleanupProfile(profile);
              await sleep(20000);
              continue;
            }
          }
          const diag = await page.evaluate(() => {
            const norm = (s) => (s || '').trim().replace(/\s+/g, ' ').slice(0, 60);
            const buttons = Array.from(document.querySelectorAll('button, div[role="button"], a[role="link"], header a, header button'))
              .map(b => norm(b.innerText)).filter(Boolean).slice(0, 15);
            const body = (document.body?.innerText || '').toLowerCase();
            const hasEditProfile = body.includes('edit profile') || body.includes('edit profil');
            const hasLoggedOutFooter = body.includes('meta verified') && body.includes('instagram lite') && body.includes('privacy') && body.includes('terms');
            const hasLoginText = body.includes('log in') || body.includes('sign up') || body.includes('masuk') || body.includes('daftar');
            return {
              url: location.href,
              title: document.title,
              buttons,
              hasLogin: location.href.includes('/accounts/login') || ((hasLoginText) && !hasEditProfile),
              hasLoggedOutFooter,
              hasNotFound: body.includes("sorry, this page isn't available") || body.includes('halaman ini tidak tersedia') || body.includes("page isn't available"),
              hasEditProfile,
            };
          }).catch(() => ({ url: '', title: '', buttons: [], hasLogin: false, hasLoggedOutFooter: false, hasNotFound: false, hasEditProfile: false }));
          const hints = [];
          if (diag.url) hints.push('url=' + diag.url);
          if (diag.hasLogin) hints.push('page_shows_login');
          if (diag.hasLoggedOutFooter) hints.push('logged_out_footer');
          if (diag.hasNotFound) hints.push('profile_not_found');
          if (diag.hasEditProfile) hints.push('own_profile');
          if (diag.buttons.length) hints.push('buttons=' + diag.buttons.join('|'));
          const igNotLoggedIn = diag.hasLogin || diag.hasLoggedOutFooter;
          r.error = (igNotLoggedIn ? 'IG_NOT_LOGGED_IN' : 'NO_FOLLOW_BUTTON') + (hints.length ? ' [' + hints.join('; ') + ']' : '');
          r.pageUrl = diag.url || null;
          if (igNotLoggedIn) {
            // stop the bot so user fixes IG cookies
            state.errors++;
            state.running = false;
            state.stopReason = 'Instagram session not logged in (cookies invalid/expired). Update Instagram cookies then Start again.';
            state.lastMessage = `Stopped: ${state.stopReason}`;
            logTask({ type: 'warning_stop', ...r });
            saveState();
            await context.close().catch(()=>{});
            cleanupProfile(profile);
            break;
          }
        }

        // check on pr.social
        if (r.followed) {
          state.verifiedFollowed++;
          await page.goto('https://pr.social/my-tasks', { waitUntil: 'load', timeout: 30000 });
          await page.waitForTimeout(3000);
          const row2 = page.locator('a,button,div').filter({ hasText: name }).first();
          await row2.click().catch(()=>{});
          await page.waitForTimeout(1500);
          const checkBtn = page.locator('button', { hasText: 'Check my follow' }).first();
          if (await checkBtn.count() > 0) {
            await checkBtn.click();
            r.checked = true;
            await page.waitForTimeout(8000);
          }
          const panel = await page.evaluate(() => { const p = document.querySelector('.card.s-task'); return p ? p.innerText.slice(0, 500) : ''; });
          const m = panel.match(/(On review|Paid|Rejected|In progress)/i);
          r.finalStatus = m ? m[1] : (panel.slice(0, 120));
          if (r.finalStatus && /On review|Paid/i.test(r.finalStatus)) state.onReview++;
          state.processed++;
          sincePause++;
          logTask({ type: 'ok', ...r });
          state.lastMessage = `OK ${name} -> ${r.finalStatus || 'checked'}`;
        } else {
          state.errors++;
          logTask({ type: 'fail', ...r });
          state.lastMessage = `Failed ${name}: ${r.error || 'unknown'}`;
        }

        saveState();
      } catch (e) {
        r.error = (r.error ? r.error + '; ' : '') + e.message.slice(0, 200);
        state.errors++;
        logTask({ type: 'error', ...r });
        state.lastMessage = `Error ${name}: ${e.message.slice(0,160)}`;
        saveState();
      }

      await context.close().catch(()=>{});
      cleanupProfile(profile);

      // pause every 5 tasks
      if (state.running && sincePause >= state.pauseEvery) {
        state.lastMessage = `Pause ${state.pauseSeconds}s after ${sincePause} tasks...`;
        saveState();
        await sleep(state.pauseSeconds * 1000);
        sincePause = 0;
        if (state.running) { state.lastMessage = 'Running'; saveState(); }
      } else {
        // small delay between tasks
        await sleep(3000);
      }
    } catch (outer) {
      state.errors++;
      state.lastMessage = `Worker error: ${outer.message.slice(0,180)}`;
      saveState();
      try { if (context) await context.close(); } catch {}
      cleanupProfile(profile);
      await sleep(10000);
    }
  }

  state.running = false;
  state.stoppedAt = new Date().toISOString();
  if (!state.stopReason) state.stopReason = 'Stopped manually';
  if (!state.lastMessage.startsWith('Stopped')) state.lastMessage = `Stopped: ${state.stopReason}`;
  saveState();
}

function startWorker() {
  if (state.running) return false;
  state.stopReason = null;
  workerPromise = runWorker().catch(e => {
    state.running = false;
    state.stopReason = 'Worker crashed: ' + e.message;
    state.lastMessage = state.stopReason;
    state.stoppedAt = new Date().toISOString();
    saveState();
  });
  return true;
}
function stopWorker() {
  if (!state.running) return false;
  state.running = false;
  state.stopReason = 'Stopped manually';
  state.lastMessage = 'Stopping...';
  saveState();
  return true;
}

function htmlPage() {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>IG Follow Bot - PR.SOCIAL</title>
<style>
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f141a;color:#e8eef5;margin:0;padding:20px}
  .wrap{max-width:1100px;margin:0 auto}
  h1{margin:0 0 6px;font-size:22px}
  .sub{color:#9fb0c4;margin-bottom:18px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
  .card{background:#18212b;border:1px solid #2a3642;border-radius:10px;padding:14px}
  .label{color:#9fb0c4;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  .value{font-size:28px;font-weight:700;margin-top:6px}
  .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px}
  button{border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;font-size:14px}
  .start{background:#2ea043;color:#fff}
  .stop{background:#d73a49;color:#fff}
  .secondary{background:#334a63;color:#fff}
  button:disabled{opacity:.5;cursor:not-allowed}
  .pill{display:inline-block;padding:6px 10px;border-radius:999px;font-size:13px;font-weight:700}
  .running{background:#1f6f3a;color:#d7ffe5}
  .stopped{background:#6a2b2b;color:#ffd7d7}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 10px;border-bottom:1px solid #2a3642;text-align:left;vertical-align:top}
  th{color:#9fb0c4;font-weight:600;position:sticky;top:0;background:#18212b}
  .log{max-height:520px;overflow:auto}
  .ok{color:#7ee787}
  .fail{color:#ff9b9b}
  .skip{color:#e3c46b}
  .warn{color:#ffb86b}
  a{color:#7cc4ff}
  .muted{color:#9fb0c4}
  textarea{width:100%;min-height:120px;background:#0f141a;color:#e8eef5;border:1px solid #334355;border-radius:8px;padding:10px;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;box-sizing:border-box;resize:vertical}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  @media (max-width:800px){.two{grid-template-columns:1fr}}
  .status-ok{color:#7ee787;font-weight:700}
  .status-bad{color:#ff9b9b;font-weight:700}
  .hint{font-size:12px;color:#9fb0c4;margin-top:6px}
</style>
</head>
<body>
<div class="wrap">
  <h1>IG Follow Bot — PR.SOCIAL</h1>
  <div class="sub">Login pakai cookies saja (tanpa browser/VNC). Masukkan cookies PR.SOCIAL dan Instagram, cek koneksi, lalu Start.</div>

  <div class="card" style="margin-bottom:16px">
    <div class="label" style="margin-bottom:10px">1. Cookies</div>
    <div class="two">
      <div>
        <div class="muted" style="margin-bottom:6px">Cookies PR.SOCIAL (pr.social)</div>
        <textarea id="cookiesPr" placeholder='Tempel JSON cookies PR.SOCIAL. Contoh:
[{"name":"token","value":"...","domain":"pr.social","path":"/","secure":true,"httpOnly":true}]'></textarea>
        <div class="hint">Format: JSON array / Netscape / header <span class="mono">name=value; ...</span></div>
      </div>
      <div>
        <div class="muted" style="margin-bottom:6px">Cookies Instagram</div>
        <textarea id="cookiesIg" placeholder='Tempel JSON cookies Instagram. Contoh:
[{"name":"sessionid","value":"...","domain":".instagram.com","path":"/"}]'></textarea>
        <div class="hint">Wajib ada <span class="mono">sessionid</span> (dan biasanya <span class="mono">csrftoken</span>, <span class="mono">ds_user_id</span>).</div>
      </div>
    </div>
    <div class="row" style="margin-top:10px;margin-bottom:0">
      <button class="secondary" onclick="saveCookies()">Simpan Cookies</button>
      <button class="secondary" onclick="checkConn()">Cek Koneksi</button>
      <button class="start" onclick="checkAndStart()">Cek Koneksi &amp; Start</button>
      <span id="cookieStatus" class="muted">-</span>
    </div>
    <div id="checkResult" class="mono" style="margin-top:10px;white-space:pre-wrap;color:#cdd9e5">Belum dicek.</div>
  </div>

  <div class="row">
    <span id="statusPill" class="pill stopped">STOPPED</span>
    <button id="startBtn" class="start" onclick="doStart()">Start</button>
    <button id="stopBtn" class="stop" onclick="doStop()">Stop</button>
    <span class="muted" id="lastMessage">-</span>
  </div>

  <div class="grid">
    <div class="card"><div class="label">Diproses (OK)</div><div class="value" id="processed">0</div></div>
    <div class="card"><div class="label">Follow Terverifikasi</div><div class="value" id="verified">0</div></div>
    <div class="card"><div class="label">On Review / Paid</div><div class="value" id="onReview">0</div></div>
    <div class="card"><div class="label">Skipped (Taken)</div><div class="value" id="skipped">0</div></div>
    <div class="card"><div class="label">Error/Fail</div><div class="value" id="errors">0</div></div>
    <div class="card"><div class="label">Attempt</div><div class="value" id="attempted">0</div></div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <div class="label">Info</div>
    <div id="info" class="mono" style="margin-top:8px;white-space:pre-wrap;color:#cdd9e5">-</div>
  </div>

  <div class="card">
    <div class="label" style="margin-bottom:10px">Log Task (terbaru di atas)</div>
    <div class="log">
      <table>
        <thead><tr><th>Waktu</th><th>Type</th><th>Target</th><th>Follow</th><th>Status PR.SOCIAL</th><th>Catatan</th></tr></thead>
        <tbody id="logBody"><tr><td colspan="6" class="muted">Belum ada data</td></tr></tbody>
      </table>
    </div>
  </div>
</div>
<script>
async function api(path, opts) {
  const res = await fetch(path, Object.assign({headers:{'content-type':'application/json'}}, opts||{}));
  return res.json();
}
async function doStart(){
  try { await api('/api/start',{method:'POST'}); } catch(e) { document.getElementById('lastMessage').textContent = 'Gagal start: ' + e.message; }
  await refresh();
}
async function doStop(){
  try { await api('/api/stop',{method:'POST'}); } catch(e) { document.getElementById('lastMessage').textContent = 'Gagal stop: ' + e.message; }
  await refresh();
}
function esc(s){ return String(s??'').replace(/[&<>"']/g, c=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
function fmtTime(iso){ if(!iso) return '-'; try { return new Date(iso).toLocaleString(); } catch { return iso; } }
async function loadCookieStatus(){
  try {
    const s = await api('/api/cookies-status');
    document.getElementById('cookieStatus').textContent = 'Tersimpan: PR.SOCIAL ' + s.prsocial.count + ' cookie | Instagram ' + s.instagram.count + ' cookie (' + (s.file || '-') + ')';
  } catch (e) {
    document.getElementById('cookieStatus').textContent = 'Gagal baca status cookie';
  }
}
async function saveCookies(){
  const pr = document.getElementById('cookiesPr').value.trim();
  const ig = document.getElementById('cookiesIg').value.trim();
  const body = {};
  if (pr) body.prsocial = pr;
  if (ig) body.instagram = ig;
  if (!pr && !ig) { document.getElementById('cookieStatus').textContent = 'Tempel cookies dulu (PR.SOCIAL / Instagram).'; return false; }
  try {
    const r = await api('/api/cookies', {method:'POST', body: JSON.stringify(body)});
    document.getElementById('cookieStatus').textContent = r.ok ? ('Tersimpan. PR.SOCIAL: '+r.prsocial+' | Instagram: '+r.instagram) : ('Gagal: '+(r.error||'unknown'));
    await loadCookieStatus();
    return !!r.ok;
  } catch(e) {
    document.getElementById('cookieStatus').textContent = 'Gagal simpan cookies: ' + e.message;
    return false;
  }
}
async function checkConn(){
  const pr = document.getElementById('cookiesPr').value.trim();
  const ig = document.getElementById('cookiesIg').value.trim();
  if (pr || ig) await saveCookies();
  document.getElementById('checkResult').textContent = 'Mengecek koneksi (membuka PR.SOCIAL + Instagram dengan cookies)...';
  try {
    const r = await api('/api/check', {method:'POST', body:'{}'});
    const lines = [];
    lines.push('Cookies loaded: ' + (r.cookiesLoaded ?? 0));
    lines.push('PR.SOCIAL: ' + (r.prsocial?.ok ? 'OK' : 'GAGAL') + ' - ' + (r.prsocial?.message || '-'));
    lines.push('Instagram: ' + (r.instagram?.ok ? 'OK' : 'GAGAL') + ' - ' + (r.instagram?.message || '-'));
    if (r.error) lines.push('Error: ' + r.error);
    document.getElementById('checkResult').innerHTML = esc(lines.join('\\n'))
      .replace('PR.SOCIAL: OK', '<span class="status-ok">PR.SOCIAL: OK</span>')
      .replace('Instagram: OK', '<span class="status-ok">Instagram: OK</span>')
      .replace('PR.SOCIAL: GAGAL', '<span class="status-bad">PR.SOCIAL: GAGAL</span>')
      .replace('Instagram: GAGAL', '<span class="status-bad">Instagram: GAGAL</span>');
    return r;
  } catch (e) {
    document.getElementById('checkResult').textContent = 'Gagal cek: ' + e.message;
    return { ok:false, error: e.message };
  }
}
async function checkAndStart(){
  const r = await checkConn();
  if (r && r.ok) {
    await doStart();
    document.getElementById('lastMessage').textContent = 'Koneksi OK. Bot distart.';
  } else {
    document.getElementById('lastMessage').textContent = 'Koneksi belum OK. Bot tidak distart.';
  }
  await refresh();
}
async function refresh(){
  try {
    const s = await api('/api/status');
    document.getElementById('processed').textContent = s.processed;
    document.getElementById('verified').textContent = s.verifiedFollowed;
    document.getElementById('onReview').textContent = s.onReview;
    document.getElementById('skipped').textContent = s.skippedTaken;
    document.getElementById('errors').textContent = s.errors;
    document.getElementById('attempted').textContent = s.attempted;
    document.getElementById('lastMessage').textContent = s.lastMessage || '-';
    const pill = document.getElementById('statusPill');
    pill.textContent = s.running ? 'RUNNING' : 'STOPPED';
    pill.className = 'pill ' + (s.running ? 'running' : 'stopped');
    document.getElementById('startBtn').disabled = s.running;
    document.getElementById('stopBtn').disabled = !s.running;
    document.getElementById('info').textContent =
      'Running: ' + s.running +
      '\\nStarted: ' + fmtTime(s.startedAt) +
      '\\nStopped: ' + fmtTime(s.stoppedAt) +
      '\\nStop reason: ' + (s.stopReason || '-') +
      '\\nPause: ' + s.pauseSeconds + 's setiap ' + s.pauseEvery + ' task' +
      '\\nLast: ' + (s.lastTask ? (s.lastTask.name || '-') + ' / ' + (s.lastTask.finalStatus || s.lastTask.error || s.lastTask.type || '-') : '-');
    const body = document.getElementById('logBody');
    if (!s.tasks || s.tasks.length === 0) {
      body.innerHTML = '<tr><td colspan="6" class="muted">Belum ada data</td></tr>';
    } else {
      body.innerHTML = s.tasks.slice(0,100).map(t => {
        const cls = t.type === 'ok' ? 'ok' : (t.type === 'skip' ? 'skip' : (t.type === 'warning_stop' ? 'warn' : 'fail'));
        return '<tr>' +
          '<td class="mono">' + esc(fmtTime(t.ts)) + '</td>' +
          '<td class="'+cls+'">' + esc(t.type||'') + '</td>' +
          '<td>' + (t.link ? '<a href="'+esc(t.link)+'" target="_blank">'+esc(t.name||'-')+'</a>' : esc(t.name||'-')) + '</td>' +
          '<td>' + esc(t.followState || (t.followed ? 'yes' : '-')) + '</td>' +
          '<td>' + esc(t.finalStatus || '-') + '</td>' +
          '<td class="muted">' + esc(t.error || t.message || '') + '</td>' +
        '</tr>';
      }).join('');
    }
  } catch (e) {
    document.getElementById('lastMessage').textContent = 'Gagal refresh: ' + e.message;
  }
}
loadCookieStatus();
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 5_000_000) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function checkConnection() {
  const profile = copyProfile();
  let context;
  const result = { ok: false, prsocial: { ok: false, message: '' }, instagram: { ok: false, message: '' }, cookiesLoaded: 0 };
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: true, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 },
      args: ['--no-sandbox','--disable-dev-shm-usage'],
    });
    result.cookiesLoaded = await applyCookies(context);
    const page = context.pages()[0] || await context.newPage();

    // Check PR.SOCIAL
    try {
      await page.goto('https://pr.social/dashboard', { waitUntil: 'load', timeout: 30000 });
      await page.waitForTimeout(3000);
      const pr = await page.evaluate(() => ({ url: location.href, title: document.title, body: (document.body?.innerText||'').slice(0,500) }));
      const loggedIn = !pr.url.includes('/login') && (pr.title.includes('Dashboard') || pr.body.includes('Dashboard') || pr.body.includes('Tasks') || pr.body.includes('Wallet'));
      result.prsocial = { ok: loggedIn, message: loggedIn ? `Login OK (${pr.title || pr.url})` : `Belum login (${pr.url})`, url: pr.url, title: pr.title };
    } catch (e) {
      result.prsocial = { ok: false, message: 'Error: ' + e.message.slice(0,150) };
    }

    // Check Instagram
    try {
      await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(5000);
      const ig = await page.evaluate(() => {
        const text = (document.body?.innerText || '').slice(0,1000).toLowerCase();
        const loggedOut = location.href.includes('/accounts/login') || text.includes('log in') && text.includes('sign up') && !text.includes('home');
        const hasHome = text.includes('home') || !!document.querySelector('svg[aria-label="Home"]') || !!document.querySelector('a[href="/direct/inbox/"]');
        return { url: location.href, title: document.title, loggedOut, hasHome, sample: text.slice(0,200) };
      });
      const loggedIn = !ig.loggedOut && (ig.hasHome || (!ig.url.includes('/accounts/login')));
      // stronger: check profile
      let username = null;
      if (loggedIn) {
        try {
          const info = await page.evaluate(() => {
            const nextData = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
            if (nextData) {
              try { const d = JSON.parse(nextData); const s = JSON.stringify(d.__DEFAULT_SCOPE__||{}); const m=s.match(/"uniqueId"\s*:\s*"([^"]+)"/); if(m) return m[1]; } catch {}
            }
            return null;
          });
          username = info;
        } catch {}
      }
      result.instagram = { ok: loggedIn, message: loggedIn ? `Login OK${username ? ' (@'+username+')' : ''}` : `Belum login (${ig.url})`, url: ig.url, username };
    } catch (e) {
      result.instagram = { ok: false, message: 'Error: ' + e.message.slice(0,150) };
    }

    result.ok = result.prsocial.ok && result.instagram.ok;
  } catch (e) {
    result.error = e.message;
  } finally {
    try { if (context) await context.close(); } catch {}
    cleanupProfile(profile);
  }
  return result;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cookies-status') {
      const store = readCookieStore();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        prsocial: { count: (store.prsocial||[]).length, names: (store.prsocial||[]).map(c=>c.name) },
        instagram: { count: (store.instagram||[]).length, names: (store.instagram||[]).map(c=>c.name) },
        file: COOKIES_FILE,
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cookies') {
      const body = JSON.parse(await readBody(req) || '{}');
      const store = readCookieStore();
      if (body.prsocial !== undefined) store.prsocial = parseCookieInput(body.prsocial, 'pr.social');
      if (body.instagram !== undefined) store.instagram = parseCookieInput(body.instagram, '.instagram.com');
      saveCookieStore(store);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, prsocial: store.prsocial.length, instagram: store.instagram.length }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/check') {
      const result = await checkConnection();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      const ok = startWorker();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok, running: state.running, message: ok ? 'started' : 'already running' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      const ok = stopWorker();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok, running: state.running, message: ok ? 'stopping' : 'already stopped' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

loadState();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`IG bot dashboard listening on http://localhost:${PORT}`);
});
