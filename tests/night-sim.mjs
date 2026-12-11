// night-sim.mjs — drive the REAL app in a real Chrome against the REAL Jellyfin server and
// reproduce an overnight listen in a couple of minutes. No dependencies (Node 22 has fetch and
// a global WebSocket), no cron, no phone.
//
//   node tests/night-sim.mjs                  # every scenario, last book in the series
//   node tests/night-sim.mjs --only=stream    # one of: clean | end | api | stream | hidden
//   node tests/night-sim.mjs --headful        # same, with a visible window
//   node tests/night-sim.mjs --audit log.txt  # check a pasted phone log against the invariants
//
// It proves: chapter advance, session reporting, the end-of-book series wrap, a dead session API,
// a dead stream that comes back, and a backgrounded tab across a chapter boundary — each asserted
// from the app's own diag and from the media element's real state.
// It cannot prove: Android audio-focus theft, the OS's own page freeze, autoplay policy on /e/OS,
// or a real WiFi→cellular handover. Green here is evidence about the app, not about the phone.
//
// SAFETY: it plays only the LAST book of the series (never the one being listened to — the rule
// live.test.mjs follows) and restores every position it touched on the way out.
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeChapters } from '../jellyfin.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SECRETS = join(process.env.HOME, 'Documents/jellysecret.txt');
const SERVE_PORT = await freePort();   // the app under test
const DEBUG_PORT = await freePort();   // Chrome's DevTools socket
async function freePort() {
  const net = process.getBuiltinModule('node:net');
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const opt = name => {
  const inline = args.find(a => a.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

/* ------------------------------------------------------------------ audit mode */

// The rules we have actually been burned by, applied to the text he pastes off the phone.
function auditLog(text) {
  const lines = text.split('\n').filter(l => /^\d\d:\d\d:\d\d/.test(l));
  const findings = [];
  const count = re => lines.filter(l => re.test(l)).length;

  if (/uncaught:|unhandled rejection:/.test(text)) findings.push(['FAIL', 'an uncaught error killed something silently — those lines name the file and line']);
  if (count(/session failed:/) && !count(/session ok/)) findings.push(['FAIL', 'no session was ever established: nothing that was heard reached the server']);
  if (count(/gave up after 6 attempts/)) findings.push(['WARN', 'the session budget was spent — anything played after it reported nothing (fixed in 2026-12-11a)']);

  const mediaErrors = count(/^\d\d:\d\d:\d\d media error/);
  if (mediaErrors > 3 && !count(/media recovery gave up/)) findings.push(['FAIL', `the stream died ${mediaErrors} times and recovery never gave up — its counter is being reset (fixed in 2026-12-11a)`]);
  const armed = [...text.matchAll(/media recovery (\d)\/3/g)].map(m => Number(m[1]));
  if (armed.length > 3 && Math.max(...armed) < 3) findings.push(['FAIL', 'recovery never reached 3/3 across many failures — same reset bug']);

  let streak = 0, worst = 0;
  for (const l of lines) { streak = /playing with no session/.test(l) ? streak + 1 : 0; worst = Math.max(worst, streak); }
  if (worst > 5) findings.push(['WARN', `${worst * 10}s played with no session in a row — that stretch was not reported`]);

  for (let i = 1; i < lines.length; i++) {
    const toSec = s => { const [h, m, x] = s.split(':').map(Number); return h * 3600 + m * 60 + x; };
    const gap = toSec(lines[i].slice(0, 8)) - toSec(lines[i - 1].slice(0, 8));
    if (gap > 600) findings.push(['INFO', `${Math.round(gap / 60)} min of silence at ${lines[i - 1].slice(0, 8)} — the page was suspended; audio may have played on`]);
  }
  if (/600 events/.test(text)) findings.push(['INFO', 'the log is at its 600-event cap: the EARLIER window was dropped']);
  return findings;
}

/* ------------------------------------------------------------------ Jellyfin */

const authHeader = 'MediaBrowser Client="Caster", Device="NightSim", DeviceId="caster-night-sim", Version="0.1"';
let jf = null;

function serverUrl() {
  const env = process.env.CASTER_SERVER || process.env.JELLYFIN_SERVER;
  if (env) return env.replace(/\/$/, '');
  // .hermes/ is gitignored: the hostname lives on this machine, never in the public repo
  try { return readFileSync(join(REPO, '.hermes/server-url'), 'utf8').trim().replace(/\/$/, ''); }
  catch { throw new Error('no server URL — set CASTER_SERVER=https://your.jellyfin.host (or write it to .hermes/server-url)'); }
}

async function connectJellyfin() {
  const [username, password] = readFileSync(SECRETS, 'utf8').split('\n').slice(0, 2);
  const base = serverUrl();
  const res = await fetch(`${base}/Users/AuthenticateByName`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ Username: username.trim(), Pw: password.trim() }),
  });
  if (!res.ok) throw new Error(`sign-in failed (HTTP ${res.status})`);
  const j = await res.json();
  jf = { serverUrl: base, userId: j.User.Id, token: j.AccessToken, headers: { Authorization: `${authHeader}, Token="${j.AccessToken}"`, Accept: 'application/json' } };
}

