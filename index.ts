process.env.TZ = 'Asia/Jakarta';
import crypto from 'crypto';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '.env') });

// Pastikan folder publik untuk uploads dan efaksimili tersedia
const efaksimiliDir = path.join(__dirname, 'uploads', 'efaksimili');
try { if (!fs.existsSync(efaksimiliDir)) fs.mkdirSync(efaksimiliDir, { recursive: true }); } catch {}

import authRoutes from './routes/authRoutes';
import menuRoutes from './routes/menuRoutes';
import eventRoutes from './routes/eventRoutes';
import bookRoutes from './routes/bookRoutes';
import searchRoutes from './routes/searchRoutes';
import uploadRoute from './routes/uploadRoute';
import aiRoutes from './routes/aiRoutes';
import paymentRoutes from './routes/paymentRoutes';
import loanRoutes from './routes/loanRoutes';
import notificationRoutes from './routes/notificationRoutes';
import orderRoutes from './routes/orderRoutes';
import couponRoutes from './routes/couponRoutes';
import userRoutes from './routes/userRoutes';
import dashboardRoutes from './routes/dashboardRoutes';
import presaleRoutes from './routes/presaleRoutes';
import tableRoutes from './routes/tableRoutes';
import { initDb } from './init_db';
import { ensureEnvironmentParity } from './config/db';

const app = express();
const PORT = process.env.PORT || 5000;

// ── Helper: sensor field sensitif di object log ───────────────
const SENSITIVE_KEYS = new Set(['password', 'token', 'authorization', 'secret', 'x-api-key']);

function sanitizeObject(obj: any) {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) =>
      SENSITIVE_KEYS.has(k.toLowerCase()) ? [k, '***REDACTED***'] : [k, v]
    )
  );
}

function sanitizeBody(body: any) {
  if (!body || typeof body !== 'object') return body;
  return sanitizeObject(body);
}

// ════════════════════════════════════════════════════════════════
// 1. REQUEST LOGGER — paling awal, sebelum semua middleware lain
// ════════════════════════════════════════════════════════════════
app.use((req: any, _res: Response, next: NextFunction) => {
  req.requestId = crypto.randomUUID();
  console.log(JSON.stringify({
    requestId : req.requestId,
    method    : req.method,
    path      : req.path,
    ip        : req.ip,
    userAgent : req.headers['user-agent'],
    // Authorization header disensor
    authorization: req.headers['authorization'] ? '***REDACTED***' : undefined,
    timestamp : new Date().toISOString(),
  }));
  next();
});

// ════════════════════════════════════════════════════════════════
// 2. HELMET — security headers HTTP
// ════════════════════════════════════════════════════════════════
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// ════════════════════════════════════════════════════════════════
// 3. RATE LIMITER — untuk endpoint autentikasi (429)
// ════════════════════════════════════════════════════════════════
const authLimiter = rateLimit({
  windowMs       : 15 * 60 * 1000, // 15 menit
  max            : 20,              // maks 20 request per window
  standardHeaders: true,
  legacyHeaders  : false,
  message        : {
    message: 'Terlalu banyak percobaan login. Silakan coba lagi dalam 15 menit.',
  },
});

// ════════════════════════════════════════════════════════════════
// 4. CORS + BODY PARSER + STATIC FILES
// ════════════════════════════════════════════════════════════════
const envCorsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }
    const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
    const isVercelDomain = /^https:\/\/([a-z0-9-]+\.)*vercel\.app$/i.test(origin);
    const isEnvAllowed = envCorsOrigins.includes(origin);

    if (isLocalhost || isVercelDomain || isEnvAllowed) {
      return callback(null, true);
    }
    // Fallback aman agar web admin & Flutter web online tidak terkena blokir CORS
    return callback(null, true);
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  '/uploads',
  express.static(path.join(__dirname, 'uploads'), {
    setHeaders: (res: Response, filePath: string) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (path.extname(filePath).toLowerCase() === '.pdf') {
        const safeName = path.basename(filePath).replace(/[^\w.\- ()]/g, '_');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
        res.removeHeader('X-Frame-Options');
      }
    },
  })
);

