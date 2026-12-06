import express, { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { optionalVerifyToken } from '../middleware/authMiddleware';
import {
  getAllEvents,
  getEventById,
  createEvent,
  updateEvent,
  patchEventStatus,
  bookEvent,
  deleteEvent,
  createWorkshopProposal,
  approveEvent,
  rejectEvent,
  getEventTicketDetail,
  cancelEventTicket,
} from '../controllers/eventController';

const router = express.Router();

const WORKSHOP_POSTER_DIR = path.join(__dirname, '..', 'uploads', 'workshops');
const ALLOWED_POSTER_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_POSTER_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const workshopPosterStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    if (!fs.existsSync(WORKSHOP_POSTER_DIR)) {
      fs.mkdirSync(WORKSHOP_POSTER_DIR, { recursive: true });
    }
    cb(null, WORKSHOP_POSTER_DIR);
  },
  filename: (_req, file, cb) => {
    const rawExt = path.extname(file.originalname).toLowerCase();
    const ext = ALLOWED_POSTER_EXT.has(rawExt) ? rawExt : '.jpg';
    const baseName = path
      .basename(file.originalname, rawExt)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
    cb(null, `workshop-${uniqueSuffix}-${baseName || 'poster'}${ext}`);
  },
});

const workshopPosterMulter = multer({
  storage: workshopPosterStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const validExt = ALLOWED_POSTER_EXT.has(ext);
    const validMime = ALLOWED_POSTER_MIME.has(file.mimetype);
    if (!validExt && !validMime) {
      const err: any = new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname);
      err.message = 'Format poster harus berupa JPG, JPEG, PNG, atau WEBP.';
      return cb(err);
    }
    cb(null, true);
  },
});

const uploadWorkshopPosterOptional = (req: Request, res: Response, next: NextFunction) => {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('multipart/form-data')) {
    return next();
  }

  workshopPosterMulter.fields([
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
    { name: 'poster', maxCount: 1 },
    { name: 'banner_image', maxCount: 1 },
  ])(req, res, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ message: 'Ukuran gambar poster maksimal 5 MB.' });
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: err.message || 'Format gambar poster harus JPG, PNG, atau WEBP.' });
      }
      return res.status(400).json({ message: err.message || 'Gagal memproses file gambar poster.' });
    }

    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    if (files) {
      const picked =
        files['image']?.[0] ||
        files['file']?.[0] ||
        files['poster']?.[0] ||
        files['banner_image']?.[0];
      if (picked) {
        req.file = picked;
      }
    }

    next();
  });
};

// REST API Agenda / Events
router.get('/', getAllEvents);
router.post('/workshop-proposal', optionalVerifyToken, uploadWorkshopPosterOptional, createWorkshopProposal);
router.put('/:id/approve', approveEvent);
router.put('/:id/reject', rejectEvent);
router.get('/tickets/:orderId', getEventTicketDetail); // Ambil detail tiket beserta pemesan & tier
router.get('/:id', getEventById);
router.post('/', createEvent);
router.put('/:id', updateEvent);
router.patch('/:id/status', patchEventStatus);  // Admin: toggle Tiket Tersedia/Penuh
router.post('/:id/book', bookEvent);            // Mobile: pesan tiket (kunci tier & potong kuota)
router.post('/tickets/:orderId/cancel', cancelEventTicket); // Batalkan tiket & kembalikan kuota
router.post('/:id/cancel', cancelEventTicket);
router.delete('/:id', deleteEvent);

export default router;