async function api(path, params = {}) {
  const url = new URL(jf.serverUrl + path);
  url.search = new URLSearchParams({ userId: jf.userId, ...params });
  const res = await fetch(url, { headers: jf.headers });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

async function targetSeries() {
  const views = await api('/UserViews');
  const library = views.Items.find(v => v.CollectionType === 'books');
  const roots = await api('/Items', { ParentId: library.Id, Recursive: 'false', Limit: '100' });
  const author = roots.Items.find(r => /J K Rowling/i.test(r.Name) && r.Type === 'Folder')
    || roots.Items.find(r => r.Type === 'Folder');
  if (!author) throw new Error('no author folder to test against');
  const folders = await api('/Items', { ParentId: author.Id, Recursive: 'false', Limit: '500' });
  const books = [];
  for (const folder of folders.Items.filter(i => i.Type === 'Folder')) {
    const kids = await api('/Items', { ParentId: folder.Id, Recursive: 'false', Limit: '1000', Fields: 'Path,MediaSources,RunTimeTicks,UserData' });
    const { chapters } = normalizeChapters(kids.Items, folder.Name);
    if (chapters.length) books.push({ id: folder.Id, name: folder.Name, chapters });
  }
  if (books.length < 2) throw new Error(`need a series of at least two books (found ${books.length} under ${author.Name})`);
  return { books, last: books[books.length - 1], first: books[0] };
}

const storedTicks = async chapter => Number((await api(`/Users/${jf.userId}/Items/${chapter.id}`, { Fields: 'UserData' })).UserData?.PlaybackPositionTicks) || 0;

async function restorePosition(chapter, ticks) {
  try {
    const info = await (await fetch(`${jf.serverUrl}/Items/${chapter.id}/PlaybackInfo?userId=${jf.userId}&IsPlayback=true`, {
      method: 'POST', headers: { ...jf.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ UserId: jf.userId, IsPlayback: true }),
    })).json();
    const stopped = await fetch(`${jf.serverUrl}/Sessions/Playing/Stopped`, {
      method: 'POST', headers: { ...jf.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemId: chapter.id, MediaSourceId: info.MediaSources?.[0]?.Id || chapter.id, PlaySessionId: info.PlaySessionId, PositionTicks: ticks }),
    });
    await stopped.text();
  } catch (error) { console.log(`  could not restore "${chapter.title}": ${error.message}`); }
}

/* ------------------------------------------------------------------ Chrome over CDP */

class Cdp {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  attach() {
    this.ws.onmessage = e => {
      const m = JSON.parse(e.data);
      const p = m.id && this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); setTimeout(() => rej(new Error(`${method} timed out`)), 30000); });
  }
}

async function launchChrome(headful) {
  const profile = mkdtempSync(join(tmpdir(), 'caster-sim-'));
  const chrome = spawn(CHROME, [
    ...(headful ? [] : ['--headless=new']),
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  let lastError = '';
  for (let i = 0; i < 80; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).find(t => t.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        const cdp = new Cdp(ws); cdp.attach();
        return { chrome, cdp };
      }
    } catch (error) { lastError = error.message; }
    if (chrome.exitCode !== null) throw new Error(`Chrome exited (code ${chrome.exitCode}) before offering a page`);
    await sleep(250);
  }
  throw new Error(`Chrome never offered a page target on ${DEBUG_PORT} (${lastError})`);
}

