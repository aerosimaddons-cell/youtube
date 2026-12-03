const express = require('express');
const cors = require('cors');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const app = express();
const PORT = Number(process.env.PORT || 8080);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
const MAX_DURATION = 2 * 60 * 60;
const MAX_BYTES = 1.5 * 1024 * 1024 * 1024;
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT || 1));
const activeJobs = new Set();
const rate = new Map();

// Optional YouTube cookies are supplied only through Render's encrypted
// environment variables. Never commit cookies to this repository or log them.
const COOKIE_PATH = process.env.YOUTUBE_COOKIES_B64
  ? path.join(os.tmpdir(), 'reelvault-youtube-cookies.txt')
  : null;
if (COOKIE_PATH) {
  const decoded = Buffer.from(process.env.YOUTUBE_COOKIES_B64, 'base64');
  const cookieText = decoded.toString('utf8');
  if (!cookieText.startsWith('# Netscape HTTP Cookie File') &&
      !cookieText.startsWith('# HTTP Cookie File')) {
    throw new Error('YOUTUBE_COOKIES_B64 must be a base64-encoded Netscape cookies.txt file.');
  }
  fs.writeFileSync(COOKIE_PATH, cookieText, { mode: 0o600 });
  try { fs.chmodSync(COOKIE_PATH, 0o600); } catch {}
}
function cookieArgs() {
  return COOKIE_PATH ? ['--cookies', COOKIE_PATH] : [];
}

// ---- yt-dlp capability detection -------------------------------------------
// Current yt-dlp needs an external JavaScript runtime to work with YouTube.
// This server already runs on Node, so we point yt-dlp at it. Flags are only
// added if the installed yt-dlp knows them, so an old version won't break.
let YTDLP_VERSION = 'unknown';
const JS_ARGS = [];
try {
  const v = spawnSync('yt-dlp', ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (v.stdout) YTDLP_VERSION = v.stdout.trim();
  const h = spawnSync('yt-dlp', ['--help'], { encoding: 'utf8', timeout: 15_000, maxBuffer: 10 * 1024 * 1024 });
  const help = h.stdout || '';
  if (help.includes('--js-runtimes')) JS_ARGS.push('--js-runtimes', 'node');
  if (help.includes('--remote-components')) JS_ARGS.push('--remote-components', 'ejs:github');
} catch (e) {
  console.error('[startup] yt-dlp detection failed:', e && e.message);
}
console.log(`[startup] yt-dlp=${YTDLP_VERSION} cookies=${COOKIE_PATH ? 'loaded' : 'none'} jsRuntimeFlags=${JS_ARGS.length ? 'yes' : 'NO (yt-dlp too old?)'}`);

app.use(cors({
  origin(origin, cb) {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error('Origin not allowed'));
  }
}));
app.use(express.json({ limit: '20kb' }));

function parseYouTubeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  const hosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
  if (u.protocol !== 'https:' || !hosts.has(u.hostname)) return null;
  if (u.hostname === 'youtu.be') {
    if (!u.pathname || u.pathname === '/') return null;
  } else if (u.pathname !== '/watch' && !u.pathname.startsWith('/shorts/') && !u.pathname.startsWith('/embed/')) {
    return null;
  }
  if (u.searchParams.has('list') && !u.searchParams.has('v')) return null;
  return u.toString();
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const entry = rate.get(key) || { count: 0, reset: now + 60_000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 60_000; }
  entry.count++;
  rate.set(key, entry);
  if (entry.count > 12) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
  next();
}
app.use('/api', rateLimit);

function runYtDlp(args, timeoutMs = 60_000, maxOutput = 2_000_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
      if (stdout.length > maxOutput) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-6000); });
    child.on('error', err => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || 'yt-dlp failed'));
    });
  });
}

// Remove any existing --extractor-args pair so the retry doesn't stack two of them.
function withoutExtractorArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--extractor-args') { i++; continue; }
    out.push(args[i]);
  }
  return out;
}

