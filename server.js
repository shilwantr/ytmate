const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
} catch (e) {
  ffmpegPath = null;
}

const TEMP_DIR = path.join(__dirname, 'downloads');
const FILE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const COOKIES_PATH = process.env.COOKIES_PATH || path.join(__dirname, 'cookies.txt');
const COOKIES_ADMIN_KEY = process.env.COOKIES_ADMIN_KEY || '';
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}
const fileStore = new Map();

function scheduleFileDeletion(id, filePath) {
  setTimeout(() => {
    fileStore.delete(id);
    fs.unlink(filePath, (err) => {
      if (err && err.code !== 'ENOENT') {
        console.warn(`[Cleanup] Failed to delete ${filePath}:`, err.message);
      } else if (!err) {
        console.log(`[Cleanup] Deleted expired file ${filePath}`);
      }
    });
  }, FILE_TTL_MS).unref();
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Strict Cache-Control middleware to prevent browsers from caching old JS/HTML
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

app.use(express.static(path.join(__dirname), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  }
}));

function parseYouTubeId(url) {
  if (!url) return null;
  const cleanUrl = url.trim();
  const regExp = /(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|shorts\/|watch\?v=|watch\?.+&v=))([\w-]{11})/;
  const match = cleanUrl.match(regExp);
  if (match && match[1]) return match[1];
  if (/^[\w-]{11}$/.test(cleanUrl)) return cleanUrl;
  return null;
}

// Mount Vercel Gateway handlers for local testing
const analyzeHandler = require('./api/analyze.js');
const downloadHandler = require('./api/download.js');
const jobHandler = require('./api/jobs/[id].js');
const jobDownloadHandler = require('./api/jobs/[id]/download.js');

app.post('/api/analyze', (req, res) => analyzeHandler(req, res));
app.post('/api/download', (req, res) => downloadHandler(req, res));
app.get('/api/jobs/:id', (req, res) => jobHandler(req, res));
app.get('/api/jobs/:id/download', (req, res) => jobDownloadHandler(req, res));

// Health / Status Check
app.get('/api/status', (req, res) => {
  res.json({
    status: 'online',
    service: 'YTmate Direct Streaming Engine',
    version: '3.2.0',
    directDownload: true,
    noRedirect: true,
    ffmpeg: !!ffmpegPath,
    timestamp: new Date().toISOString()
  });
});

// Cookies status (no secrets exposed)
app.get('/api/cookies/status', (req, res) => {
  try {
    if (fs.existsSync(COOKIES_PATH)) {
      const stat = fs.statSync(COOKIES_PATH);
      return res.json({
        exists: true,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        configured: Boolean(COOKIES_ADMIN_KEY)
      });
    }
  } catch (err) {
    console.warn('[Cookies] Status check failed:', err.message);
  }
  return res.json({ exists: false, size: 0, updatedAt: null, configured: Boolean(COOKIES_ADMIN_KEY) });
});

// Protected endpoint to update cookies.txt
app.post('/api/cookies', (req, res) => {
  if (!COOKIES_ADMIN_KEY) {
    return res.status(403).json({
      error: 'COOKIES_ADMIN_KEY is not configured on the server.'
    });
  }

  const providedKey = String(req.headers['x-admin-key'] || (req.body && req.body.adminKey) || '');
  const expectedBuf = Buffer.from(COOKIES_ADMIN_KEY);
  const providedBuf = Buffer.from(providedKey);
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(401).json({ error: 'Invalid admin key.' });
  }

  const content = req.body && typeof req.body.content === 'string' ? req.body.content.trim() : '';
  if (!content) {
    return res.status(400).json({ error: 'Cookies content is empty.' });
  }

  const looksLikeCookies = content.includes('# Netscape HTTP Cookie File') ||
    (content.includes('\t') && /youtube\.com|google\.com/i.test(content));
  if (!looksLikeCookies) {
    return res.status(400).json({ error: 'Invalid cookies format. Export Netscape cookies.txt for youtube.com.' });
  }

  try {
    const dir = path.dirname(COOKIES_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Overwrite in place so mounted Docker/Podman bind-mount files stay linked
    fs.writeFileSync(COOKIES_PATH, content + '\n', 'utf8');
    const stat = fs.statSync(COOKIES_PATH);
    console.log(`[Cookies] Updated ${COOKIES_PATH} (${stat.size} bytes)`);
    return res.json({
      ok: true,
      size: stat.size,
      updatedAt: stat.mtime.toISOString()
    });
  } catch (err) {
    console.error('[Cookies] Write error:', err.message);
    return res.status(500).json({ error: 'Failed to save cookies.txt on server.', details: err.message });
  }
});

// Video Metadata Info
app.get('/api/info', async (req, res) => {
  const { url } = req.query;
  const videoId = parseYouTubeId(url);

  if (!videoId) {
    return res.status(400).json({ error: 'Invalid YouTube URL or ID' });
  }

  try {
    const noembedRes = await fetch(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${videoId}`);
    if (noembedRes.ok) {
      const data = await noembedRes.json();
      return res.json({
        id: videoId,
        title: data.title || `YouTube Video (${videoId})`,
        author: data.author_name || 'YouTube Creator',
        thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${videoId}`
      });
    }
  } catch (err) {
    console.warn('Metadata lookup warning:', err.message);
  }

  res.json({
    id: videoId,
    title: `YouTube Video (${videoId})`,
    author: 'YouTube Creator',
    thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
    url: `https://www.youtube.com/watch?v=${videoId}`
  });
});

