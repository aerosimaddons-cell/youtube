const express = require('express');
const cors = require('cors');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const app = express();
const PORT = process.env.PORT || 8080;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(x => x.trim());
app.use(cors({ origin(origin, cb) { if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) return cb(null, true); cb(new Error('Origin not allowed')); } }));
app.use(express.json({ limit: '20kb' }));
function validYouTubeUrl(raw) {
  let u; try { u = new URL(raw); } catch { return false; }
  return ['youtube.com','www.youtube.com','m.youtube.com','youtu.be','music.youtube.com'].includes(u.hostname) && u.protocol === 'https:';
}
app.get('/health', (_req, res) => res.json({ ok: true, service: 'reelvault-converter' }));
app.post('/api/convert', async (req, res) => {
  const { url, quality } = req.body || {};
  const q = Number(quality);
  if (!validYouTubeUrl(url)) return res.status(400).json({ error: 'Enter a valid HTTPS YouTube video URL.' });
  if (![360,480,720,1080].includes(q)) return res.status(400).json({ error: 'Choose 360p, 480p, 720p or 1080p.' });
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reelvault-'));
  const output = path.join(dir, 'video.%(ext)s');
  const format = `bv*[height<=${q}]+ba/b[height<=${q}]`;
  const child = spawn('yt-dlp', ['--no-playlist','--no-warnings','--restrict-filenames','-f',format,'--merge-output-format','mp4','--recode-video','mp4','-o',output,url], { stdio: ['ignore','ignore','pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-5000); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12 * 60 * 1000);
  child.on('error', async () => { clearTimeout(timeout); await fs.promises.rm(dir,{recursive:true,force:true}); if (!res.headersSent) res.status(500).json({error:'Converter tools are unavailable on the server.'}); });
  child.on('close', async code => {
    clearTimeout(timeout);
    if (res.headersSent) { await fs.promises.rm(dir,{recursive:true,force:true}); return; }
    if (code !== 0) { await fs.promises.rm(dir,{recursive:true,force:true}); return res.status(502).json({error: stderr.includes('Sign in') ? 'This video requires sign-in and cannot be processed by this server.' : 'Could not convert this video. It may be unavailable or restricted.'}); }
    let files = []; try { files = await fs.promises.readdir(dir); } catch {}
    const file = files.map(f=>path.join(dir,f)).find(f=>/\.mp4$/i.test(f));
    if (!file) { await fs.promises.rm(dir,{recursive:true,force:true}); return res.status(502).json({error:'The converter did not produce an MP4 file.'}); }
    res.setHeader('Content-Type','video/mp4');
    res.setHeader('Content-Disposition',`attachment; filename="reelvault-${crypto.randomUUID()}.mp4"`);
    res.setHeader('Cache-Control','no-store');
    const stream = fs.createReadStream(file);
    stream.on('close',()=>fs.promises.rm(dir,{recursive:true,force:true}));
    stream.on('error',()=>{res.destroy();fs.promises.rm(dir,{recursive:true,force:true});});
    stream.pipe(res);
  });
});
app.listen(PORT, () => console.log(`ReelVault converter listening on ${PORT}`));
