const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const url = require('url');
const zlib = require('zlib');

const PORT = process.env.PORT || 7891;
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

// ---- Chota apna HTTP client jo redirects aur gzip khud sambhalta hai ----
function fetchPage(targetUrl, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch (e) { return reject(e); }
    const req = https.request(u, {
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cookie': 'locale=en_US;'
      }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        const nextUrl = new URL(res.headers.location, u).toString();
        res.resume();
        return resolve(fetchPage(nextUrl, redirectsLeft - 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = res.headers['content-encoding'];
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
        } catch (e) { /* raw text hoga to yahin rehne dein */ }
        resolve({ statusCode: res.statusCode, body: buf.toString('utf8'), finalUrl: u.toString() });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function decodeFbString(s) {
  return s
    .replace(/\\u0025/g, '%')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/g, '&');
}

function extractVideoUrl(html) {
  const patterns = [
    /"browser_native_hd_url":"([^"]+)"/,
    /"browser_native_sd_url":"([^"]+)"/,
    /"playable_url_quality_hd":"([^"]+)"/,
    /"playable_url":"([^"]+)"/,
    /hd_src:"([^"]+)"/,
    /sd_src:"([^"]+)"/,
    /<video[^>]+src="([^"]+)"/i
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return decodeFbString(m[1]);
  }
  return null;
}

function extractTitle(html) {
  const m = html.match(/<title>([^<]+)<\/title>/i) ||
            html.match(/"og:title"[^>]*content="([^"]+)"/i) ||
            html.match(/property="og:title" content="([^"]+)"/i);
  if (m && m[1]) {
    return m[1].replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 70) || 'facebook-video';
  }
  return 'facebook-video';
}

function toMbasic(inputUrl) {
  try {
    const u = new URL(inputUrl);
    u.hostname = 'mbasic.facebook.com';
    return u.toString();
  } catch { return inputUrl; }
}

function downloadFile(fileUrl, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(fileUrl); } catch (e) { return reject(e); }
    const doRequest = (theUrl, redirectsLeft = 5) => {
      const parsedU = new URL(theUrl);
      https.get(parsedU, { headers: { 'User-Agent': UA } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('Bohat zyada redirects'));
          return doRequest(new URL(res.headers.location, parsedU).toString(), redirectsLeft - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('Video URL se download fail (status ' + res.statusCode + ')'));
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let downloaded = 0;
        const fileStream = fs.createWriteStream(destPath);
        res.on('data', (chunk) => {
          downloaded += chunk.length;
          if (total && onProgress) onProgress(Math.round((downloaded / total) * 100));
        });
        res.pipe(fileStream);
        fileStream.on('finish', () => fileStream.close(() => resolve()));
        fileStream.on('error', reject);
      }).on('error', reject);
    };
    doRequest(fileUrl);
  });
}

const jobs = new Map();

function isFacebookUrl(u) {
  try {
    const parsed = new URL(u);
    return /(^|\.)facebook\.com$|(^|\.)fb\.watch$/.test(parsed.hostname);
  } catch {
    return false;
  }
}

async function startDownload(jobId, videoUrl) {
  const job = { status: 'running', progress: 0, message: 'Video page load ho rahi hai...', filename: null };
  jobs.set(jobId, job);

  try {
    // Pehle direct URL try karein, phir mbasic version (jo scrape karna aasan hota hai)
    let page = await fetchPage(videoUrl);
    let videoSrc = extractVideoUrl(page.body);
    let title = extractTitle(page.body);

    if (!videoSrc) {
      job.message = 'Simple version try ki jaa rahi hai...';
      page = await fetchPage(toMbasic(videoUrl));
      videoSrc = extractVideoUrl(page.body);
      if (!title || title === 'facebook-video') title = extractTitle(page.body);
    }

    if (!videoSrc) {
      job.status = 'error';
      job.message = 'Video link nahi mila. Video PUBLIC hai ya nahi confirm karein, ya thodi dair baad dobara try karein (Facebook page ka structure kabhi kabhi badal jata hai).';
      return;
    }

    job.message = 'Video download ho rahi hai...';
    const filename = title + '.mp4';
    const destPath = path.join(DOWNLOADS_DIR, filename);
    job.filename = filename;

    await downloadFile(videoSrc, destPath, (pct) => {
      job.progress = pct;
      job.message = 'Download ho raha hai... ' + pct + '%';
    });

    job.status = 'done';
    job.progress = 100;
    job.message = 'Mukammal!';
  } catch (err) {
    job.status = 'error';
    job.message = 'Ghalti hui: ' + err.message;
  }
}