// Fetch real available video formats from YouTube via yt-dlp -J
function formatBytes(bytes, isExact = true) {
  if (!bytes || bytes <= 0) return 'N/A';
  const prefix = isExact ? '' : '~';
  if (bytes >= 1024 * 1024 * 1024) return `${prefix}${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${prefix}${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

app.get('/api/formats', (req, res) => {
  const { url } = req.query;
  const videoId = parseYouTubeId(url);
  if (!videoId) {
    return res.status(400).json({ error: 'Invalid YouTube URL or ID' });
  }

  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const args = [
    '-m', 'yt_dlp',
    '-J',
    '--no-warnings',
    '--no-playlist',
    '--remote-components', 'ejs:github',
  ];
  if (fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }
  args.push(youtubeUrl);

  const proc = spawn('python', args);
  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (d) => { stdout += d.toString(); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  proc.on('close', (code) => {
    if (code !== 0 || !stdout) {
      return res.status(502).json({
        error: 'Could not fetch formats from YouTube',
        details: stderr.trim() || `yt-dlp exited with code ${code}`
      });
    }
    try {
      const info = JSON.parse(stdout);
      const rawFormats = Array.isArray(info.formats) ? info.formats : [];

      // Find largest/best audio stream size so video-only DASH estimates include audio
      const bestAudio = rawFormats
        .filter(f => f.vcodec === 'none' && f.acodec && f.acodec !== 'none')
        .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
      const audioBytes = bestAudio ? (bestAudio.filesize || bestAudio.filesize_approx || 0) : 0;

      // Keep best video stream per height (prefer mp4/avc1, higher fps, larger size)
      const byHeight = new Map();
      for (const f of rawFormats) {
        if (!f.height || f.vcodec === 'none') continue;
        if (f.ext === 'mhtml') continue;
        const h = Number(f.height);
        const existing = byHeight.get(h);
        const score = (f.ext === 'mp4' ? 4 : 0) +
                      ((f.vcodec || '').startsWith('avc1') ? 3 : 0) +
                      ((f.fps || 0) >= 50 ? 2 : 0) +
                      ((f.acodec && f.acodec !== 'none') ? 1 : 0);
        const exScore = existing ? existing._score : -1;
        if (!existing || score > exScore || (score === exScore && (f.tbr || 0) > (existing.tbr || 0))) {
          const vBytes = f.filesize || f.filesize_approx || 0;
          const vExact = !!f.filesize;
          const hasAudio = !!(f.acodec && f.acodec !== 'none');
          const aExact = hasAudio ? true : !!(bestAudio && bestAudio.filesize);
          const totalBytes = vBytes ? (vBytes + (hasAudio ? 0 : audioBytes)) : 0;
          byHeight.set(h, {
            height: h,
            fps: f.fps ? Math.round(f.fps) : 30,
            ext: 'mp4',
            vcodec: f.vcodec || '',
            hasAudio,
            sizeBytes: totalBytes,
            sizeExact: vExact && aExact,
            sizeText: formatBytes(totalBytes, vExact && aExact),
            hdr: !!(f.dynamic_range && f.dynamic_range.toUpperCase() !== 'SDR'),
            _score: score
          });
        }
      }

      const resolutions = Array.from(byHeight.values())
        .sort((a, b) => b.height - a.height)
        .map(({ _score, ...rest }) => rest);

      return res.json({
        id: videoId,
        title: info.title || `YouTube Video (${videoId})`,
        author: info.uploader || info.channel || 'YouTube Creator',
        durationSeconds: info.duration || 0,
        thumbnail: info.thumbnail || `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
        maxHeight: resolutions.length ? resolutions[0].height : 0,
        resolutions
      });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to parse yt-dlp metadata', details: err.message });
    }
  });

  proc.on('error', (err) => {
    return res.status(500).json({ error: 'Failed to launch yt-dlp', details: err.message });
  });
});