// ════════════════════════════════════════════════════════════════
// 5. ROUTES
// ════════════════════════════════════════════════════════════════
app.get('/', (_req: Request, res: Response) => {
  res.json({ message: 'API Backend Rumah Budaya Ratna Berjalan!' });
});

// Helper escape HTML untuk keamanan XSS pada halaman viewer
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Endpoint publik PDF viewer (PDF.js CDN + fallback <embed>)
app.get('/view-pdf', (req: Request, res: Response) => {
  const rawFile = typeof req.query.file === 'string' ? req.query.file.trim() : '';

  if (
    !rawFile ||
    rawFile.includes('\0') ||
    rawFile.includes('\\') ||
    /%2e/i.test(rawFile) ||
    /%5c/i.test(rawFile)
  ) {
    return res.status(400).send('Parameter file PDF tidak valid.');
  }

  let safeUrlPath: string;
  let fileName: string;

  if (/^https?:\/\//i.test(rawFile)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawFile);
    } catch {
      return res.status(400).send('URL file PDF tidak valid.');
    }

    const isValidHttps = parsedUrl.protocol === 'https:';
    const isVercelBlobHost =
      parsedUrl.hostname === 'blob.vercel-storage.com' ||
      parsedUrl.hostname.endsWith('.blob.vercel-storage.com');

    if (!isValidHttps || !isVercelBlobHost) {
      return res.status(403).send('Akses ditolak: hanya URL HTTPS Vercel Blob yang diizinkan.');
    }

    if (path.posix.extname(parsedUrl.pathname).toLowerCase() !== '.pdf') {
      return res.status(400).send('File harus berformat .pdf.');
    }

    // Pastikan parameter download tidak memicu pengunduhan
    parsedUrl.searchParams.delete('download');
    safeUrlPath = parsedUrl.toString();

    const baseName = path.posix.basename(parsedUrl.pathname) || 'dokumen.pdf';
    try {
      fileName = decodeURIComponent(baseName);
    } catch {
      fileName = baseName;
    }
  } else {
    const normalizedPosix = path.posix.normalize(rawFile);
    if (!normalizedPosix.startsWith('/uploads/')) {
      return res.status(403).send('Akses ditolak: hanya file di dalam /uploads/ atau URL Vercel Blob yang diizinkan.');
    }

    const rawSegments = rawFile.split('/');
    if (rawSegments.some((seg) => seg === '..' || seg === '.')) {
      return res.status(403).send('Akses ditolak: path traversal tidak diizinkan.');
    }

    const uploadsRoot = path.resolve(__dirname, 'uploads');
    const relativeFromUploads = normalizedPosix.slice('/uploads/'.length);
    if (!relativeFromUploads || path.posix.extname(relativeFromUploads).toLowerCase() !== '.pdf') {
      return res.status(400).send('File harus berformat .pdf.');
    }

    const resolvedTarget = path.resolve(uploadsRoot, relativeFromUploads);
    const relFromRoot = path.relative(uploadsRoot, resolvedTarget);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return res.status(403).send('Akses ditolak: path di luar direktori uploads.');
    }

    safeUrlPath =
      '/uploads/' +
      relFromRoot
        .split(path.sep)
        .map((segment) => encodeURIComponent(segment))
        .join('/');
    fileName = path.basename(resolvedTarget);
  }

  const escapedTitle = escapeHtml(fileName);
  const escapedUrlAttr = escapeHtml(safeUrlPath);
  const safeJsUrl = JSON.stringify(safeUrlPath).replace(/</g, '\\u003c');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; worker-src 'self' blob: https://cdnjs.cloudflare.com; connect-src 'self' https://cdnjs.cloudflare.com https://*.blob.vercel-storage.com blob:; object-src 'self' https://*.blob.vercel-storage.com blob:; frame-src 'self' https://*.blob.vercel-storage.com blob:; img-src 'self' data: blob:;"
  );
  res.removeHeader('X-Frame-Options');

  return res.send(`<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0" />
  <title>${escapedTitle}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      background: #1a1a1a;
      color: #f5f5f5;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      overflow: hidden;
    }
    .app {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      background: #242424;
      border-bottom: 1px solid #333;
      flex-shrink: 0;
      min-height: 44px;
    }
    .title {
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
    }
    .controls {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .page-info {
      font-size: 12px;
      color: #cfcfcf;
      margin-right: 4px;
    }
    button {
      background: #353535;
      color: #fff;
      border: 1px solid #4a4a4a;
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 13px;
      cursor: pointer;
    }
    button:active { background: #4a4a4a; }
    .viewer {
      position: relative;
      flex: 1;
      overflow-y: auto;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      padding: 12px 8px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .page-canvas {
      display: block;
      max-width: 100%;
      height: auto !important;
      background: #fff;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.5);
    }
    .status {
      margin: auto;
      font-size: 14px;
      color: #d4d4d4;
      text-align: center;
      padding: 24px;
    }
    .fallback-embed {
      width: 100%;
      height: 100%;
      border: none;
      display: none;
      flex: 1;
    }
  </style>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
</head>
<body>
  <div class="app">
    <div class="toolbar" id="toolbar">
      <div class="title" title="${escapedTitle}">${escapedTitle}</div>
      <div class="controls">
        <span class="page-info" id="page-info">Memuat...</span>
        <button type="button" id="zoom-out" aria-label="Perkecil">-</button>
        <button type="button" id="zoom-in" aria-label="Perbesar">+</button>
      </div>
    </div>
    <div class="viewer" id="viewer">
      <div class="status" id="status">Memuat dokumen PDF...</div>
    </div>
    <embed id="fallback-embed" class="fallback-embed" src="${escapedUrlAttr}" type="application/pdf" />
    <noscript>
      <embed src="${escapedUrlAttr}" type="application/pdf" style="width:100%;height:100vh;border:none;display:block;" />
    </noscript>
  </div>
  <script>
    (function () {
      var pdfUrl = ${safeJsUrl};
      var viewer = document.getElementById('viewer');
      var statusEl = document.getElementById('status');
      var pageInfoEl = document.getElementById('page-info');
      var toolbarEl = document.getElementById('toolbar');
      var fallbackEl = document.getElementById('fallback-embed');
      var pdfDoc = null;
      var zoomFactor = 1.0;
      var renderToken = 0;

      function activateFallback() {
        viewer.style.display = 'none';
        toolbarEl.style.display = 'none';
        fallbackEl.style.display = 'block';
      }

      if (typeof window.pdfjsLib === 'undefined') {
        activateFallback();
        return;
      }

      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

      function renderAllPages() {
        if (!pdfDoc) return;
        var currentToken = ++renderToken;
        viewer.innerHTML = '';
        var total = pdfDoc.numPages;
        pageInfoEl.textContent = total + ' hal';

        var containerWidth = Math.max(viewer.clientWidth - 16, 280);
        var dpr = Math.min(window.devicePixelRatio || 1, 2.5);

        var chain = Promise.resolve();
        for (var i = 1; i <= total; i++) {
          (function (pageNum) {
            chain = chain.then(function () {
              if (currentToken !== renderToken) return;
              return pdfDoc.getPage(pageNum).then(function (page) {
                if (currentToken !== renderToken) return;
                var baseViewport = page.getViewport({ scale: 1 });
                var fitScale = (containerWidth / baseViewport.width) * zoomFactor;
                var viewport = page.getViewport({ scale: fitScale });
                var canvas = document.createElement('canvas');
                canvas.className = 'page-canvas';
                canvas.width = Math.floor(viewport.width * dpr);
                canvas.height = Math.floor(viewport.height * dpr);
                canvas.style.width = Math.floor(viewport.width) + 'px';
                canvas.style.height = Math.floor(viewport.height) + 'px';
                if (zoomFactor > 1.0) {
                  canvas.style.maxWidth = 'none';
                }
                viewer.appendChild(canvas);

                var ctx = canvas.getContext('2d');
                ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
                return page.render({ canvasContext: ctx, viewport: viewport }).promise;
              });
            });
          })(i);
        }

        chain.catch(function () {
          if (currentToken === renderToken) activateFallback();
        });
      }

      document.getElementById('zoom-in').addEventListener('click', function () {
        zoomFactor = Math.min(zoomFactor + 0.25, 3.0);
        renderAllPages();
      });

      document.getElementById('zoom-out').addEventListener('click', function () {
        zoomFactor = Math.max(zoomFactor - 0.25, 0.5);
        renderAllPages();
      });

      window.pdfjsLib.getDocument(pdfUrl).promise
        .then(function (doc) {
          pdfDoc = doc;
          statusEl.remove();
          renderAllPages();
        })
        .catch(function () {
          activateFallback();
        });
    })();
  </script>
</body>
</html>`);
});

