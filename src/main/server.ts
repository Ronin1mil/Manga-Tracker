import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {
  displayTitle,
  isNovel,
  type AppState,
  type DuplicatePair,
  type LibrarySettings,
  type PendingAction,
  type PendingMatch,
  type Series,
  type SyncDevice,
  type SeriesMeta,
  type Status,
  type Backup,
  type SiteOption,
} from '../shared/types';
import { fill, hostOf, onDeadSite, searchUrl, siteTemplate, slugFor, type SiteTemplate } from '../shared/links';
import * as al from './anilist';
import { nameSlug, normalizeDomain, parseChapterUrl, parseSeriesUrl } from './chapterParser';
import * as dex from './mangadex';
import { certainDuplicate, findDuplicates, pairKey } from './duplicates';
import * as mu from './mangaupdates';
import { rank, weight, type RecFile } from './recommend';
import { KNOWN_SITES, OLD_SITES, isNovelSite, knownSite } from '../shared/sites';
import { ACCEPT, bestMatch, norm, plausibleChapters, saysNovel, similarity, slugTitle, straighten, titleVariants } from './titles';
import { bookmarksFile, isFirefox, listProfiles, onTracked, readBookmarks, readInbox, readVisits, type Visit } from './chromeHistory';
import { ReadingLog } from './readingLog';
import { protect, unprotect } from './secret';
import { Store } from './store';
import { readSyncData } from './syncData';

interface Config {
  libraryPath?: string;
  token?: string;
  clientId?: string;
  viewer?: { id: number; name: string };
  historyPath?: string;
  /** Highest history row already processed. Synced visits arrive late with old timestamps, so rows are tracked by id. */
  lastVisitId?: number;
  lastScan?: number;
  lastSync?: number;
  /** Size and change time of the History and Bookmarks files when they were last read. */
  historyStamp?: string;
  bookmarksStamp?: string;
  /** Beta: more browser history files read alongside the main one, each with its own place marker. */
  extraSources?: { path: string; lastVisitId?: number }[];
  /** Beta: a text file other apps add page links to (see readInbox). */
  inboxPath?: string;
  inboxOffset?: number;
  /** Reading sites found closed or moved at the last check. */
  deadSites?: string[];
  sitesCheckedAt?: number;
}

const PORT = Number(process.env.MANGA_TRACKER_PORT) || 47800;
const ORIGINS = [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`];
// App settings (not the library) live here; overridable for tests and portable setups.
const userData = process.env.MANGA_TRACKER_USERDATA || path.join(process.env.APPDATA || os.homedir(), 'manga-tracker');
const webRoot = path.join(__dirname, '..', 'dist');
const clients = new Set<http.ServerResponse>();
let token: string | undefined | null = null; // null = not decrypted yet

let store: Store | undefined;
let cfg: Config = {};
let busy: string | undefined;
let lastError: string | undefined;
let syncing = false;
let scanning = false;
let matching = false;
let cancelMatching = false;
let devices: SyncDevice[] = [];
let devicesRead = false;

// ---------- reading log (for the stats) ----------

let readLog: { dir: string; log: ReadingLog } | undefined;
function readingLog(): ReadingLog {
  const st = need();
  if (readLog?.dir !== st.dir) readLog = { dir: st.dir, log: new ReadingLog(path.join(st.dir, 'reading-log.json')) };
  return readLog.log;
}

// ---------- start with Windows ----------

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'MangaTracker';
const TASK_NAME = 'MangaTracker';
let autostart: boolean | undefined;
const hasRunEntry = () => spawnSync('reg', ['query', RUN_KEY, '/v', RUN_NAME], { windowsHide: true }).status === 0;
const hasLogonTask = () => spawnSync('schtasks', ['/query', '/tn', TASK_NAME], { windowsHide: true }).status === 0;
function isAutostart(): boolean {
  if (autostart === undefined) autostart = process.platform === 'win32' && (hasLogonTask() || hasRunEntry());
  return autostart;
}
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/**
 * A task that starts the tracker the moment this Windows account signs in. No administrator rights needed.
 * (Windows holds back ordinary "startup apps" for a minute or more after sign-in, so a browser that
 * reopens the tracker's tab would find nothing there yet; a sign-in task is not held back.)
 */
function logonTaskXml(): string {
  // conhost --headless runs the server with no window; --background stops it opening a browser tab.
  const conhost = path.join(process.env.SystemRoot ?? 'C:\Windows', 'System32', 'conhost.exe');
  const user = [process.env.USERDOMAIN, process.env.USERNAME || os.userInfo().username].filter(Boolean).join('\\');
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts Manga Tracker in the background when you sign in.</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>${xml(conhost)}</Command>
    <Arguments>--headless "${xml(process.execPath)}" "${xml(__filename)}" --background</Arguments>
  </Exec></Actions>
</Task>`;
}
function setAutostart(on: boolean) {
  if (process.platform !== 'win32') throw new Error('Starting with the computer is only set up for Windows.');
  if (on) {
    const file = path.join(os.tmpdir(), `manga-tracker-task-${process.pid}.xml`);
    fs.writeFileSync(file, logonTaskXml());
    const r = spawnSync('schtasks', ['/create', '/tn', TASK_NAME, '/xml', file, '/f'], { windowsHide: true });
    fs.rmSync(file, { force: true });
    if (r.status !== 0) throw new Error(`Could not set it up: ${String(r.stderr).trim() || 'schtasks failed'}`);
  } else {
    spawnSync('schtasks', ['/delete', '/tn', TASK_NAME, '/f'], { windowsHide: true });
  }
  // The older way of starting (a "startup app" entry) is always removed, so it can't start a second copy.
  spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { windowsHide: true });
  autostart = on;
  log(`autostart: ${on ? 'on' : 'off'}`);
}
/** Setups made before the sign-in task existed are moved over to it once. */
function upgradeAutostart() {
  if (process.platform !== 'win32') return;
  try {
    if (hasRunEntry() && !hasLogonTask()) setAutostart(true);
  } catch (err) {
    log(`error: could not switch to the faster start-up: ${(err as Error).message}`);
  }
}

const cfgFile = () => path.join(userData, 'config.json');
const saveCfg = () => fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sites found closed, minus any you've read a chapter on in the last two weeks: those are clearly up. */
function liveDeadSites(): string[] {
  const dead = cfg.deadSites ?? [];
  if (!store || !dead.length) return dead;
  const recent = new Set(store.lib.series.filter((s) => s.lastReadAt && Date.now() - s.lastReadAt < 14 * 24 * 60 * 60 * 1000).map((s) => hostOf(s.lastUrl)));
  return dead.filter((h) => !recent.has(h));
}

const STALE_MS = 3 * 24 * 60 * 60 * 1000;
function phoneIssue(): string | undefined {
  if (!cfg.historyPath || !devicesRead) return undefined;
  const phones = devices.filter((d) => d.kind === 'phone' || d.kind === 'tablet');
  if (!phones.length) {
    return 'No phone is syncing with this browser profile. On your phone, sign into the same browser account and turn on sync for History and Open Tabs.';
  }
  // A tab used on the phone counts as seeing it too: the device record itself is only refreshed now and then.
  const seen = (d: SyncDevice) => Math.max(d.lastSeen ?? 0, ...d.tabs.map((t) => t.lastActive ?? 0));
  const newest = [...phones].sort((a, b) => seen(b) - seen(a))[0];
  const at = seen(newest);
  if (at && Date.now() - at > STALE_MS) {
    return `${newest.name} was last seen on ${new Date(at).toLocaleDateString()}. The browser on this PC has to be running to receive your phone's reading — open it and leave it in the background.`;
  }
  return undefined;
}

function getToken(): string | undefined {
  if (token === null) {
    try {
      token = cfg.token ? unprotect(cfg.token) : undefined;
    } catch {
      token = undefined;
    }
  }
  return token;
}

function openLibrary(dir: string) {
  store = new Store(dir);
  cfg.libraryPath = dir;
  saveCfg();
}

// ---------- possible duplicates ----------

/** Hash of each downloaded cover, keyed by file name plus size and time, so a file is read once. */
const coverHashes = new Map<string, string>();
let dupCache: { sig: string; pairs: DuplicatePair[] } | undefined;

function coverHashFor(s: Series): string | undefined {
  if (!store || !s.cover) return undefined;
  try {
    const file = store.coverPath(s.cover);
    const st = fs.statSync(file);
    const key = `${s.cover}:${st.size}:${Math.round(st.mtimeMs)}`;
    let h = coverHashes.get(key);
    if (!h) {
      h = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
      coverHashes.set(key, h);
    }
    return h;
  } catch {
    return undefined;
  }
}

/** Entries that may be the same series. Worked out again only when the library has changed. */
function duplicates(): DuplicatePair[] {
  if (!store) return [];
  const lib = store.lib;
  const sig = `${lib.series.length}:${lib.series.reduce((n, s) => n + s.updatedAt + (s.cover ? 1 : 0), 0)}:${lib.notDuplicates?.length ?? 0}`;
  if (dupCache?.sig === sig) return dupCache.pairs;
  const started = Date.now();
  const hashes = new Map<string, string>();
  for (const s of lib.series) {
    const h = coverHashFor(s);
    if (h) hashes.set(s.id, h);
  }
  const pairs = findDuplicates(lib.series, hashes, new Set(lib.notDuplicates ?? []));
  dupCache = { sig, pairs };
  log(`duplicates: ${pairs.length} possible pairs among ${lib.series.length} series, in ${Date.now() - started} ms`);
  return pairs;
}

/** Merges the pairs that are certainly one series; the rest wait for you. */
function autoMergeDuplicates() {
  if (!store || matching) return;
  for (let round = 0; round < 50; round++) {
    const st = store;
    const pair = duplicates().find((p) => {
      const [a, b] = [st.get(p.a), st.get(p.b)];
      return !!a && !!b && certainDuplicate(p, a, b);
    });
    if (!pair) return;
    log(`duplicates: "${displayTitle(st.get(pair.a)!)}" saved twice with the same name; merging`);
    handlers.mergeSeries(pair.a, pair.b, {});
  }
}