async function runYouTubeWithFallback(args, timeoutMs, maxOutput) {
  try {
    return await runYtDlp(cookieArgs().concat(JS_ARGS, args), timeoutMs, maxOutput);
  } catch (err) {
    const message = String(err && err.message || '');
    // Retry public videos when YouTube's default player client triggers an anti-bot check.
    if (!/confirm you're not a bot|sign in to confirm|HTTP Error 403|403 Forbidden/i.test(message)) throw err;
    const url = args[args.length - 1];
    const retryArgs = withoutExtractorArgs(args.slice(0, -1)).concat([
      '--extractor-args', 'youtube:player_client=web_safari',
      url
    ]);
    return runYtDlp(cookieArgs().concat(JS_ARGS, retryArgs), timeoutMs, maxOutput);
  }
}

// Log the real yt-dlp error to Render's logs (the user only sees the friendly message).
function logFailure(where, err) {
  const raw = String(err && err.message || err || '');
  const safe = raw.split(COOKIE_PATH || '\u0000').join('<cookies>').slice(-700);
  console.error(`[${where}] yt-dlp ${YTDLP_VERSION} failed: ${safe}`);
}

function safeError(err) {
  const message = String(err && err.message || '');
  if (/private video|video is private/i.test(message)) return 'This video is private. The converter can only process videos that are publicly accessible or unlisted.';
  if (/sign in to confirm|confirm you're not a bot|login required/i.test(message)) {
    return COOKIE_PATH
      ? 'YouTube rejected the converter\'s saved login cookies (they have probably expired). The server owner needs to export fresh cookies, or try again later.'
      : 'YouTube is asking the converter to sign in or verify it is not a bot. This video may be public, but YouTube is restricting this server. No login cookies are configured on the server.';
  }
  if (/timed out|SIGKILL/i.test(message)) return 'The request timed out. Try a shorter video or a lower quality.';
  return 'Could not process this video. It may be unavailable or restricted.';
}

app.get('/health', (_req, res) => res.json({
  ok: true,
  service: 'reelvault-converter',
  ytdlp: YTDLP_VERSION,
  cookies: Boolean(COOKIE_PATH),
  jsRuntimeFlags: JS_ARGS.length > 0
}));

app.get('/api/info', async (req, res) => {
  const url = parseYouTubeUrl(String(req.query.url || ''));
  if (!url) return res.status(400).json({ error: 'Enter a valid HTTPS YouTube video URL.' });
  try {
    const { stdout } = await runYouTubeWithFallback(['--dump-single-json', '--no-playlist', '--skip-download', '--no-warnings', '--extractor-args', 'youtube:player-client=mweb,tv,web_safari', url], 45_000);
    const info = JSON.parse(stdout.trim().split('\n').pop());
    if (info.duration && info.duration > MAX_DURATION) return res.status(413).json({ error: 'Videos longer than 2 hours are not supported.' });
    const heights = [...new Set((info.formats || []).filter(f => f.vcodec && f.vcodec !== 'none' && f.height).map(f => Number(f.height)).filter(h => [360,480,720,1080].includes(h)))].sort((a,b) => a-b);
    return res.json({
      id: info.id,
      title: info.title || 'YouTube video',
      uploader: info.uploader || info.channel || '',
      thumbnail: info.thumbnail || '',
      duration: Number(info.duration || 0),
      qualities: heights.length ? heights : [360,480,720]
    });
  } catch (err) {
    logFailure('info', err);
    return res.status(502).json({ error: safeError(err) });
  }
});

async function downloadVideo(url, quality, res) {
  if (activeJobs.size >= MAX_CONCURRENT) return res.status(429).json({ error: 'The converter is busy. Please try again shortly.' });
  const jobId = crypto.randomUUID();
  activeJobs.add(jobId);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reelvault-'));
  const output = path.join(dir, 'video.%(ext)s');
  try {
    const format = `bv*[height<=${quality}]+ba/b[height<=${quality}]`;
    await runYouTubeWithFallback([
      '--no-playlist', '--no-warnings', '--restrict-filenames', '--extractor-args', 'youtube:player-client=mweb,tv,web_safari',
      '--max-filesize', String(MAX_BYTES),
      '-f', format, '--merge-output-format', 'mp4',
      '-o', output, url
    ], 12 * 60 * 1000, 200_000);
    const names = await fs.promises.readdir(dir);
    const file = names.map(name => path.join(dir, name)).find(name => /\.mp4$/i.test(name));
    if (!file) throw new Error('No MP4 was produced');
    const stat = await fs.promises.stat(file);
    if (stat.size > MAX_BYTES) throw new Error('File exceeds maximum size');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Disposition', `attachment; filename="reelvault-${jobId}.mp4"`);
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(file, err => {
      activeJobs.delete(jobId);
      fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (err && !res.headersSent) res.status(500).end();
    });
  } catch (err) {
    logFailure('download', err);
    activeJobs.delete(jobId);
    await fs.promises.rm(dir, { recursive: true, force: true });
    if (!res.headersSent) res.status(502).json({ error: safeError(err) });
  }
}

app.post('/api/download', async (req, res) => {
  const url = parseYouTubeUrl(String((req.body || {}).url || ''));
  const quality = Number((req.body || {}).quality);
  if (!url) return res.status(400).json({ error: 'Enter a valid HTTPS YouTube video URL.' });
  if (![360,480,720,1080].includes(quality)) return res.status(400).json({ error: 'Choose 360p, 480p, 720p or 1080p.' });
  return downloadVideo(url, quality, res);
});

// Backwards-compatible endpoint for earlier ReelVault builds.
app.post('/api/convert', async (req, res) => {
  const url = parseYouTubeUrl(String((req.body || {}).url || ''));
  const quality = Number((req.body || {}).quality);
  if (!url) return res.status(400).json({ error: 'Enter a valid HTTPS YouTube video URL.' });
  if (![360,480,720,1080].includes(quality)) return res.status(400).json({ error: 'Choose 360p, 480p, 720p or 1080p.' });
  return downloadVideo(url, quality, res);
});

app.listen(PORT, '0.0.0.0', () => console.log(`ReelVault converter listening on ${PORT}`));
