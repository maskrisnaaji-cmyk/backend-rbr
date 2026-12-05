import express from 'express';
import {
  getUsers,
  getProfile,
  getRealtimeProfile,
  toggleFavorite,
  createReview,
  verifyUser,
  deleteUser,
} from '../controllers/userController';
import { verifyToken } from '../middleware/authMiddleware';

const router = express.Router();

// GET /api/users/realtime-profile — Profil realtime berdasarkan email atau userId
router.get('/realtime-profile', getRealtimeProfile);

// POST /api/users/favorites/toggle — Tambah/hapus buku favorit berdasarkan email
router.post('/favorites/toggle', toggleFavorite);

// POST /api/users/reviews — Simpan ulasan buku berdasarkan email
router.post('/reviews', createReview);

// GET /api/users/profile & GET /api/members/profile — Profil pengguna yang sedang login
router.get('/profile', verifyToken, getProfile);

// GET /api/users & GET /api/members — Daftar member komunitas (role = 'user')
router.get('/', getUsers);

// PATCH /api/users/:id/verify & PATCH /api/members/:id/verify — Verifikasi member
router.patch('/:id/verify', verifyUser);

// DELETE /api/users/:id & DELETE /api/members/:id — Hapus member
router.delete('/:id', deleteUser);

export default router;
module.exports = router;