function state(): AppState {
  // Hidden NSFW series never leave the server, so no screen can show them by accident.
  const hide = (s: Series) => !!s.adult && !store?.lib.settings.showNsfw;
  const hidden = new Set(store?.lib.series.filter(hide).map((s) => s.id));
  return {
    libraryPath: cfg.libraryPath,
    hiddenNsfw: hidden.size,
    library: store && {
      ...store.lib,
      series: store.lib.series.filter((s) => !hidden.has(s.id)).map((s) => ({
        ...s,
        coverSrc:
          s.cover && fs.existsSync(store!.coverPath(s.cover))
            ? `/covers/${encodeURIComponent(s.cover)}`
            : s.coverUrl,
      })),
    },
    loggedIn: !!getToken(),
    viewerName: cfg.viewer?.name,
    clientId: cfg.clientId,
    historyPath: cfg.historyPath,
    extraSources: (cfg.extraSources ?? []).map((x) => x.path),
    inboxPath: cfg.inboxPath,
    deadSites: liveDeadSites(),
    autostart: isAutostart(),
    suggestedLibrary: store ? undefined : path.join(fs.existsSync('D:\\') ? 'D:\\' : path.join(os.homedir(), 'Documents'), 'MangaLibrary'),
    recommendations: store ? rank(store.lib.series, loadRecs(), store.lib.recDismissed ?? [], !!store.lib.settings.showNsfw).slice(0, 60) : [],
    recFetchedAt: store ? loadRecs()?.fetchedAt : undefined,
    duplicates: duplicates().filter((p) => !hidden.has(p.a) && !hidden.has(p.b)),
    activity: store ? store.activity.filter((e) => !hidden.has(e.seriesId)).slice(-60).reverse() : [],
    devices,
    phoneIssue: phoneIssue(),
    lastSync: cfg.lastSync,
    lastScan: cfg.lastScan,
    busy,
    background: [...jobs.keys()],
    error: lastError,
  };
}

const logFile = () => path.join(userData, 'log.txt');
/** Timings and errors, one line each, so slow steps can be seen after the fact. */
function log(line: string) {
  try {
    const f = logFile();
    if (fs.existsSync(f) && fs.statSync(f).size > 1_000_000) fs.renameSync(f, f.replace(/\.txt$/, '.old.txt'));
    fs.appendFileSync(f, `${new Date().toISOString()}  ${line}\n`);
  } catch {
    /* logging must never break the app */
  }
}
al.setLogger(log);
dex.setLogger(log);
mu.setLogger(log);

/** The library part of the last state sent, so an update that changes nothing there stays small. */
let lastSent = '';
function push() {
  if (!clients.size) return;
  const full = state();
  // What is running right now changes often (every background job starting and stopping);
  // the library itself rarely. Re-sending the whole library each time made the page stutter.
  const { busy: _b, background: _g, error: _e, lastScan: _l, lastSync: _y, ...rest } = full;
  const heavy = JSON.stringify(rest);
  const body = heavy === lastSent
    ? JSON.stringify({ __status: true, busy: full.busy, background: full.background, error: full.error, lastScan: full.lastScan, lastSync: full.lastSync })
    : JSON.stringify(full);
  lastSent = heavy;
  for (const c of clients) c.write(`data: ${body}\n\n`);
}
/** Quiet background jobs in progress, by name, so the screen can show that something is happening. */
const jobs = new Map<string, number>();
function track<T>(label: string, work: Promise<T>): Promise<T> {
  jobs.set(label, (jobs.get(label) ?? 0) + 1);
  push();
  return work.finally(() => {
    const left = (jobs.get(label) ?? 1) - 1;
    if (left > 0) jobs.set(label, left);
    else jobs.delete(label);
    push();
  });
}
function setBusy(text?: string) {
  busy = text;
  push();
}
function need(): Store {
  if (!store) throw new Error('Choose a library folder first.');
  return store;
}

// ---------- images ----------

async function downloadTo(url: string, base: string): Promise<string | undefined> {
  const st = need();
  const ext = (path.extname(new URL(url).pathname) || '.jpg').toLowerCase();
  const res = await fetch(url);
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) return undefined;
  const file = base + ext;
  fs.writeFileSync(st.coverPath(file), Buffer.from(await res.arrayBuffer()));
  return file;
}

let imageRun: Promise<void> | undefined;

/** Download missing covers and banners, six at a time. Calls made while a run is active wait for one more pass. */
function fetchImages(): Promise<void> {
  const run = (imageRun ?? Promise.resolve()).then(fetchImagesOnce);
  const mine: Promise<void> = run.catch(() => {}).finally(() => {
    if (imageRun === mine) imageRun = undefined;
  });
  imageRun = mine;
  return mine;
}

async function fetchImagesOnce() {
  const st = need();
  const missing = (file?: string) => !(file && fs.existsSync(st.coverPath(file)));
  // A series no source knows may still have a cover on the reading site's image server.
  for (const s of st.lib.series) {
    const slug = !s.coverUrl && s.needsDetails ? /^https:\/\/mangahub\.io\/chapter\/([a-z0-9-]+)\//.exec(s.lastUrl ?? '')?.[1] : undefined;
    if (slug) s.coverUrl = `https://thumb.mghcdn.com/mn/${slug}.jpg`;
  }
  // AniList covers can be shown straight from AniList, so they wait for the setting.
  // Others (MangaDex, reading sites) refuse to show inside another site, so they are always kept locally.
  const all = st.lib.settings.downloadImages === true;
  const wanted = (url?: string) => !!url && (all || !/anilist\.co\//.test(url));
  const todo = st.lib.series.filter((s) => (wanted(s.coverUrl) && missing(s.cover)) || (wanted(s.bannerUrl) && missing(s.banner)));
  if (!todo.length) return;
  const started = Date.now();
  let files = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const s = todo[next++];
      try {
        if (wanted(s.coverUrl) && missing(s.cover)) {
          s.cover = await downloadTo(s.coverUrl!, s.id);
          if (s.cover) files++;
          else if (s.needsDetails) s.coverUrl = undefined; // the reading site has no cover under that name
        }
        if (wanted(s.bannerUrl) && missing(s.banner)) { s.banner = await downloadTo(s.bannerUrl!, `${s.id}-banner`); if (s.banner) files++; }
      } catch {
        failed++; // offline or image gone: try again next time
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  st.save();
  push();
  log(`images: ${files} files for ${todo.length} series in ${Date.now() - started} ms${failed ? `, ${failed} series failed` : ''}`);
}

// ---------- AniList sync ----------

const PULL_EVERY_MS = 60 * 60 * 1000;
let syncAgain = false;

/**
 * Send local changes to AniList. The whole list is fetched back only when asked (`pull`) or
 * when the last fetch is over an hour old, so a +1 click costs one small request.
 */
async function sync(pull = false) {
  const st = need();
  const token = getToken();
  if (!token || !st.lib.settings.syncEnabled) return;
  if (syncing) {
    syncAgain = true; // changes made during a sync go out right after it
    return;
  }
  syncing = true;
  syncAgain = false;
  setBusy('Syncing with AniList…');
  try {
    if (!cfg.viewer) cfg.viewer = await al.viewer(token);
    const entries = pull || Date.now() - (cfg.lastSync ?? 0) > PULL_EVERY_MS ? await al.fetchList(token, cfg.viewer.id) : [];
    if (entries.length) cfg.lastSync = Date.now();
    for (const e of entries) {
      const remoteAt = e.updatedAt * 1000;
      let s = st.byAnilist(e.meta.anilistId!);
      if (!s) {
        s = st.add(e.meta, { status: e.status, progress: e.progress, score: e.score || undefined }, 'anilist');
        s.updatedAt = remoteAt || s.updatedAt;
        continue;
      }
      Object.assign(s, e.meta);
      if (!s.dirty || remoteAt > s.updatedAt) {
        // Keep a local half-chapter (45.5) that AniList can only store as 45.
        if (Math.floor(s.progress) !== e.progress) st.setProgress(s, e.progress, 'anilist');
        st.setStatus(s, e.status, 'anilist');
        s.score = e.score || s.score;
        s.dirty = false;
      }
    }
    const dirty = st.lib.series.filter((s) => s.dirty && s.anilistId && !s.origin);
    if (dirty.length) {
      const sent = dirty.map((s) => ({ s, progress: s.progress, status: s.status, score: s.score }));
      const failed = await al.saveEntries(
        token,
        sent.map((x) => ({ mediaId: x.s.anilistId!, progress: x.progress, status: x.status, score: x.score })),
        (done) => setBusy(`Sending changes to AniList (${done}/${dirty.length})…`),
      );
      for (const x of sent) {
        // Changed again while it was being sent: leave it marked for the next round.
        if (!failed.has(x.s.anilistId!) && x.s.progress === x.progress && x.s.status === x.status && x.s.score === x.score) x.s.dirty = false;
      }
      log(`sync: sent ${dirty.length - failed.size} changes to AniList${failed.size ? `, ${failed.size} refused` : ''}`);
      for (const [id, why] of failed) log(`sync: AniList refused the change to media ${id}: ${why}`);
      if (failed.size) lastError = `AniList refused ${failed.size} of ${dirty.length} changes; see the log in Settings.`;
    }
    saveCfg();
    st.save();
    void fetchImages();
  } finally {
    syncing = false;
    setBusy(undefined);
  }
  if (syncAgain) void sync().catch(report);
}

/** Run `fn` over the items, `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// ---------- detection from browser history / bookmarks ----------

/** Chrome stores visit times as microseconds since 1601. Returns Unix ms, or undefined for "no time". */
function chromeTimeToMs(t?: number): number | undefined {
  const ms = t ? Math.round(t / 1000 - 11644473600000) : 0;
  return ms > 1_000_000_000_000 && ms < Date.now() + 86_400_000 ? ms : undefined;
}

function applyDetected(s: Series, chapter: number, url: string, at?: number) {
  const st = need();
  // Re-reads and catching up count as reading too, so the date moves even when the chapter doesn't.
  if (at && at > (s.lastReadAt ?? 0)) s.lastReadAt = at;
  // Read again on a link that works: it is alive again.
  const deadHosts = new Set((s.deadLinks ?? []).map(hostOf));
  if (s.linkDead && at && at > (s.deadAt ?? 0) && !deadHosts.has(hostOf(url))) {
    delete s.linkDead;
    s.lastUrl = url;
    s.updatedAt = Date.now();
    log(`dead links: "${displayTitle(s)}" is being read again, at ${hostOf(url)}`);
  }
  // Old visits on the dead link change nothing: the series stays as you left it.
  if (s.linkDead) return;
  if (chapter > s.progress) {
    st.setProgress(s, chapter, 'detected', url);
    s.lastUrl = url;
    if (s.status === 'PLANNING' || s.status === 'PAUSED') st.setStatus(s, 'CURRENT', 'detected');
  } else if (!s.lastUrl && chapter === s.progress) {
    s.lastUrl = url;
  }
}

function ingest(visits: Visit[]) {
  const st = need();
  // Pages you opened (history, open tabs) are proof of reading; bookmarks are only a hint.
  const proven = new Map<string, PendingMatch>();
  const marks = new Map<string, PendingMatch>();
  const readAt = new Map<string, number>();
  for (const v of visits) {
    let host = '';
    try {
      host = normalizeDomain(new URL(v.url).hostname);
    } catch {
      continue;
    }
    const override = Object.entries(st.lib.settings.siteOverrides).find(([d]) => host === d || host.endsWith('.' + d))?.[1] ?? knownSite(host)?.pattern;
    const p = parseChapterUrl(v.url, v.title, override) ?? (v.kind === 'bookmark' ? parseSeriesUrl(v.url, v.title) : null);
    if (!p) continue;
    const key = `${p.domain}/${p.slug}`;
    const at = v.kind === 'bookmark' ? undefined : chromeTimeToMs(v.time);
    if (at && at > (readAt.get(key) ?? 0)) readAt.set(key, at);
    if (at && p.chapter > 0) readingLog().add(key, p.chapter, at);
    const into = v.kind === 'bookmark' ? marks : proven;
    const cur = into.get(key);
    if (!cur || p.chapter > cur.chapter) into.set(key, { key, ...p, url: v.url });
  }
  for (const key of new Set([...proven.keys(), ...marks.keys()])) {
    if (st.lib.ignored.includes(key)) continue;
    const read = proven.get(key);
    const m = read ?? marks.get(key)!;
    const source = read ? 'history' : 'bookmark';
    let s = st.lib.siteMappings[key] ? st.get(st.lib.siteMappings[key]) : undefined;
    if (!s) {
      s = st.lib.series.find((x) => {
        const r = x.readAt?.toLowerCase();
        return !!r && r.includes(m.domain) && new RegExp(`/${m.slug}(?:[/?#]|$)`).test(r);
      });
      if (s) st.lib.siteMappings[key] = s.id;
    }
    if (s) {
      if (read) {
        if (s.origin) {
          delete s.origin; // seen being read: it graduates out of Bookmarks
          s.dirty = true;
        }
        applyDetected(s, read.chapter, read.url, readAt.get(key));
      } else if (s.origin === 'bookmark') {
        applyDetected(s, m.chapter, m.url);
      }
      continue;
    }
    const pend = st.lib.pending.find((x) => x.key === key);
    const seen = readAt.get(key);
    if (pend && seen && seen > (pend.lastReadAt ?? 0)) pend.lastReadAt = seen;
    if (!pend) st.lib.pending.push({ ...m, source, lastReadAt: seen });
    else if (source === 'history' && pend.source === 'bookmark') Object.assign(pend, m, { source });
    else if ((pend.source ?? 'history') === source && m.chapter > pend.chapter) Object.assign(pend, m, { source });
  }
  return new Set([...proven.keys(), ...marks.keys()]).size;
}

const BOOKMARKS_VERSION = 2;
const stamp = (file: string) => {
  try {
    const s = fs.statSync(file);
    return `${s.size}:${Math.round(s.mtimeMs)}`;
  } catch {
    return 'none';
  }
};
const FULL_CHECK_MS = 30 * 60 * 1000;

/** Changes whenever the browser saves news from your other devices (their open tabs, when they were last online). */
const syncStamp = (historyPath: string) => {
  const dir = path.join(path.dirname(historyPath), 'Sync Data', 'LevelDB');
  try {
    let size = 0;
    let newest = 0;
    for (const f of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, f));
      size += st.size;
      newest = Math.max(newest, st.mtimeMs);
    }
    return `${size}:${Math.round(newest)}`;
  } catch {
    return 'none';
  }
};