const HTML_PAGE = `<!DOCTYPE html>
<html lang="ur">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>FB Video Downloader</title>
<style>
  :root {
    --bg: #0f1117; --card: #171a23; --border: #262b38;
    --accent: #1877f2; --accent-2: #34d399;
    --text: #e8eaf0; --muted: #8b8fa3;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: radial-gradient(circle at top, #1a1e2b, #0b0d13 70%);
    color: var(--text); min-height: 100vh; padding: 20px;
  }
  .wrap { max-width: 640px; margin: 0 auto; }
  header { text-align: center; margin-bottom: 22px; }
  header h1 { font-size: 1.4rem; margin: 0 0 4px; }
  header p { color: var(--muted); font-size: 0.85rem; margin: 0; }
  .card {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 14px; padding: 18px; margin-bottom: 18px;
  }
  input[type=text] {
    width: 100%; padding: 12px 14px; border-radius: 10px;
    border: 1px solid var(--border); background: #0f1117; color: var(--text);
    font-size: 0.9rem; margin-bottom: 10px;
  }
  .btn {
    background: var(--accent); color: #fff; border: none;
    padding: 11px 16px; border-radius: 10px; font-size: 0.9rem;
    cursor: pointer; font-weight: 600; width: 100%;
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .item {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px 14px; margin-top: 10px;
  }
  .item-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .item-name { font-size: 0.85rem; word-break: break-all; }
  .bar-bg { height: 6px; border-radius: 4px; background: var(--border); margin-top: 8px; overflow: hidden; }
  .bar-fill { height: 100%; width: 0%; background: linear-gradient(90deg, var(--accent), var(--accent-2)); transition: width 0.2s; }
  .status { font-size: 0.75rem; color: var(--muted); margin-top: 6px; }
  .small-btn {
    background: var(--accent-2); color: #06281c; border: none;
    padding: 7px 12px; border-radius: 8px; font-size: 0.78rem; cursor: pointer; font-weight: 700;
  }
  .empty { text-align: center; color: var(--muted); padding: 20px 0; font-size: 0.85rem; }
  .note { font-size: 0.75rem; color: var(--muted); text-align: center; margin-top: 10px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>⬇️ Facebook Video Downloader</h1>
    <p>Sirf public videos ke liye — apne use ke liye</p>
  </header>

  <div class="card">
    <input type="text" id="urlInput" placeholder="Facebook public video ka link yahan paste karein">
    <button class="btn" id="downloadBtn">Download Karein</button>
  </div>

  <div id="jobs"></div>

  <div class="card">
    <strong style="font-size:0.9rem;">📁 Download ho chuki videos</strong>
    <div class="list" id="fileList"></div>
  </div>

  <p class="note">Ye tool sirf shakhsi (personal) use ke liye hai — kisi doosre ka content share/publish na karein.</p>
</div>

<script>
const urlInput = document.getElementById('urlInput');
const downloadBtn = document.getElementById('downloadBtn');
const jobsDiv = document.getElementById('jobs');

downloadBtn.addEventListener('click', async () => {
  const link = urlInput.value.trim();
  if (!link) return;
  downloadBtn.disabled = true;
  downloadBtn.textContent = 'Shuru ho raha hai...';

  try {
    const res = await fetch('/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: link })
    });
    const data = await res.json();
    if (!data.ok) {
      alert(data.message || 'Ghalti hui');
      resetBtn();
      return;
    }
    trackJob(data.jobId);
    urlInput.value = '';
  } catch (e) {
    alert('Server se connect nahi ho saka');
    resetBtn();
  }
});

function resetBtn() {
  downloadBtn.disabled = false;
  downloadBtn.textContent = 'Download Karein';
}

function trackJob(jobId) {
  const item = document.createElement('div');
  item.className = 'item';
  item.innerHTML = \`
    <div class="item-top">
      <span class="item-name" id="\${jobId}-name">Video process ho rahi hai...</span>
    </div>
    <div class="bar-bg"><div class="bar-fill" id="\${jobId}-bar"></div></div>
    <div class="status" id="\${jobId}-status">Shuru ho raha hai...</div>
  \`;
  jobsDiv.prepend(item);

  const poll = setInterval(async () => {
    const res = await fetch('/status/' + jobId);
    const job = await res.json();
    document.getElementById(jobId + '-bar').style.width = job.progress + '%';
    document.getElementById(jobId + '-status').textContent = job.message;
    if (job.filename) document.getElementById(jobId + '-name').textContent = job.filename;

    if (job.status === 'done') {
      clearInterval(poll);
      resetBtn();
      loadFiles();
    } else if (job.status === 'error') {
      clearInterval(poll);
      resetBtn();
    }
  }, 1200);
}

async function loadFiles() {
  const list = document.getElementById('fileList');
  try {
    const res = await fetch('/files');
    const files = await res.json();
    if (!files.length) { list.innerHTML = '<div class="empty">Abhi tak koi video download nahi hui</div>'; return; }
    list.innerHTML = '';
    files.forEach(f => {
      const item = document.createElement('div');
      item.className = 'item';
      item.innerHTML = \`
        <div class="item-top">
          <span class="item-name">\${f.name}</span>
          <button class="small-btn" onclick="window.location.href='/get/\${encodeURIComponent(f.name)}'">Save</button>
        </div>
        <div class="status">\${(f.size/1024/1024).toFixed(1)} MB</div>
      \`;
      list.appendChild(item);
    });
  } catch (e) {}
}
loadFiles();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const parsed = url.parse(req.url, true);
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.method === 'GET' && parsed.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'POST' && parsed.pathname === '/download') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { data = {}; }
      const videoUrl = (data.url || '').trim();
      if (!videoUrl || !isFacebookUrl(videoUrl)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, message: 'Sirf facebook.com / fb.watch ke public video links chalenge.' }));
        return;
      }
      const jobId = 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
      startDownload(jobId, videoUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, jobId }));
    });
    return;
  }

  if (req.method === 'GET' && parsed.pathname.startsWith('/status/')) {
    const jobId = parsed.pathname.replace('/status/', '');
    const job = jobs.get(jobId);
    if (!job) { res.writeHead(404); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(job));
    return;
  }

  if (req.method === 'GET' && parsed.pathname === '/files') {
    fs.readdir(DOWNLOADS_DIR, (err, files) => {
      if (err) { res.writeHead(500); res.end('[]'); return; }
      const results = files.filter(f => !f.startsWith('.')).map(f => {
        const stat = fs.statSync(path.join(DOWNLOADS_DIR, f));
        return { name: f, size: stat.size };
      }).sort((a, b) => b.size - a.size);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
    });
    return;
  }

  if (req.method === 'GET' && parsed.pathname.startsWith('/get/')) {
    const filename = path.basename(decodeURIComponent(parsed.pathname.replace('/get/', '')));
    const filePath = path.join(DOWNLOADS_DIR, filename);
    if (!fs.existsSync(filePath)) { res.writeHead(404); res.end('Not found'); return; }
    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename="' + encodeURIComponent(filename) + '"'
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('=========================================');
  console.log('  FB Video Downloader chal raha hai, port ' + PORT);
  console.log('=========================================');
  console.log('');
});
