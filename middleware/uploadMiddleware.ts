import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';

export const MAX_PDF_SIZE = 10 * 1024 * 1024; // 10 MB
export const EFAKSIMILI_DIR = path.join(__dirname, '..', 'uploads', 'efaksimili');

// Pastikan folder penyimpanan uploads/efaksimili selalu tersedia
if (!fs.existsSync(EFAKSIMILI_DIR)) {
  fs.mkdirSync(EFAKSIMILI_DIR, { recursive: true });
}

// Konfigurasi Multer diskStorage untuk menyimpan file PDF secara lokal
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    if (!fs.existsSync(EFAKSIMILI_DIR)) {
      fs.mkdirSync(EFAKSIMILI_DIR, { recursive: true });
    }
    cb(null, EFAKSIMILI_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.pdf';
    const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    cb(null, `efaksimili-${uniqueSuffix}-${baseName}${ext}`);
  },
});

const pdfMulter = multer({
  storage,
  limits: { fileSize: MAX_PDF_SIZE },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const isPdfMime = file.mimetype === 'application/pdf';
    const isPdfExt = ext === '.pdf';

    if (!isPdfMime && !isPdfExt) {
      const err: any = new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname);
      err.message = 'Hanya file dokumen PDF (application/pdf) yang diperbolehkan.';
      return cb(err);
    }
    cb(null, true);
  },
});

/**
 * Normalisasi path/URL upload agar selalu memakai forward slash ('/')
 * dan konsisten lintas OS (Windows/macOS/Linux).
 */
export const normalizeUploadUrl = (value: string): string => {
  if (!value) return value;
  const posix = value.replace(/\\/g, '/');
  if (/^https?:\/\//i.test(posix)) {
    return posix;
  }
  const uploadsIdx = posix.toLowerCase().indexOf('/uploads/');
  if (uploadsIdx !== -1) {
    return posix.slice(uploadsIdx);
  }
  if (/^uploads\//i.test(posix)) {
    return `/${posix}`;
  }
  return posix;
};

/**
 * Helper untuk menyusun URL publik lengkap untuk file E-Faksimili yang diunggah
 */
export const getPublicEfaksimiliUrl = (req: Request, filename: string): string => {
  const protocol = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  const host = req.get('host') || `localhost:${process.env.PORT || 5000}`;
  const safeFilename = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return normalizeUploadUrl(`${protocol}://${host}/uploads/efaksimili/${safeFilename}`);
};

/**
 * Middleware untuk upload E-Faksimili wajib / khusus (misal POST /api/books/upload-efaksimili)
 * Menerima file pada field 'file', 'efaksimili', atau 'pdf'
 */
export const uploadEfaksimiliPdf = (req: Request, res: Response, next: NextFunction) => {
  pdfMulter.fields([
    { name: 'file', maxCount: 1 },
    { name: 'efaksimili', maxCount: 1 },
    { name: 'pdf', maxCount: 1 },
  ])(req, res, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ message: 'Ukuran file PDF maksimal 10 MB.' });
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: err.message || 'Format file harus berupa PDF.' });
      }
      return res.status(400).json({ message: err.message || 'Gagal memproses file upload.' });
    }

    // Normalisasikan file yang diunggah ke req.file
    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    if (files) {
      if (files['file'] && files['file'][0]) {
        req.file = files['file'][0];
      } else if (files['efaksimili'] && files['efaksimili'][0]) {
        req.file = files['efaksimili'][0];
      } else if (files['pdf'] && files['pdf'][0]) {
        req.file = files['pdf'][0];
      }
    }

    next();
  });
};

/**
 * Middleware upload opsional untuk endpoint Create/Update Buku
 * Jika ada file PDF yang disertakan (multipart/form-data), file akan disimpan.
 * Jika tidak ada file (misal JSON atau multipart tanpa file PDF), request tetap diteruskan.
 */
export const uploadEfaksimiliOptional = (req: Request, res: Response, next: NextFunction) => {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('multipart/form-data')) {
    return next();
  }

  uploadEfaksimiliPdf(req, res, next);
};