/**
 * Read new reading from the browser. `quiet` is the background check: it does nothing at all
 * unless the browser's history or bookmarks file has changed (or half an hour has passed, for
 * tabs open on other devices), so an idle PC costs two file-size lookups.
 */
async function scan(full = false, quiet = false) {
  const st = need();
  if (!cfg.historyPath) throw new Error('Pick a browser history source in Settings first.');
  const domains = st.lib.settings.trackedSites;
  if (!domains.length) throw new Error('Add at least one tracked site in Settings first.');
  if (scanning) return;
  const rlog = readingLog();
  const extras = (cfg.extraSources ?? []).filter((x) => x.path !== cfg.historyPath && fs.existsSync(x.path));
  const historyStamp = [cfg.historyPath, ...extras.map((x) => x.path), ...(cfg.inboxPath ? [cfg.inboxPath] : [])].map(stamp).join('|') + '|' + syncStamp(cfg.historyPath);
  const bookmarksStamp = `${BOOKMARKS_VERSION}:${[cfg.historyPath, ...extras.filter((x) => !isFirefox(x.path)).map((x) => x.path)].map((p) => stamp(bookmarksFile(p))).join('|')}`;
  const firstLog = !rlog.data.backfilled;
  if (quiet && !firstLog && historyStamp === cfg.historyStamp && bookmarksStamp === cfg.bookmarksStamp && Date.now() - (cfg.lastScan ?? 0) < FULL_CHECK_MS) return;
  scanning = true;
  if (!quiet) setBusy(full ? 'Importing history and bookmarks…' : 'Checking browser history…');
  const scanStart = Date.now();
  const waiting = new Set(st.lib.pending.map((p) => p.key));
  try {
    // The reading log wants every visit the browser still remembers, once.
    const afterId = full || firstLog ? 0 : cfg.lastVisitId ?? 0;
    const visits = await readVisits(cfg.historyPath, domains, afterId);
    cfg.lastVisitId = visits.reduce((m, v) => Math.max(m, v.id ?? 0), afterId);
    // Beta: other browsers on this PC. One that can't be read is reported and skipped.
    for (const x of extras) {
      try {
        const from = full || firstLog ? 0 : x.lastVisitId ?? 0;
        const more = await readVisits(x.path, domains, from);
        x.lastVisitId = more.reduce((m, v) => Math.max(m, v.id ?? 0), from);
        visits.push(...more);
        if (more.length) log(`scan: ${more.length} tracked pages from ${isFirefox(x.path) ? 'Firefox' : 'another browser'}`);
      } catch (err) {
        report(`Could not read an extra browser's history: ${(err as Error).message}`);
      }
    }
    // Beta: links other apps dropped into the inbox file (Safari on a phone, through a Shortcut).
    if (cfg.inboxPath) {
      try {
        const box = readInbox(cfg.inboxPath, full ? 0 : cfg.inboxOffset ?? 0);
        cfg.inboxOffset = box.offset;
        visits.push(...box.visits);
        if (box.visits.length) log(`scan: ${box.visits.length} links from the inbox file`);
      } catch (err) {
        report(`Could not read the inbox file: ${(err as Error).message}`);
      }
    }
    visits.sort((a, b) => a.time - b.time); // oldest first, so each chapter is logged on the day it was first read
    if (afterId === 0 || bookmarksStamp !== cfg.bookmarksStamp) {
      const marks = readBookmarks(cfg.historyPath, [...domains, ...OLD_SITES]);
      for (const x of extras) if (!isFirefox(x.path)) marks.push(...readBookmarks(x.path, [...domains, ...OLD_SITES]));
      visits.push(...marks);
      log(`bookmarks: ${marks.length} read from the browser (tracked sites, closed sites, and reading folders)`);
    }
    cfg.historyStamp = historyStamp;
    cfg.bookmarksStamp = bookmarksStamp;
    // Tabs open on your other devices: the freshest signal, and the only one for sites
    // that change chapter without loading a new page.
    try {
      const snap = await readSyncData(cfg.historyPath, domains);
      devices = snap.devices;
      devicesRead = true;
      visits.push(...snap.visits);
    } catch (err) {
      report(`Could not read synced devices: ${(err as Error).message}`);
    }
    ingest(visits);
    rlog.markBackfilled();
    rlog.save();
    if (full || visits.length) log(`scan${full ? ' (full import)' : ''}: ${visits.length} tracked pages read in ${Date.now() - scanStart} ms, ${st.lib.pending.length} waiting for a match`);
    cfg.lastScan = Date.now();
    saveCfg();
    st.save();
  } finally {
    scanning = false;
    if (!quiet) setBusy(undefined);
    else push();
  }
  // Anything newly found gets its cover and details straight away.
  if (st.lib.pending.some((p) => !waiting.has(p.key))) void autoMatch().catch(report);
}

function resolvePending(key: string, action: PendingAction) {
  const st = need();
  const p = st.lib.pending.find((x) => x.key === key);
  if (!p) return;
  st.lib.pending = st.lib.pending.filter((x) => x.key !== key);
  if (action.type === 'ignore') {
    st.lib.ignored.push(key);
    return;
  }
  let s: Series | undefined;
  const isNew = action.type === 'local' || (action.type === 'anilist' && !st.byAnilist(action.media.anilistId ?? -1));
  if (action.type === 'existing') s = st.get(action.seriesId);
  else if (action.type === 'anilist') s = st.add(action.media, { progress: 0 }, 'detected');
  else s = st.add({ titles: { english: action.title?.trim() || p.titleGuess } }, { progress: 0 }, 'detected');
  if (!s) return;
  st.lib.siteMappings[key] = s.id;
  if (isNew && p.source === 'bookmark') s.origin = 'bookmark';
  else if (p.source !== 'bookmark' && s.origin) delete s.origin;
  applyDetected(s, p.chapter, p.url, p.lastReadAt);
  return s;
}

/** One thing to look up: a detected series waiting for a match, or a library entry still missing its details. */
interface Job {
  label: string;
  variants: string[];
  chapter: number;
  allowNovel: boolean;
  pending?: PendingMatch;
  series?: Series;
  done?: boolean;
}