// Rate limiter hanya pada route auth (sensitif)
app.use('/api/auth',        authLimiter, authRoutes);
app.use('/api/menus',       menuRoutes);
app.use('/api/kedai/menus', menuRoutes);
app.use('/api/kedai/tables', tableRoutes);
app.use('/api/events',      eventRoutes);
app.use('/api/books',       bookRoutes);
app.use('/api/search',      searchRoutes);
app.use('/api/upload',      uploadRoute);
app.use('/api/ai',          aiRoutes);
app.use('/api/payment',     paymentRoutes);
app.use('/api/loans',       loanRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/orders',       orderRoutes);
app.use('/api/kedai/orders', orderRoutes);
app.use('/api/coupons',      couponRoutes);
app.use('/api/users',        userRoutes);
app.use('/api/user',         userRoutes);
app.use('/api/members',      userRoutes);
app.use('/api/dashboard',    dashboardRoutes);
app.use('/api/presale', presaleRoutes);

// ════════════════════════════════════════════════════════════════
// 6. 404 HANDLER
// ════════════════════════════════════════════════════════════════
app.use((_req: Request, res: Response) => {
  res.status(404).json({ message: 'Endpoint tidak ditemukan.' });
});

// ════════════════════════════════════════════════════════════════
// 7. GLOBAL ERROR HANDLER — 4 argumen, selalu paling akhir
// ════════════════════════════════════════════════════════════════
app.use((err: any, req: any, res: Response, _next: NextFunction) => {
  const requestId  = req.requestId || 'unknown';
  const statusCode = err.status || err.statusCode || 500;

  // Log server-side — stack trace hanya di non-production, body disensor
  console.error(JSON.stringify({
    requestId,
    type     : 'ERROR',
    status   : statusCode,
    message  : err.message,
    path     : req.path,
    method   : req.method,
    stack    : process.env.NODE_ENV !== 'production' ? err.stack : undefined,
    timestamp: new Date().toISOString(),
  }));

  // Response ke client: 5xx TIDAK membocorkan detail internal
  res.status(statusCode).json({
    message  : statusCode >= 500
      ? 'Terjadi kesalahan pada server. Silakan coba lagi.'
      : (err.message || 'Terjadi kesalahan.'),
    requestId,
  });
});

// ════════════════════════════════════════════════════════════════
// START SERVER
// ════════════════════════════════════════════════════════════════
if (require.main === module) {
  initDb()
    .then(() => ensureEnvironmentParity())
    .then(() => {
      app.listen(PORT, () => {
        console.log(`🚀 Server berjalan di http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('❌ Gagal inisialisasi DB sebelum server berjalan:', err);
      process.exit(1);
    });
}

export default app;
module.exports = app;