// Core Media Stream Handler
async function handleStreamDownload(req, res) {
  const { url, format = 'mp4', quality = '1080' } = req.query;
  const videoId = parseYouTubeId(url);

  if (!videoId) {
    return res.status(400).send('Invalid YouTube URL or ID');
  }

  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const isAudio = ['mp3', 'm4a', 'wav', 'audio'].some(x => format.toLowerCase().includes(x));

  let formatSelector = 'bv*+ba/b/best';
  let ext = 'mp4';
  let contentType = 'video/mp4';

  if (isAudio) {
    ext = 'mp3';
    contentType = 'audio/mpeg';
  } else if (/^\d+$/.test(String(quality))) {
    const h = Number(quality);
    formatSelector = `bv*[height<=${h}]+ba/b[height<=${h}]/bv*+ba/b/best`;
  } else if (quality === '4k' || quality === '2160') {
    formatSelector = 'bv*[height<=2160]+ba/b[height<=2160]/bv*+ba/b/best';
  } else if (quality === '2k' || quality === '1440') {
    formatSelector = 'bv*[height<=1440]+ba/b[height<=1440]/bv*+ba/b/best';
  } else if (quality === '8k' || quality === '4320') {
    formatSelector = 'bv*[height<=4320]+ba/b[height<=4320]/bv*+ba/b/best';
  } else if (quality === '1080') {
    formatSelector = 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b/best';
  } else if (quality === '720') {
    formatSelector = 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b/best';
  } else if (quality === '480') {
    formatSelector = 'bv*[height<=480]+ba/b[height<=480]/bv*+ba/b/best';
  } else if (quality === '360') {
    formatSelector = 'bv*[height<=360]+ba/b[height<=360]/bv*+ba/b/best';
  }

  // Requested custom filename or fallback
  let requestedFilename = req.params.filename;
  if (!requestedFilename) {
    let safeTitle = `ytmate_${videoId}`;
    try {
      const metaRes = await fetch(`https://noembed.com/embed?url=${youtubeUrl}`);
      if (metaRes.ok) {
        const data = await metaRes.json();
        if (data.title) {
          safeTitle = data.title.replace(/[^\w\s\-]/gi, '').trim().replace(/\s+/g, '_').substring(0, 60);
        }
      }
    } catch (e) {
      // ignore
    }
    requestedFilename = `${safeTitle}.${ext}`;
  }

  // Ensure file extension matches format
  if (isAudio && !requestedFilename.endsWith('.mp3') && !requestedFilename.endsWith('.m4a')) {
    requestedFilename += '.mp3';
  } else if (!isAudio && !requestedFilename.endsWith('.mp4') && !requestedFilename.endsWith('.webm')) {
    requestedFilename += '.mp4';
  }

  const id = crypto.randomBytes(8).toString('hex');
  const outputPath = path.join(TEMP_DIR, `${id}.${ext}`);

  const args = [
    '-m', 'yt_dlp',
    '--quiet',
    '--no-warnings',
    '--remote-components', 'ejs:github',
  ];

  if (fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }

  if (ffmpegPath) {
    args.push('--ffmpeg-location', ffmpegPath);
  }

  if (isAudio) {
    args.push('-x', '--audio-format', 'mp3', '-o', outputPath, youtubeUrl);
  } else {
    args.push('-f', formatSelector, '--merge-output-format', 'mp4', '-o', outputPath, youtubeUrl);
  }

  console.log(`[Download] Saving ${videoId} -> ${outputPath} (${requestedFilename})...`);
  const proc = spawn('python', args);
  let stderrOutput = '';

  proc.stderr.on('data', (errData) => {
    const chunk = errData.toString();
    stderrOutput += chunk;
    console.error(`[yt-dlp stderr] ${chunk}`);
  });

  proc.on('close', (code) => {
    console.log(`[Download] Finished ${videoId} with code ${code}`);
    if (code !== 0 || !fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      fs.unlink(outputPath, () => {});
      if (!res.headersSent) {
        return res.status(502).json({
          error: 'Download failed on server',
          details: stderrOutput.trim() || `yt-dlp exited with code ${code}`
        });
      }
      return;
    }

    const size = fs.statSync(outputPath).size;
    fileStore.set(id, {
      filePath: outputPath,
      filename: requestedFilename,
      contentType,
      size,
      expiresAt: Date.now() + FILE_TTL_MS
    });
    scheduleFileDeletion(id, outputPath);

    const downloadUrl = `/api/file/${id}`;
    if (req.query.mode === 'link') {
      return res.json({
        id,
        downloadUrl,
        filename: requestedFilename,
        size,
        expiresInSeconds: FILE_TTL_MS / 1000
      });
    }
    return res.redirect(302, downloadUrl);
  });

  proc.on('error', (err) => {
    console.error('[Download error]', err);
    fs.unlink(outputPath, () => {});
    if (!res.headersSent) {
      res.status(500).json({ error: 'Download process error', details: err.message });
    }
  });
}

// Serve stored temp file (auto-deleted after 5 minutes)
app.get('/api/file/:id', (req, res) => {
  const entry = fileStore.get(req.params.id);
  if (!entry || !fs.existsSync(entry.filePath)) {
    return res.status(404).json({ error: 'File not found or expired (5-minute limit)' });
  }
  res.setHeader('Content-Type', entry.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${entry.filename}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`);
  res.setHeader('Content-Length', entry.size);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  fs.createReadStream(entry.filePath).pipe(res);
});

// 100% DIRECT DOWNLOAD STREAMING ROUTES
app.get('/api/stream', handleStreamDownload);
app.get('/api/stream/:filename', handleStreamDownload);
app.get('/api/download', handleStreamDownload);
app.get('/api/download/:filename', handleStreamDownload);

// Start Server
app.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`  YTmate Direct Streaming Engine running on http://localhost:${PORT}`);
  console.log(`  Direct Download: 100% In-Browser, Zero Redirect, Zero Ads`);
  console.log(`=======================================================`);
});