const namesOf = (m: SeriesMeta & { siteTitle?: string }) => [m.siteTitle, m.titles.english, m.titles.romaji, m.titles.native, ...(m.altTitles ?? [])];

/**
 * Match everything waiting in Review, and retry library entries that have no details yet.
 * Sources in order: the library itself, AniList, MangaDex. What no source knows is kept as a
 * site-only entry so nothing stays stuck.
 */
async function autoMatch() {
  const st = need();
  if (matching) return;
  matching = true;
  cancelMatching = false;
  const token = getToken();
  try {
    const started = Date.now();
    const jobs: Job[] = [
      ...st.lib.pending.map((p) => ({
        label: p.titleGuess, variants: titleVariants(p.titleGuess, nameSlug(p.domain, p.slug)), chapter: p.chapter,
        allowNovel: saysNovel(p.titleGuess, p.slug) || isNovelSite(p.domain), pending: p,
      })),
      ...st.lib.series.filter((x) => x.needsDetails).map((x) => ({
        label: displayTitle(x),
        variants: [...new Set([
          ...titleVariants(displayTitle(x).replace(/\s+Novel$/i, ''), ''),
          // The links it was read at name it too, often better than the name it was saved under.
          ...Object.entries(st.lib.siteMappings).filter(([, v]) => v === x.id).flatMap(([k]) => {
            const { domain, slug } = splitKey(k);
            return titleVariants(slugTitle(nameSlug(domain, slug)), nameSlug(domain, slug));
          }),
          ...(x.altTitles ?? []),
        ])].slice(0, 6),
        chapter: x.progress, allowNovel: isNovel(x), series: x,
      })),
    ];
    const open = () => jobs.filter((j) => !j.done);
    const tally = { library: 0, anilist: 0, mangadex: 0, mangaupdates: 0, site: 0 };
    let failed = false;
    log(`match: started, ${jobs.length} to look up`);

    const inLibrary = (j: Job) => {
      const wanted = new Set(j.variants.map(norm));
      return st.lib.series.find((x) => x !== j.series && !x.needsDetails && (x.format === 'NOVEL') === j.allowNovel && namesOf(x).some((t) => t && wanted.has(norm(t))));
    };
    const linkExisting = (j: Job, existing: Series, via: string) => {
      if (j.pending) resolvePending(j.pending.key, { type: 'existing', seriesId: existing.id });
      else if (j.series) {
        // The entry without details turns out to be one already in the library: fold it in.
        for (const [k, v] of Object.entries(st.lib.siteMappings)) if (v === j.series.id) st.lib.siteMappings[k] = existing.id;
        if (j.series.progress > existing.progress) st.setProgress(existing, j.series.progress, 'detected', j.series.lastUrl);
        if ((j.series.lastReadAt ?? 0) > (existing.lastReadAt ?? 0)) existing.lastReadAt = j.series.lastReadAt;
        st.remove(j.series.id);
      }
      j.done = true;
      log(`match: "${j.label}" -> "${displayTitle(existing)}" (${via})`);
    };
    const apply = (j: Job, meta: SeriesMeta, via: 'anilist' | 'mangadex' | 'mangaupdates', score: number, matchedName: string) => {
      const existing = st.lib.series.find((x) => x !== j.series &&
        ((meta.anilistId && x.anilistId === meta.anilistId) || (meta.mangadexId && x.mangadexId === meta.mangadexId) ||
          // A MangaUpdates id on an AniList entry was looked up by name for the chapter count, so
          // also ask that the names agree before treating the two as one.
          (meta.mangaupdatesId && x.mangaupdatesId === meta.mangaupdatesId &&
            (x.source === 'mangaupdates' || namesOf(x).some((a) => a && namesOf(meta).some((b) => b && similarity(a, b) >= ACCEPT))))));
      if (existing) return linkExisting(j, existing, `already in library, via ${via}`);
      const target = j.pending ? resolvePending(j.pending.key, { type: 'anilist', media: meta }) : j.series;
      if (target) target.siteTitle = j.variants[0];
      if (j.series) {
        Object.assign(j.series, meta);
        delete j.series.needsDetails;
        j.series.updatedAt = Date.now();
        j.series.dirty = true;
      }
      j.done = true;
      tally[via]++;
      log(`match: "${j.label}" -> "${displayTitle(meta)}" (${via}, ${score.toFixed(2)}, on the name "${matchedName}")`);
    };
    const progress = (what: string) => setBusy(`Matching — ${what} (${jobs.length - open().length}/${jobs.length} done)`);

    // 1. Already in the library under one of its names.
    for (const j of open()) {
      const existing = inLibrary(j);
      if (existing) {
        linkExisting(j, existing, 'already in library');
        tally.library++;
      }
    }

    // 2. AniList: first the best name for everyone, then the other names for whoever is left.
    const hitsFor = new Map<Job, al.SearchHit[]>();
    const askAniList = async (asks: { job: Job; title: string }[]) => {
      for (let i = 0; i < asks.length && !cancelMatching && !failed; i += al.SEARCH_BATCH) {
        const batch = asks.slice(i, i + al.SEARCH_BATCH).filter((a) => !a.job.done);
        if (!batch.length) continue;
        progress('AniList');
        try {
          const results = await al.searchMany(batch.map((a) => a.title), token);
          batch.forEach((a, n) => {
            const seen = hitsFor.get(a.job) ?? [];
            for (const h of results[n]) if (!seen.some((x) => x.anilistId === h.anilistId)) seen.push(h);
            hitsFor.set(a.job, seen);
          });
          for (const j of new Set(batch.map((a) => a.job))) {
            if (j.done) continue;
            const existing = inLibrary(j); // an earlier match in this run may have added it
            if (existing) {
              linkExisting(j, existing, 'already in library');
              tally.library++;
              continue;
            }
            const hits = hitsFor.get(j)!;
            const best = bestMatch(j.variants, hits.map((h) => ({ names: [h.titles.english, h.titles.romaji, h.titles.native, ...h.synonyms], primary: 3, totalChapters: h.totalChapters, format: h.format })), j.chapter, j.allowNovel);
            if (best) {
              const { synonyms: _s, ...media } = hits[best.index];
              apply(j, media, 'anilist', best.score, best.name);
            }
          }
        } catch (err) {
          failed = true;
          lastError = String((err as Error).message ?? err);
          log(`match: AniList stopped on error: ${lastError}`);
        }
        st.save();
        push();
        void fetchImages(); // covers download alongside, from a different server than the search
      }
    };
    await askAniList(open().map((job) => ({ job, title: job.variants[0] })));
    await askAniList(open().flatMap((job) => job.variants.slice(1).map((title) => ({ job, title }))));

    // 3. MangaDex: knows many series AniList doesn't, lists far more alternative names, and often
    //    points back at the AniList entry.
    if (st.lib.settings.useMangadex !== false && !failed) {
      const viaDex: { job: Job; hit: dex.DexHit; score: number; name: string }[] = [];
      // MangaDex lists comics only. Three lookups at a time stays inside its five-a-second allowance.
      await pool(open().filter((j) => !j.allowNovel), 3, async (j) => {
        if (cancelMatching || failed) return;
        progress('MangaDex');
        try {
          for (const title of j.variants.slice(0, 3)) {
            const hits = await dex.search(title);
            const best = bestMatch(j.variants, hits.map((h) => ({ names: h.names, primary: 1, totalChapters: h.meta.totalChapters, format: undefined })), j.chapter, false);
            if (best) {
              viaDex.push({ job: j, hit: hits[best.index], score: best.score, name: best.name });
              break;
            }
          }
        } catch (err) {
          failed = true;
          lastError = String((err as Error).message ?? err);
          log(`match: MangaDex stopped on error: ${lastError}`);
        }
      });
      // Prefer the AniList entry MangaDex points at; fall back to MangaDex's own details.
      let linked = new Map<number, al.SearchHit>();
      const ids = [...new Set(viaDex.map((v) => v.hit.anilistId).filter((id): id is number => !!id))];
      if (ids.length) {
        try {
          linked = await al.byIds(ids, token);
        } catch (err) {
          log(`match: could not load AniList entries linked from MangaDex: ${(err as Error).message}`);
        }
      }
      for (const v of viaDex) {
        const hit = v.hit.anilistId ? linked.get(v.hit.anilistId) : undefined;
        if (hit && plausibleChapters(hit.totalChapters, v.job.chapter) && hit.format !== 'NOVEL') {
          const { synonyms: _s, ...media } = hit;
          // Keep MangaDex's names too: they are what matched the site's name.
          media.altTitles = [...new Set([...(media.altTitles ?? []), ...v.hit.names])].slice(0, 40);
          apply(v.job, media, 'anilist', v.score, v.name);
        } else {
          // MangaDex often files the romanised name as the main title; show the name that matched yours.
          const meta = { ...v.hit.meta, titles: { ...v.hit.meta.titles } };
          if (v.score >= 0.98 && meta.titles.english && norm(meta.titles.english) !== norm(v.name)) {
            meta.titles.romaji ??= meta.titles.english;
            meta.titles.english = v.name;
          }
          apply(v.job, meta, 'mangadex', v.score, v.name);
        }
      }
      st.save();
      push();
    }

    // 3b. MangaUpdates: the one source here that lists novels, and a last chance for comics.
    if (st.lib.settings.useMangaUpdates !== false && !failed) {
      await pool(open(), 4, async (j) => {
        if (cancelMatching || failed) return;
        progress('MangaUpdates');
        try {
          for (const title of j.variants.slice(0, 2)) {
            const hits = (await mu.search(title)).filter((h) => h.novel === j.allowNovel);
            const best = bestMatch(j.variants, hits.map((h) => ({ names: h.names, primary: 1, format: h.novel ? 'NOVEL' : undefined })), 0, j.allowNovel);
            if (!best) continue;
            const d = await mu.detail(hits[best.index].id);
            if (j.done) return;
            apply(j, d.meta, 'mangaupdates', best.score, best.name);
            if (j.series) j.series.latestCheckedAt = Date.now();
            break;
          }
        } catch (err) {
          failed = true;
          lastError = String((err as Error).message ?? err);
          log(`match: MangaUpdates stopped on error: ${lastError}`);
        }
      });
      st.save();
      push();
    }

    // 4. No source knows it: keep it anyway with the site's own name, to be retried on later runs.
    if (!failed && !cancelMatching) {
      for (const j of open()) {
        if (!j.pending) continue; // a library entry that still has no details just stays as it is
        const existing = inLibrary(j);
        if (existing) {
          linkExisting(j, existing, 'already in library');
          tally.library++;
          continue;
        }
        // A novel keeps "Novel" in its name so it can't be mistaken for the comic of the same title.
        const name = j.allowNovel ? straighten(j.label) : j.variants[0];
        const created = resolvePending(j.pending.key, { type: 'local', title: name });
        if (created) {
          created.source = 'site';
          created.needsDetails = true;
          created.altTitles = j.variants.slice(1);
          created.siteTitle = name;
          if (j.allowNovel) created.format = 'NOVEL';
          if (!created.readAt) created.readAt = j.pending.url;
        }
        j.done = true;
        tally.site++;
        log(`match: "${j.label}" -> kept as "${name}" (site only, no source has it)`);
      }
    }
    st.save();
    log(`match: finished in ${((Date.now() - started) / 1000).toFixed(1)} s — ${tally.library} already in library, ${tally.anilist} AniList, ${tally.mangadex} MangaDex, ${tally.mangaupdates} MangaUpdates, ${tally.site} site only, ${open().length} left${cancelMatching ? " (stopped by you)" : ""}`);
    setBusy('Downloading covers…');
    await fetchImages();
  } finally {
    matching = false;
    setBusy(undefined);
  }
  void refreshChapters().catch(report);
  void sync().catch(report); // newly matched series and raised chapters go to AniList now, not at the next hourly check
}