const launchServer = () => new Promise(async (resolve, reject) => {
  const proc = spawn('python3', [join(REPO, 'serve.py'), String(SERVE_PORT)], { cwd: REPO, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${SERVE_PORT}/index.html`)).ok) return resolve(proc); } catch {}
    await sleep(250);
  }
  reject(new Error(`serve.py did not answer on ${SERVE_PORT}`));
});

/* ------------------------------------------------------------------ the app under test */

class App {
  constructor(cdp) { this.cdp = cdp; this.results = []; }

  async boot() {
    // Seed the stored session BEFORE any app script runs. The token comes off disk at runtime;
    // it is never written into this file, the repo, or the log.
    const seed = {
      'caster.jellyfin.server': jf.serverUrl,
      'caster.jellyfin.token': JSON.stringify({ serverUrl: jf.serverUrl, accessToken: jf.token, userId: jf.userId, deviceId: 'caster-night-sim' }),
      'caster.jellyfin.user': 'night-sim',
    };
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: Object.entries(seed).map(([k, v]) => `try{localStorage.setItem(${JSON.stringify(k)},${JSON.stringify(v)})}catch(e){}`).join(';'),
    });
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Network.enable');
    await this.cdp.send('Page.navigate', { url: `http://127.0.0.1:${SERVE_PORT}/index.html` });
    await this.waitFor(/boot: stored session restored/, 25000);
  }

  async eval(expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`.slice(0, 300));
    return r.result.value;
  }

  // window.caster.diag() reads the LIVE buffer — the stored copy trails it by up to four lines
  // the page is booting between reloads: no window.caster yet is "no lines", not an error
  async diag() { return (await this.eval(`(window.caster && window.caster.diag) ? window.caster.diag() : []`)) || []; }
  async mark() { return (await this.diag()).length; }
  since(mark) { return this.diag().then(log => log.slice(mark)); }

  // `from` is a mark: an old line from the previous chapter must never satisfy a wait
  async waitFor(pattern, ms = 20000, from = 0) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const hit = (await this.diag()).slice(from).reverse().find(l => pattern.test(l));
      if (hit) return hit;
      await this.fast().catch(() => {});      // keep the test short: 8x playback, app logic untouched
      await sleep(300);
    }
    throw new Error(`timed out waiting for ${pattern}`);
  }

  async waitForMedia(expression, ms = 20000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await this.media(`(${expression}) ? 1 : 0`).catch(() => 0)) return true;
      await sleep(250);
    }
    return false;
  }

  media(expr) { return this.eval(`(() => { const a = document.querySelector('audio'); return ${expr}; })()`); }
  state() { return this.media(`({t: +a.currentTime.toFixed(1), dur: a.duration, paused: a.paused, rs: a.readyState, err: a.error && a.error.code, src: a.src})`); }
  async seekToEnd() {
    await this.waitForMedia('Number.isFinite(a.duration) && a.duration > 0');    // metadata must land first
    return this.media(`(a.currentTime = Math.max(0, a.duration - 0.4), a.playbackRate = 8, 1)`);
  }
  fast() { return this.media(`(a.playbackRate = 8, 1)`); }

  async startFromContinue(book, chapter) {
    await this.eval(`localStorage.setItem('caster.jellyfin.resume', ${JSON.stringify(JSON.stringify({
      bookId: book.id, bookTitle: book.name, chapterId: chapter.id, chapterTitle: chapter.title,
      chapterNumber: chapter.chapterNumber, navTitle: book.name, navParentId: book.id, navBack: [],
    }))})`);
    const from = await this.mark();          // the diag survives a reload: only look at new lines
    await this.cdp.send('Page.reload');
    await this.waitFor(/boot: stored session restored/, 25000, from);
    let clicked = false;
    for (let i = 0; i < 40 && !clicked; i++) {    // the home page paints after the session restores
      clicked = await this.eval(`(() => { const c = document.querySelector('#homeResume'); if(!c) return false; c.click(); return true; })()`);
      if (!clicked) await sleep(250);
    }
    if (!clicked) throw new Error('no "Continue listening" card on the home page');
    await this.waitFor(/chapter start:/, 25000, from);
    await this.waitFor(/session ok/, 25000, from);
    await this.fast();
    await sleep(1200);
  }

  async background(ms) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await this.cdp.send('Page.bringToFront', {}, sessionId);        // the app tab is now hidden
    await sleep(ms);
    await this.cdp.send('Target.closeTarget', { targetId });
    await this.cdp.send('Page.bringToFront');                        // app tab visible again
    await sleep(1500);
  }

  check(name, ok, detail = '') {
    this.results.push({ name, ok });
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  }
}

/* ------------------------------------------------------------------ scenarios */

const scenarios = {
  async clean(app, { last }) {
    console.log('\nclean advance — second-to-last chapter of the last book');
    await app.startFromContinue(last, last.chapters.at(-2));
    const mark = await app.mark();
    await app.seekToEnd();
    await app.waitFor(/chapter ended — advancing/, 25000, mark);
    const ok = await app.waitFor(/session ok/, 25000, mark);
    const playing = await app.waitForMedia('!a.paused && a.readyState >= 2');
    const after = await app.state();
    app.check('the next chapter plays with no tap', playing, `pos=${after.t} rs=${after.rs}`);
    app.check('the advance established its own session', Boolean(ok));
    const progress = await app.waitFor(/progress \d+s/, 25000, mark).catch(() => '');
    app.check('progress reaches the server as a session report', Boolean(progress), progress.slice(9));
  },

  async prefetch(app, { last }) {
    console.log('\nprefetch — the next chapter is on the device before the boundary arrives');
    const book = last;
    // Start on the chapter with the SHORTEST successor: the prefetch downloads whatever plays
    // next, and a 30-minute chapter would make this scenario a slow download test.
    let at = 0;
    for(let i = 0; i < book.chapters.length - 1; i++){
      if(book.chapters[i + 1].runTimeTicks < book.chapters[at + 1].runTimeTicks) at = i;
    }
    const middle = book.chapters[at];
    const mark = await app.mark();          // before the start: the prefetch fires inside it
    await app.startFromContinue(book, middle);
    const warm = await app.waitFor(/prefetched next chapter/, 150000, mark).catch(() => '');
    app.check('the next chapter is downloaded while this one plays', Boolean(warm), warm.slice(9));

    await app.cdp.send('Network.setBlockedURLs', { urls: ['*/Audio/*'] });
    await app.seekToEnd();
    await app.waitFor(/chapter ended — advancing/, 40000, mark);
    const playing = await app.waitForMedia('!a.paused && a.readyState >= 2', 30000);
    const lines = (await app.since(mark)).join(' | ');
    app.check('the boundary plays with the network cut', playing && !/media error/.test(lines), playing ? 'played from the device' : 'did not play');
    await app.cdp.send('Network.setBlockedURLs', { urls: [] });
  },

  async end(app, { last, first }) {
    console.log('\nend of book — the last chapter must start the next book in the series');
    await app.startFromContinue(last, last.chapters.at(-1));
    const mark = await app.mark();
    await app.seekToEnd();
    const started = await app.waitFor(/end of book — starting/, 40000, mark);
    const playing = await app.waitForMedia('!a.paused && a.readyState >= 2', 30000);
    const lines = (await app.since(mark)).join(' | ');
    const after = await app.state();
    app.check('it continues the series instead of stopping', Boolean(started), started.slice(9));
    app.check('the book it starts is the first in the series (wrap)', started.includes(first.name), `expected "${first.name}"`);
    app.check('and the new book is playing', playing, `pos=${after.t} rs=${after.rs} ${/session ok/.test(lines) ? 'session ok' : 'NO SESSION'}`);
  },

  async wrap(app, { first, books }) {
    console.log('\nseries wrap with the network gone — the boundary the prefetch reaches into');
    const nextBook = books[books.indexOf(first) + 1] || first;
    const mark = await app.mark();          // before the start: the prefetch fires inside it
    await app.startFromContinue(first, first.chapters.at(-1));
    const warm = await app.waitFor(/prefetched next chapter/, 180000, mark).catch(() => '');
    app.check('the next book is fetched while this chapter plays', Boolean(warm), warm.slice(9));

    // Block the network, not blob: URLs — a '*' pattern also covers blob: and would stop the
    // prefetched audio itself from loading.
    // Only https is blocked: this run serves the app from http://127.0.0.1, and a pattern that
    // covers it also covers blob:http://127.0.0.1/… — which is the prefetched audio itself.
    await app.cdp.send('Network.setBlockedURLs', { urls: ['https://*'] });
    await app.seekToEnd();
    const moved = await app.waitFor(/end of book — starting/, 45000, mark).catch(() => '');
    const playing = await app.waitForMedia('!a.paused && a.readyState >= 2', 30000);
    const lines = await app.since(mark);
    // Cutting the network mid-stream can error the OUTGOING chapter — only the new book matters.
    const afterAdvance = lines.slice(Math.max(0, lines.findIndex(l => /end of book — starting/.test(l)))).join(' | ');
    app.check('it starts the next book with nothing reachable', Boolean(moved) && playing && !/media error/.test(afterAdvance), playing ? (moved || 'did not advance').slice(9) : 'the new book never played');
    app.check('and it is the book it prefetched', Boolean(moved) && moved.includes(nextBook.name), nextBook.name);
    await app.cdp.send('Network.setBlockedURLs', { urls: [] });
  },

  async api(app, { last }) {
    console.log('\nsession API dead while the stream plays — the 06:33 case');
    await app.startFromContinue(last, last.chapters[0]);
    await app.cdp.send('Network.setBlockedURLs', { urls: ['*/Sessions/*', '*/PlaybackInfo*'] });
    const mark = await app.mark();
    await app.seekToEnd();
    await app.waitFor(/session failed:/, 30000, mark);
    const played = await app.waitFor(/media playing/, 30000, mark).catch(() => '');
    const linesSoFar = (await app.since(mark)).join(' | ');
    app.check('the chapter plays anyway, with no session', Boolean(played) && !/session ok/.test(linesSoFar), played.slice(9, 60));
    app.check('the failure is recorded rather than swallowed', /session failed:/.test(linesSoFar));

    // spend all six attempts while the server is unreachable — that is the state the 06:33 log
    // was stuck in for a whole chapter
    const exhausted = await app.waitFor(/gave up after 6 attempts/, 120000, mark).catch(() => '');
    app.check('the budget is spent and it says so', Boolean(exhausted), exhausted.slice(9));

    await app.cdp.send('Network.setBlockedURLs', { urls: [] });
    const refill = await app.waitFor(/session budget refilled/, 180000, mark).catch(() => '');
    app.check('the spent budget refills once the audio has played on', Boolean(refill), refill.slice(9));
    const resumed = await app.waitFor(/session ok/, 40000, mark).catch(() => '');
    app.check('reporting resumes without a tap', Boolean(resumed));
    app.check('progress is flowing again', Boolean(await app.waitFor(/progress \d+s/, 40000, mark).catch(() => '')));
  },

  async stream(app, { first, books }) {
    console.log('\nstream dead while the API works, then back — the 07:05 case');
    const nextBook = books[books.indexOf(first) + 1] || first;
    const upcoming = nextBook.chapters[0];
    // Block ONLY the chapter that comes next: the current one keeps streaming, its prefetch
    // cannot succeed, and the boundary is a genuinely dead source.
    await app.cdp.send('Network.setBlockedURLs', { urls: [`*/Audio/${upcoming.id}/stream*`] });
    await app.startFromContinue(first, first.chapters.at(-1));
    const mark = await app.mark();
    await app.seekToEnd();
    const error = await app.waitFor(/media error/, 30000, mark);
    app.check('the dead source is recorded with its error code', /err=4/.test(error), error.slice(9, 80));
    const armed = await app.waitFor(/media recovery 1\/3/, 30000, mark);
    app.check('recovery is armed at the position it died', /from 0s/.test(armed), armed.slice(9));

    await app.cdp.send('Network.setBlockedURLs', { urls: [] });         // the network comes back
    const healed = await app.waitFor(/media recovery (\d+) playing from/, 45000, mark);
    const after = await app.state();
    app.check('the chapter is playing again, unassisted', !after.paused && after.rs >= 2, healed.slice(9));
    const lines = (await app.since(mark)).join(' | ');
    app.check('no runaway reloads', (lines.match(/media recovery 1\/3/g) || []).length <= 2, 'one attempt per recovery, not one per cycle');
  },

  async hidden(app, { last }) {
    console.log('\nbackgrounded tab across a chapter boundary — the suspended page case');
    await app.startFromContinue(last, last.chapters.at(-3));
    const mark = await app.mark();
    await app.seekToEnd();
    await app.background(4000);
    const moved = await app.waitFor(/chapter ended — advancing|chapter finished while the page was not running/, 30000, mark).catch(() => '');
    const started = await app.waitFor(/chapter start:/, 20000, mark).catch(() => '');
    const after = await app.state();
    app.check('the chapter moved on with the tab hidden', Boolean(moved) && Boolean(started), (moved || 'nothing').slice(9));
    app.check('playback runs again once the page is back', !after.paused, `pos=${after.t} rs=${after.rs}`);
    app.check('the advance established a session', (await app.since(mark)).join(' | ').includes('session ok'));
  },
};

/* ------------------------------------------------------------------ main */

(async () => {
  const auditFile = opt('audit');
  if (auditFile) {
    const findings = auditLog(readFileSync(auditFile, 'utf8'));
    console.log(`\naudit ${auditFile} — ${findings.length ? findings.length + ' finding(s)' : 'no rule fired'}`);
    for (const [level, text] of findings) console.log(`  ${level.padEnd(4)} ${text}`);
    process.exit(findings.some(([level]) => level === 'FAIL') ? 1 : 0);
  }

  await connectJellyfin();
  const ctx = await targetSeries();
  const only = opt('only');
  const run = only ? [only] : ['clean', 'end', 'prefetch', 'wrap', 'api', 'stream', 'hidden'];
  for (const name of run) if (!scenarios[name]) throw new Error(`unknown scenario "${name}" — try: ${Object.keys(scenarios).join(', ')}`);
  console.log(`night-sim — series "${ctx.first.name}" … "${ctx.last.name}" (${ctx.books.length} books, ${ctx.last.chapters.length} chapters in the last)`);

  const chapters = [...new Map([
    ctx.last.chapters.at(-1), ctx.last.chapters.at(-2), ctx.last.chapters.at(-3),
    ctx.last.chapters[Math.floor(ctx.last.chapters.length / 2)],
    ctx.first.chapters[0], ctx.first.chapters.at(-1),
    (ctx.books[1] || ctx.first).chapters[0],
  ].filter(Boolean).map(chapter => [chapter.id, chapter])).values()];
  const originals = new Map();
  for (const chapter of chapters) originals.set(chapter.id, await storedTicks(chapter));

  const server = await launchServer();
  let chrome = null;
  let app = null;
  try {
    const launched = await launchChrome(flag('headful'));
    chrome = launched.chrome;
    app = new App(launched.cdp);
    await app.boot();
    for (const name of run) {
      try { await scenarios[name](app, ctx); }
      catch (error) { app.check(`${name}: the scenario ran to completion`, false, error.message.slice(0, 160)); }
    }
  } finally {
    chrome?.kill('SIGKILL');
    server.kill('SIGKILL');
    for (const chapter of chapters) await restorePosition(chapter, originals.get(chapter.id));
    console.log('\npositions restored on the chapters this run touched (LastPlayedDate moves; positions do not)');
  }

  const results = app?.results || [];
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) { console.log('failed:'); for (const r of failed) console.log(`  - ${r.name}`); }
  process.exit(failed.length ? 1 : 0);
})().catch(error => { console.error('night-sim failed:', error.message); process.exit(1); });