// ---------- recommendations ----------

let recs: { dir: string; file?: RecFile } | undefined;
const recPath = (dir: string) => path.join(dir, 'recommendations.json');
/** The saved candidates (recommendations.json in the library folder), read once per library. */
function loadRecs(): RecFile | undefined {
  if (!store) return undefined;
  if (recs?.dir !== store.dir) {
    recs = { dir: store.dir };
    try {
      recs.file = JSON.parse(fs.readFileSync(recPath(store.dir), 'utf8')) as RecFile;
    } catch {
      /* not fetched yet */
    }
  }
  return recs.file;
}

let recommending = false;
/** Ask AniList what its community recommends for the series you like, and save the answers for offline scoring. */
async function fetchRecommendations() {
  const st = need();
  if (recommending) return;
  recommending = true;
  const started = Date.now();
  try {
    const ids = st.lib.series.filter((s) => s.anilistId && weight(s) !== 0).map((s) => s.anilistId!);
    if (!ids.length) throw new Error('Recommendations need at least one series matched to AniList that you have read.');
    setBusy(`Finding recommendations (0/${ids.length})`);
    const links = await al.recommendationsFor(ids, getToken(), (done) => setBusy(`Finding recommendations (${done}/${ids.length})`));
    const byId = new Map<number, RecFile['candidates'][number]>();
    for (const l of links) {
      const id = l.media.anilistId!;
      const { synonyms: _s, ...meta } = l.media;
      const c = byId.get(id) ?? { meta, links: [] };
      c.links.push({ from: l.from, rating: l.rating });
      byId.set(id, c);
    }
    const file: RecFile = { fetchedAt: Date.now(), sources: ids, candidates: [...byId.values()] };
    fs.writeFileSync(recPath(st.dir), JSON.stringify(file));
    recs = { dir: st.dir, file };
    log(`recommendations: ${file.candidates.length} candidates from ${ids.length} series in ${((Date.now() - started) / 1000).toFixed(0)} s`);
  } finally {
    recommending = false;
    setBusy(undefined);
  }
}

// ---------- released-chapter counts ----------

let refreshing = false;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECHECK_MS = 7 * DAY_MS;

/**
 * AniList only gives a chapter count once a series has ended. For the rest, look up how many
 * chapters are out on MangaUpdates, four series at a time, and look again a week later.
 */
async function refreshChapters(force = false) {
  const st = need();
  if (refreshing || st.lib.settings.useMangaUpdates === false) return;
  // Series you are reading right now are looked at daily so "new chapters" stays current; the rest weekly.
  const every = (s: Series) => ((s.status === 'CURRENT' || s.status === 'REPEATING') && !s.origin && s.lastReadAt && Date.now() - s.lastReadAt < 45 * DAY_MS ? DAY_MS : RECHECK_MS);
  const due = st.lib.series.filter((s) => !s.totalChapters && !s.linkDead && (force || !s.latestCheckedAt || Date.now() - s.latestCheckedAt > every(s)));
  if (!due.length) return;
  refreshing = true;
  const started = Date.now();
  let found = 0;
  let done = 0;
  const note = () => {
    if (!busy || busy.startsWith('Checking chapter counts')) setBusy(`Checking chapter counts (${done}/${due.length})`);
  };
  let next = 0;
  let stop = false;
  const worker = async () => {
    while (next < due.length && !stop) {
      const s = due[next++];
      if (!st.lib.series.includes(s)) continue;
      note();
      const novel = isNovel(s);
      const names = [...new Set(namesOf(s).filter((n): n is string => !!n))];
      let id = s.mangaupdatesId;
      for (const q of [...new Set([displayTitle(s), s.siteTitle, s.titles.romaji].filter((n): n is string => !!n))].slice(0, 2)) {
        if (id) break;
        const hits = (await mu.search(q.replace(/\s+Novel$/i, ''))).filter((h) => h.novel === novel);
        const best = bestMatch(names, hits.map((h) => ({ names: h.names, primary: 1, format: h.novel ? 'NOVEL' : undefined })), 0, novel);
        if (best) id = hits[best.index].id;
      }
      if (id) {
        const d = await mu.detail(id);
        s.mangaupdatesId = id;
        if (d.latestChapter) {
          s.latestChapter = d.latestChapter;
          found++;
        }
      } else {
        log(`chapters: "${displayTitle(s)}" not found on MangaUpdates`);
      }
      s.latestCheckedAt = Date.now();
      if (++done % 10 === 0) {
        st.save();
        push();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: 6 }, () => worker().catch((err) => {
      stop = true;
      log(`chapters: stopped on error: ${(err as Error).message}`);
    })));
  } finally {
    refreshing = false;
    st.save();
    if (busy?.startsWith('Checking chapter counts')) setBusy(undefined);
    else push();
    log(`chapters: looked up ${done} of ${due.length} series in ${((Date.now() - started) / 1000).toFixed(0)} s, ${found} have a released-chapter count`);
  }
}

/**
 * Earlier versions sometimes matched a comic to the AniList entry of the novel it's based on.
 * A series filed as a novel but read on a comics site (and not labelled a novel there) is
 * moved to the comic's entry.
 */
async function fixNovelMismatches() {
  const st = need();
  const wrong = st.lib.series.filter((s) => {
    if (!isNovel(s) || !s.anilistId) return false;
    const keys = Object.entries(st.lib.siteMappings).filter(([, id]) => id === s.id).map(([k]) => k);
    return keys.length > 0 && keys.every((k) => {
      const [domain, slug] = [k.slice(0, k.indexOf('/')), k.slice(k.indexOf('/') + 1)];
      return !isNovelSite(domain) && !/(?:^|-)novel$/.test(slug);
    });
  });
  if (!wrong.length) return;
  for (let i = 0; i < wrong.length; i += al.SEARCH_BATCH) {
    const batch = wrong.slice(i, i + al.SEARCH_BATCH);
    const results = await al.searchMany(batch.map((s) => s.titles.romaji ?? displayTitle(s)), getToken());
    batch.forEach((s, n) => {
      const names = namesOf(s).filter((t): t is string => !!t);
      const hits = results[n];
      const best = bestMatch(names, hits.map((h) => ({ names: [h.titles.english, h.titles.romaji, h.titles.native, ...h.synonyms], primary: 3, totalChapters: h.totalChapters, format: h.format })), s.progress, false);
      if (!best) {
        log(`novels: "${displayTitle(s)}" is filed as a novel but read on a comics site; no comic entry found on AniList`);
        return;
      }
      const { synonyms: _s, ...media } = hits[best.index];
      if (st.byAnilist(media.anilistId ?? -1)) return;
      log(`novels: "${displayTitle(s)}" moved from the novel's entry to the comic's (${media.format ?? 'comic'})`);
      Object.assign(s, { totalChapters: undefined, totalVolumes: undefined, bannerUrl: undefined }, media);
      s.cover = undefined;
      s.banner = undefined;
      s.latestChapter = undefined;
      s.mangaupdatesId = undefined;
      s.latestCheckedAt = undefined;
      s.updatedAt = Date.now();
      s.dirty = true;
    });
  }
  st.save();
  push();
}

/** Add the built-in reading sites to the tracked list once, and re-read history so past reading on them is picked up. */
const SITES_VERSION = 1;
// ---------- closed sites ----------

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const baseDomain = (h: string) => h.split('.').slice(-2).join('.');
const splitKey = (k: string) => ({ domain: k.slice(0, k.indexOf('/')), slug: k.slice(k.indexOf('/') + 1) });

/** Ask a site for a page. No status = it could not be reached at all. */
async function probe(url: string, ms = 10000): Promise<{ status?: number; host?: string; path?: string }> {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
    void r.body?.cancel();
    const u = new URL(r.url);
    return { status: r.status, host: u.hostname.toLowerCase().replace(/^www\./, ''), path: u.pathname.toLowerCase() };
  } catch {
    return {};
  }
}

/**
 * Once a day, see which of the sites your links point at are still there. A site counts as gone when it
 * is on the built-in closed list, can't be reached, or sends you to a different or parked domain.
 * A site you read on in the last two weeks is never marked, whatever the check says.
 */
async function checkSites(force = false) {
  const st = need();
  if (!force && cfg.sitesCheckedAt && Date.now() - cfg.sitesCheckedAt < DAY_MS) return;
  const hosts = new Set<string>();
  const recent = new Set<string>();
  for (const s of st.lib.series) {
    if (s.linkDead) continue; // you already said these links are dead
    for (const u of [s.lastUrl, s.readAt]) {
      const h = hostOf(u);
      if (!h) continue;
      hosts.add(h);
      if (u === s.lastUrl && s.lastReadAt && Date.now() - s.lastReadAt < 14 * DAY_MS) recent.add(h);
    }
  }
  // Offline, every site looks closed: only judge them when the internet is there.
  if ((await probe('https://api.mangadex.org/ping')).status === undefined) return;
  const dead: string[] = [];
  await pool([...hosts], 8, async (h) => {
    if (recent.has(h)) return;
    if (OLD_SITES.some((d) => h === d || h.endsWith('.' + d))) {
      dead.push(h);
      return;
    }
    let r = await probe(`https://${h}/`);
    if (r.status === undefined) r = await probe(`https://${h}/`);
    if (r.status === undefined || /^ww\d+\./.test(r.host!)) {
      dead.push(h);
    } else if (baseDomain(r.host!) !== baseDomain(h)) {
      // Moved to a new address: fine if an old chapter link is carried over, gone if it lands on the front page.
      const sample = st.lib.series.find((s) => hostOf(s.lastUrl) === h)?.lastUrl;
      const moved = sample ? await probe(sample) : {};
      if (moved.status !== 200 || (moved.path ?? '/').length < 2) dead.push(h);
    }
  });
  cfg.deadSites = dead.sort();
  cfg.sitesCheckedAt = Date.now();
  saveCfg();
  log(`sites: ${hosts.size} checked, ${dead.length} closed or moved`);
  push();
}

/**
 * Other places to read a series: sites you already read on (the link is built the way that site
 * builds its links, and checked where the site allows it), MangaDex, then web searches.
 */
async function findElsewhere(id: string): Promise<SiteOption[]> {
  const st = need();
  const s = st.get(id);
  if (!s) return [];
  const dead = cfg.deadSites ?? [];
  const title = displayTitle(s);
  const known = s.totalChapters ?? s.latestChapter;
  // The next chapter, or the last one when you're caught up.
  const chapter = Math.floor(s.progress) + (known && known <= s.progress ? 0 : 1);
  const current = hostOf(s.lastUrl);
  const mine = Object.entries(st.lib.siteMappings).filter(([, v]) => v === id).map(([k]) => splitKey(k));

  // Sites you read on that are still up, most recently used first, each with how it builds links.
  const sites = new Map<string, { at: number; tpl: SiteTemplate }>();
  for (const [k, v] of Object.entries(st.lib.siteMappings)) {
    const o = st.get(v);
    const { domain, slug } = splitKey(k);
    const h = hostOf(o?.lastUrl);
    if (!o?.lastUrl || o.origin || !h || !(h === domain || h.endsWith('.' + domain)) || onDeadSite(o.lastUrl, dead)) continue;
    if (domain === current || isNovelSite(domain) !== isNovel(s)) continue;
    const tpl = siteTemplate(o.lastUrl, slug);
    if (!tpl || (!tpl.chapter && !tpl.series)) continue;
    const cur = sites.get(domain);
    sites.set(domain, { at: Math.max(cur?.at ?? 0, o.lastReadAt ?? 0), tpl: cur?.tpl.chapter ? cur.tpl : tpl });
  }
  const ranked = [...sites.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 5);

  const slugs = [...new Set([title, s.titles.english, s.siteTitle, s.titles.romaji].filter((t): t is string => !!t).map(slugFor).filter((x) => x.length > 1))].slice(0, 3);
  const out: SiteOption[] = [];
  await Promise.all(ranked.map(async ([domain, { tpl }]) => {
    const link = (slug: string) => fill(tpl.chapter ?? tpl.series!, slug, chapter);
    const what = tpl.chapter ? `chapter ${chapter}` : 'the series page';
    const had = mine.find((m) => m.domain === domain);
    if (had) {
      out.push({ site: domain, url: link(had.slug), kind: 'found', note: `You have read it here before. Opens ${what}.` });
      return;
    }
    let unsure: string | undefined;
    for (const slug of slugs) {
      // mangahub.io turns away anything that isn't a browser, but its cover server says whether it has the series.
      const r = domain === 'mangahub.io'
        ? await probe(`https://thumb.mghcdn.com/mn/${slug}.jpg`)
        : await probe(fill(tpl.series ?? tpl.chapter!, slug, chapter));
      const there = r.status === 200 && (domain === 'mangahub.io' || (baseDomain(r.host!) === baseDomain(domain) && r.path!.includes(slug)));
      if (there) {
        out.push({ site: domain, url: link(slug), kind: 'found', note: `The series is on this site. Opens ${what}.` });
        return;
      }
      if (r.status !== 404 && r.status !== 410 && r.status !== 200) unsure ??= slug;
    }
    if (unsure) out.push({ site: domain, url: link(unsure), kind: 'guess', note: `The usual link for this site; it could not be checked. Opens ${what}.` });
  }));

  if (st.lib.settings.useMangadex !== false && !isNovel(s)) {
    try {
      const names = new Set(namesOf(s).filter((n): n is string => !!n).map(norm));
      const dexId = s.mangadexId ?? (await dex.search(title)).find((h) => h.names.some((n) => names.has(norm(n))))?.meta.mangadexId;
      if (dexId) {
        const ch = await dex.chapterLink(dexId, chapter);
        out.push({
          site: 'mangadex.org',
          url: ch ?? `https://mangadex.org/title/${dexId}`,
          kind: 'found',
          note: ch ? `The series is on MangaDex. Opens chapter ${chapter}.` : `The series is listed on MangaDex, but chapter ${chapter} is not there in English. Opens the series page.`,
        });
      }
    } catch {
      /* MangaDex unreachable: the other options still stand */
    }
  }

  for (const [domain] of ranked.slice(0, 3)) {
    if (out.some((o) => o.site === domain && o.kind === 'found')) continue;
    out.push({ site: domain, url: searchUrl(title, chapter, domain), kind: 'search', note: `A Google search for chapter ${chapter} on ${domain} only.` });
  }
  out.push({ site: 'Google', url: searchUrl(title, chapter), kind: 'search', note: `A Google search for "${title}" chapter ${chapter}, on any site.` });
  const order = { found: 0, guess: 1, search: 2 };
  log(`find: ${out.filter((o) => o.kind === 'found').length} found, ${out.filter((o) => o.kind === 'guess').length} unchecked for one series`);
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

// ---------- backup ----------

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Everything in one object. The AniList login and this PC's browser settings are left out on purpose. */
function makeBackup(): Backup {
  const st = need();
  return {
    app: 'manga-tracker-backup',
    version: 1,
    savedAt: new Date().toISOString(),
    library: st.lib,
    readingLog: readJson(path.join(st.dir, 'reading-log.json')),
    history: fs.existsSync(st.historyFile) ? fs.readFileSync(st.historyFile, 'utf8') : undefined,
    recommendations: readJson(recPath(st.dir)),
  };
}

/** Replace the library with a backup. What was there is kept in backups/ first. */
function restoreBackup(b: Backup) {
  const st = need();
  const lib = b?.library;
  if (b?.app !== 'manga-tracker-backup' || !lib || lib.schemaVersion !== 1 || !Array.isArray(lib.series) || typeof lib.siteMappings !== 'object'
    || !lib.series.every((s) => s && typeof s.id === 'string' && typeof s.titles === 'object' && typeof s.progress === 'number')) {
    throw new Error('That file is not a Manga Tracker backup.');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const keep = path.join(st.dir, 'backups', `before-restore-${stamp}.json`);
  fs.writeFileSync(keep, JSON.stringify(makeBackup()));
  const write = (file: string, data?: string) => {
    if (data === undefined) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, data);
  };
  write(st.libFile, JSON.stringify(lib, null, 2));
  write(path.join(st.dir, 'reading-log.json'), b.readingLog ? JSON.stringify(b.readingLog) : undefined);
  write(st.historyFile, typeof b.history === 'string' ? b.history : undefined);
  write(recPath(st.dir), b.recommendations ? JSON.stringify(b.recommendations) : undefined);
  store = new Store(st.dir);
  readLog = undefined;
  store.save();
  log(`restore: ${lib.series.length} series from a backup saved ${b.savedAt}; previous library kept as ${path.basename(keep)}`);
  void fetchImages().catch(report);
  void checkSites(true).catch(report);
  return { series: lib.series.length, kept: keep };
}

function seedSites() {
  const st = need();
  const set = st.lib.settings;
  if ((set.sitesSeeded ?? 0) >= SITES_VERSION) return;
  set.sitesSeeded = SITES_VERSION;
  if (set.trackedSites.length) {
    const before = set.trackedSites.length;
    set.trackedSites = [...new Set([...set.trackedSites, ...KNOWN_SITES.map((k) => k.domain)])];
    cfg.lastVisitId = undefined;
    saveCfg();
    log(`sites: added ${set.trackedSites.length - before} known reading sites to the tracked list`);
  }
  st.save();
}

// ---------- IPC ----------

type Patch = Partial<Pick<Series, 'progress' | 'status' | 'score' | 'notes' | 'readAt' | 'titles' | 'preferredTitle'>> & { promote?: boolean };

const handlers: Record<string, (...a: any[]) => unknown> = {
  getState: () => state(),
  profiles: () => listProfiles(),
  chooseLibrary(dir: string) {
    const p = String(dir ?? '').trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(p)) throw new Error('Enter the full path of a folder, for example D:\\MangaLibrary.');
    fs.mkdirSync(p, { recursive: true });
    openLibrary(p);
  },
  updateSeries(id: string, patch: Patch) {
    const st = need();
    const s = st.get(id);
    if (!s) return;
    if (patch.progress != null && Number.isFinite(patch.progress)) {
      if (patch.progress > s.progress) {
        s.lastReadAt = Date.now();
        // A few chapters forward is reading; a big jump is a correction and stays out of the stats.
        if (patch.progress - s.progress <= 20) {
          for (let c = Math.floor(s.progress) + 1; c <= patch.progress; c++) readingLog().add(`id:${s.id}`, c, Date.now());
          readingLog().save();
        }
      }
      st.setProgress(s, Math.max(0, patch.progress), 'manual');
    }
    if (patch.status) st.setStatus(s, patch.status as Status, 'manual');
    if ('score' in patch && patch.score !== s.score) {
      s.score = patch.score || undefined;
      s.dirty = true;
      s.updatedAt = Date.now();
    }
    if ('notes' in patch) s.notes = patch.notes || undefined;
    if ('readAt' in patch) s.readAt = patch.readAt?.trim() || undefined;
    if (patch.titles) s.titles = patch.titles;
    // The name to show it under; an empty one goes back to the usual choice (the English name).
    if ('preferredTitle' in patch) s.preferredTitle = patch.preferredTitle?.trim().slice(0, 300) || undefined;
    if (patch.promote && s.origin) {
      delete s.origin;
      s.dirty = true;
      s.updatedAt = Date.now();
    }
    st.save();
    void sync().catch(report);
  },
  stats() {
    const st = need();
    const showNsfw = !!st.lib.settings.showNsfw;
    return readingLog().stats((key) => {
      const s = st.get(key.startsWith('id:') ? key.slice(3) : st.lib.siteMappings[key] ?? '');
      return s && (showNsfw || !s.adult) ? { id: s.id, title: displayTitle(s) } : undefined;
    });
  },
  setAutostart: (on: boolean) => setAutostart(!!on),
  async addSeries(meta: SeriesMeta) {
    const st = need();
    st.add(meta, { status: 'CURRENT' }, 'manual');
    st.save();
    await fetchImages();
    void sync().catch(report);
  },
  /** Fill in a site-only entry from a source result the user picked by hand. */
  async setDetails(id: string, meta: SeriesMeta) {
    const st = need();
    const s = st.get(id);
    if (!s) return;
    const twin = st.lib.series.find((x) => x !== s && meta.anilistId && x.anilistId === meta.anilistId);
    if (twin) throw new Error(`"${displayTitle(twin)}" is already in your library. Remove this entry or link its site to that one in Review.`);
    const { synonyms: _s, ...clean } = meta as SeriesMeta & { synonyms?: string[] };
    Object.assign(s, clean);
    delete s.needsDetails;
    s.updatedAt = Date.now();
    s.dirty = true;
    log(`match: "${s.siteTitle ?? displayTitle(s)}" -> "${displayTitle(meta)}" (picked by hand)`);
    st.save();
    await fetchImages();
    void sync().catch(report);
  },
  addLocal(title: string) {
    const st = need();
    if (!title.trim()) return;
    st.add({ titles: { english: title.trim() } }, { status: 'CURRENT' }, 'manual');
    st.save();
  },
  /** Fold one entry into another: the same series that ended up in the library twice. */
  mergeSeries(keepId: string, otherId: string, opts: { detailsFrom?: string; progress?: number; status?: Status } = {}) {
    const st = need();
    let keep = st.get(keepId);
    let other = st.get(otherId);
    if (!keep || !other || keep === other) return;
    if (keep.anilistId && other.anilistId && keep.anilistId !== other.anilistId) {
      throw new Error('These are two different series on AniList, so they were not merged.');
    }
    // The entry whose details (name, cover, AniList link) you chose is the one that stays;
    // with no choice made, the one that has real details.
    if (opts.detailsFrom === other.id || (!opts.detailsFrom && (keep.needsDetails || !keep.anilistId) && other.anilistId)) [keep, other] = [other, keep];
    const wanted = Number.isFinite(opts.progress) && opts.progress! >= 0 ? opts.progress! : Math.max(keep.progress, other.progress);
    const status = opts.status && ['CURRENT', 'PLANNING', 'COMPLETED', 'PAUSED', 'DROPPED', 'REPEATING'].includes(opts.status) ? opts.status : undefined;
    // "Continue reading" should point at the site that is furthest along.
    if (other.progress > keep.progress) {
      keep.lastUrl = other.lastUrl ?? keep.lastUrl;
      keep.readAt = other.readAt ?? keep.readAt;
    }
    st.setProgress(keep, wanted, 'manual');
    keep.lastUrl ??= other.lastUrl;
    keep.readAt ??= other.readAt;
    keep.lastReadAt = Math.max(keep.lastReadAt ?? 0, other.lastReadAt ?? 0) || undefined;
    keep.addedAt = Math.min(keep.addedAt, other.addedAt);
    keep.liked ??= other.liked;
    keep.score ??= other.score;
    keep.notes = [keep.notes, other.notes].filter(Boolean).join('\n') || undefined;
    keep.siteTitle ??= other.siteTitle;
    keep.latestChapter = Math.max(keep.latestChapter ?? 0, other.latestChapter ?? 0) || undefined;
    keep.altTitles = [...new Set([...(keep.altTitles ?? []), ...(other.altTitles ?? []), ...namesOf(other).filter((n): n is string => !!n)])].slice(0, 40);
    if (keep.origin && !other.origin) {
      delete keep.origin;
      keep.status = other.status;
    }
    if (status) st.setStatus(keep, status, 'manual');
    for (const [k, v] of Object.entries(st.lib.siteMappings)) if (v === other.id) st.lib.siteMappings[k] = keep.id;
    readingLog().rename(`id:${other.id}`, `id:${keep.id}`);
    readingLog().save();
    keep.updatedAt = Date.now();
    keep.dirty = true;
    log(`merge: "${displayTitle(other)}" folded into "${displayTitle(keep)}"`);
    st.remove(other.id);
    st.save();
    void sync().catch(report);
    return keep.id;
  },
  /**
   * The link no longer works: drop it but keep the series under its name, in the "Dead links" tab,
   * where it is no longer checked. `dead: false` puts it back.
   */
  setLinkDead(id: string, dead: boolean) {
    const st = need();
    const s = st.get(String(id));
    if (!s) return;
    if (dead) {
      const links = [s.lastUrl, s.readAt].filter((u): u is string => !!u);
      s.deadLinks = [...new Set([...(s.deadLinks ?? []), ...links])];
      s.linkDead = true;
      s.deadAt = Date.now();
      delete s.lastUrl;
      delete s.readAt;
    } else {
      delete s.linkDead;
      s.lastUrl ??= s.deadLinks?.[s.deadLinks.length - 1];
    }
    s.updatedAt = Date.now();
    log(`dead links: "${displayTitle(s)}" ${dead ? 'marked dead' : 'put back'}`);
    st.save();
  },
  /** You looked at a suggested pair and they are two different series. */
  notDuplicate(a: string, b: string) {
    const st = need();
    const key = pairKey(String(a), String(b));
    st.lib.notDuplicates = [...new Set([...(st.lib.notDuplicates ?? []), key])];
    st.save();
  },
  removeSeries(id: string) {
    const st = need();
    st.remove(id);
    st.save();
  },
  refreshChapters: () => void refreshChapters(true).catch(report),
  recommend: () => void fetchRecommendations().catch(report),
  rateSeries(id: string, liked: 1 | -1 | null) {
    const st = need();
    const s = st.get(id);
    if (!s) return;
    s.liked = liked === 1 || liked === -1 ? liked : undefined;
    st.save();
  },
  dismissRec(anilistId: number) {
    const st = need();
    st.lib.recDismissed = [...new Set([...(st.lib.recDismissed ?? []), Number(anilistId)])];
    st.save();
  },
  async addPlanned(meta: SeriesMeta) {
    const st = need();
    st.add(meta, { status: 'PLANNING' }, 'manual');
    st.save();
    await fetchImages();
  },
  async search(q: string) {
    const hits = await al.search(q, getToken());
    return store?.lib.settings.showNsfw ? hits : hits.filter((h) => !h.adult);
  },
  async setSettings(patch: Partial<LibrarySettings>) {
    const st = need();
    if (patch.trackedSites) {
      patch.trackedSites = [...new Set(patch.trackedSites.map(normalizeDomain).filter(Boolean))];
      patch.sitesSeeded = SITES_VERSION; // the list is now the user's own choice
      if (patch.trackedSites.some((d) => !st.lib.settings.trackedSites.includes(d))) cfg.lastVisitId = undefined; // read a new site's past history too
    }
    Object.assign(st.lib.settings, patch);
    st.save();
    if (patch.downloadImages) {
      setBusy('Downloading covers…');
      await fetchImages().finally(() => setBusy(undefined));
    }
  },
  /** Beta: which other browser history files to read as well, and the inbox file. */
  setSources(patch: { extraSources?: string[]; inboxPath?: string }) {
    if (Array.isArray(patch.extraSources)) {
      const known = new Set(listProfiles().map((p) => p.path));
      const old = cfg.extraSources ?? [];
      cfg.extraSources = [...new Set(patch.extraSources)].filter((p) => known.has(p) && p !== cfg.historyPath).map((p) => old.find((o) => o.path === p) ?? { path: p });
    }
    if ('inboxPath' in patch) {
      const p = patch.inboxPath?.trim().replace(/^"|"$/g, '') || undefined;
      if (p && !path.isAbsolute(p)) throw new Error('Enter the full path of the inbox file, for example C:\\Users\\you\\iCloudDrive\\Shortcuts\\manga-inbox.txt.');
      if (p !== cfg.inboxPath) cfg.inboxOffset = 0;
      cfg.inboxPath = p;
    }
    cfg.historyStamp = undefined;
    saveCfg();
    push();
    if (cfg.historyPath && store?.lib.settings.trackedSites.length) void scan(false, true).catch(report);
  },
  setConfig(patch: Pick<Config, 'clientId' | 'historyPath'>) {
    if ('historyPath' in patch && patch.historyPath !== cfg.historyPath) {
      cfg.lastVisitId = undefined;
      devices = [];
      devicesRead = false;
    }
    Object.assign(cfg, patch);
    saveCfg();
  },
  async login(raw: string) {
    const t = raw.trim();
    cfg.viewer = await al.viewer(t);
    cfg.token = protect(t);
    token = t;
    saveCfg();
    await sync(true);
  },
  logout() {
    cfg.token = undefined;
    token = undefined;
    cfg.viewer = undefined;
    saveCfg();
  },
  sync: () => sync(true),
  scan: (full?: boolean) => scan(!!full),
  /** The Refresh button: look for new reading and exchange changes with AniList, at the same time. */
  async refresh() {
    await Promise.all([
      cfg.historyPath && store?.lib.settings.trackedSites.length ? scan() : undefined,
      getToken() && store?.lib.settings.syncEnabled ? sync(true) : undefined,
    ]);
  },
  autoMatch: () => void autoMatch().catch(report),
  cancelAutoMatch: () => {
    cancelMatching = true;
  },
  async resolvePending(key: string, action: PendingAction) {
    const st = need();
    resolvePending(key, action);
    st.save();
    await fetchImages();
  },
  undo(t: string) {
    const st = need();
    const ev = st.activity.find((e) => e.t === t && e.field === 'progress');
    const s = ev && st.get(ev.seriesId);
    if (ev && s && typeof ev.from === 'number') {
      st.setProgress(s, ev.from, 'undo');
      st.save();
    }
  },
  /** Links copied from a page (e.g. a site's own bookmark list). Treated as bookmarks: a hint, not proof of reading. */
  importLinks(links: { url?: unknown; title?: unknown }[]) {
    const st = need();
    const domains = st.lib.settings.trackedSites;
    if (!domains.length) throw new Error('Add the site to Tracked sites first.');
    const before = new Set(st.lib.pending.map((p) => p.key));
    const visits: Visit[] = (Array.isArray(links) ? links : [])
      .slice(0, 20000)
      .filter((l): l is { url: string; title?: unknown } => typeof l?.url === 'string' && onTracked(l.url, domains))
      .map((l) => ({ kind: 'bookmark', url: l.url, title: typeof l.title === 'string' ? l.title.slice(0, 300) : undefined, time: 0 }));
    const series = ingest(visits);
    st.save();
    return { links: visits.length, series, added: st.lib.pending.filter((p) => !before.has(p.key)).length };
  },
  exportCsv: () => need().toCsv(),
  backup: () => makeBackup(),
  restore: (b: Backup) => restoreBackup(b),
  findElsewhere: (id: string) => findElsewhere(String(id)),
  checkSites: () => void track('checking which sites are still up', checkSites(true)).catch(report),
  openDoc(name: string) {
    const file = path.join(__dirname, '..', 'docs', path.basename(String(name)));
    if (fs.existsSync(file)) spawn('explorer.exe', [file], { detached: true, stdio: 'ignore' }).unref();
  },
  openFolder() {
    if (cfg.libraryPath) spawn('explorer.exe', [cfg.libraryPath], { detached: true, stdio: 'ignore' }).unref();
  },
  openLog() {
    log('log opened from Settings');
    spawn('notepad.exe', [logFile()], { detached: true, stdio: 'ignore' }).unref();
  },
  clearError() {
    lastError = undefined;
  },
};

function report(err: unknown) {
  lastError = String((err as Error)?.message ?? err);
  log(`error: ${lastError}`);
  push();
}

// ---------- server ----------

/** Series matched before the adult flag was recorded get it filled in once. */
async function backfillAdult() {
  const st = need();
  const todo = st.lib.series.filter((s) => s.anilistId && s.adult === undefined);
  if (!todo.length) return;
  const flags = await al.adultFlags(todo.map((s) => s.anilistId!), getToken());
  for (const s of todo) s.adult = flags.get(s.anilistId!) ?? false;
  log(`nsfw: checked ${todo.length} existing series, ${todo.filter((s) => s.adult).length} marked adult`);
  st.save();
  push();
}

async function backfillCountry() {
  const st = need();
  const todo = st.lib.series.filter((s) => s.anilistId && !s.country);
  if (!todo.length || st.lib.countryChecked) return;
  const found = await al.countries(todo.map((s) => s.anilistId!), getToken());
  for (const s of todo) s.country = found.get(s.anilistId!);
  st.lib.countryChecked = true;
  log(`country: checked ${todo.length} existing series, ${found.size} found`);
  st.save();
  push();
}

const REC_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

/** Everything that runs by itself. Each part is independent, so they all start at once. */
function background() {
  if (!store) return;
  seedSites();
  void track('filling in series details', backfillAdult().then(backfillCountry)).catch(report);
  void track('downloading covers', fetchImages()).catch(report);
  void track('checking which sites are still up', checkSites()).catch(report);
  void track('checking chapter counts', fixNovelMismatches().catch(report).then(() => refreshChapters())).catch(report);
  if (getToken() && store.lib.settings.syncEnabled) void track('syncing with AniList', sync(true)).catch(report);
  if (cfg.historyPath && store.lib.settings.trackedSites.length) void track('checking browser history', scan(false, true)).catch(report);
}

/**
 * The periodic checks, sized to cost next to nothing while nothing is happening:
 * - new reading: every minute, but only a few file-size lookups unless the browser wrote something;
 * - AniList: local changes go out when they are made; the list is fetched back once an hour;
 * - chapter counts: each series once a week; recommendations: once a week.
 */
function schedule() {
  setInterval(() => {
    if (store && cfg.historyPath && store.lib.settings.trackedSites.length) void track('checking browser history', scan(false, true)).catch(report);
    try {
      autoMergeDuplicates();
    } catch (err) {
      report(err);
    }
  }, 60 * 1000);
  setInterval(() => {
    if (store && getToken() && store.lib.settings.syncEnabled) void sync(true).catch(report);
  }, PULL_EVERY_MS);
  setInterval(() => {
    if (!store) return;
    void refreshChapters().catch(report);
    void track('checking which sites are still up', checkSites()).catch(report);
    const fetched = loadRecs()?.fetchedAt;
    if (fetched && Date.now() - fetched > REC_REFRESH_MS) void fetchRecommendations().catch(report);
  }, 6 * 60 * 60 * 1000);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

function sendFile(res: http.ServerResponse, file: string) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
    res.end(data);
  });
}

async function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  // Only this machine's own browser tab may talk to the app: refuse other hosts and other sites' pages.
  const host = req.headers.host ?? '';
  const origin = req.headers.origin;
  if (!ORIGINS.includes('http://' + host) || (origin && !ORIGINS.includes(origin))) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  const url = new URL(req.url ?? '/', 'http://' + host);

  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(state())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (url.pathname === '/api/call') {
    if (req.method !== 'POST' || !/^application\/json/.test(req.headers['content-type'] ?? '')) {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    let out: object;
    try {
      const { name, args } = JSON.parse(body) as { name: string; args?: unknown[] };
      const fn = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      if (!fn) throw new Error(`Unknown call: ${name}`);
      out = { ok: true, result: (await fn(...(args ?? []))) ?? null };
    } catch (err) {
      out = { ok: false, error: String((err as Error)?.message ?? err) };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
    push();
    return;
  }

  if (url.pathname.startsWith('/covers/')) {
    if (!store) {
      res.writeHead(404).end();
      return;
    }
    sendFile(res, store.coverPath(path.basename(decodeURIComponent(url.pathname))));
    return;
  }

  const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  const file = path.join(webRoot, rel || 'index.html');
  sendFile(res, file.startsWith(webRoot) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(webRoot, 'index.html'));
}

/** Started by Windows at sign-in: run quietly, without opening a browser window. */
const BACKGROUND = process.argv.includes('--background');

/** Opens the tracker's window. Returns how long (ms) the opening takes, so a caller about to exit can wait for it. */
function openBrowser(force = false): number {
  if (process.env.MANGA_TRACKER_NO_OPEN || (BACKGROUND && !force)) return 0;
  // Prefer Chrome, in its own app window: Chrome has to be running on this PC anyway for the
  // phone's history and tabs to sync down. Set MANGA_TRACKER_BROWSER=default to use the default browser.
  const chrome = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter((d): d is string => !!d)
    .map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    .find((p) => fs.existsSync(p));
  if (chrome && process.env.MANGA_TRACKER_BROWSER !== 'default') {
    // Open Chrome itself first, on the profile whose history is being read, so that profile is
    // signed in and syncing; then open the tracker as its own window in the same profile.
    const src = cfg.historyPath?.replace(/\\/g, '/') ?? '';
    // Naming the profile also skips Chrome's "who's using Chrome?" picker. Before a history
    // source has been chosen, fall back to the profile Chrome used last.
    let profile = /\/Google\/Chrome\/User Data\//i.test(src) ? path.basename(path.dirname(cfg.historyPath!)) : undefined;
    if (!profile) {
      try {
        const state = path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data', 'Local State');
        profile = JSON.parse(fs.readFileSync(state, 'utf8')).profile?.last_used;
      } catch {
        /* fall through to Default */
      }
    }
    const args = [`--profile-directory=${profile || 'Default'}`];
    spawn(chrome, args, { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => {
      spawn(chrome, [...args, ORIGINS[0]], { detached: true, stdio: 'ignore' }).unref();
    }, 2500);
    return 2500;
  }
  spawn('cmd', ['/c', 'start', '', ORIGINS[0]], { detached: true, stdio: 'ignore' }).unref();
  return 0;
}

function main() {
  fs.mkdirSync(userData, { recursive: true });
  // Anything that goes wrong outside a request ends up in the log instead of vanishing with the hidden window.
  process.on('uncaughtException', (err) => {
    log(`crash: ${err?.stack ?? err}`);
    lastError = `Something went wrong: ${err?.message ?? err}. Details are in the log (Settings → Open log).`;
    push();
  });
  process.on('unhandledRejection', (err) => {
    log(`crash: ${(err as Error)?.stack ?? err}`);
  });
  if (!process.env.MANGA_TRACKER_USERDATA) upgradeAutostart();
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); // never compete with whatever else the PC is doing
  } catch {
    /* not allowed here: run at normal priority */
  }
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
  } catch {
    cfg = {};
  }
  if (process.env.MANGA_TRACKER_LIBRARY) cfg.libraryPath = process.env.MANGA_TRACKER_LIBRARY;
  if (cfg.libraryPath) {
    try {
      store = new Store(cfg.libraryPath);
    } catch (err) {
      lastError = `Could not open library at ${cfg.libraryPath}: ${(err as Error).message}`;
      log(`error: ${lastError}`);
      cfg.libraryPath = undefined;
    }
  }

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((err) => {
      log(`error: request ${req.url} failed: ${(err as Error)?.stack ?? err}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.log('Manga Tracker is already running. Opening it in your browser.');
      // Already running in the background (it starts with Windows): just show its window.
      // Leaving before the window has been opened would look like a crash.
      const wait = openBrowser(true);
      setTimeout(() => process.exit(0), wait + 1500);
    } else throw err;
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Manga Tracker is running at ${ORIGINS[0]}`);
    console.log('Keep this window open while you use it. Close it to stop.');
    console.log(`Log file: ${logFile()}`);
    log(`started on port ${PORT}`);
    openBrowser();
    background();
    schedule();
  });
}

main();

export { displayTitle };
