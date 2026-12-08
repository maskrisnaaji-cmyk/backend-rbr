import { Request, Response } from 'express';
import pool from '../config/db';
import {
  getAllMembers,
  getUserById,
  isUserVerifiedValue,
  updateUserVerification,
  deleteUserById,
} from '../models/userModel';
import { syncOrderStatusWithMidtrans } from './orderController';
import { syncTicketStatusWithMidtrans } from './paymentController';
import { extractUserId } from '../middleware/authMiddleware';

/**
 * GET /api/users & GET /api/members
 * Mengambil daftar user (role = 'user') beserta total riwayat aktivitasnya
 * (gabungan pesanan kedai, tiket acara budaya, dan peminjaman buku sebagai visit_count).
 */
export async function getUsers(req: Request, res: Response) {
  try {
    const rows: any[] = await getAllMembers();
    const members = rows.map((u: any) => {
      const visitCount = Number(u.visit_count) || 0;
      const isVerified = isUserVerifiedValue(u.is_verified);
      return {
        id: Number(u.id),
        name: u.name,
        email: u.email,
        phone: u.phone || null,
        role: u.role === 'admin' ? 'Admin' : (visitCount >= 20 ? 'Member VIP' : 'Member Reguler'),
        raw_role: u.role,
        is_verified: isVerified ? 1 : 0,
        status: isVerified ? 'Terverifikasi' : 'Menunggu Verifikasi',
        visit_count: visitCount,
        visits: `${visitCount}x Kunjungan`,
        createdAt: u.createdAt,
      };
    });

    res.json(members);
  } catch (err: any) {
    console.error('[getUsers]', err);
    res.status(500).json({ message: 'Gagal mengambil data anggota/pengguna.' });
  }
}

/**
 * PATCH /api/users/:id/verify & PATCH /api/members/:id/verify
 * Mengubah status is_verified (true/false) untuk akun user.
 */
export async function verifyUser(req: Request, res: Response) {
  try {
    const id = String(req.params.id);
    const { is_verified } = req.body;

    const userRows = await getUserById(id);
    if (!userRows || userRows.length === 0) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    let newStatus: number;
    if (is_verified !== undefined) {
      newStatus = (is_verified === true || is_verified === 1 || String(is_verified) === '1' || String(is_verified) === 'true') ? 1 : 0;
    } else {
      const current = userRows[0].is_verified;
      newStatus = (current === 1 || current === true || Number(current) === 1) ? 0 : 1;
    }

    await updateUserVerification(id, newStatus);

    res.json({
      success: true,
      message: `Status verifikasi pengguna berhasil diubah menjadi ${newStatus === 1 ? 'Terverifikasi' : 'Menunggu Verifikasi'}.`,
      data: {
        id: Number(id),
        is_verified: newStatus,
        status: newStatus === 1 ? 'Terverifikasi' : 'Menunggu Verifikasi',
      },
    });
  } catch (err: any) {
    console.error('[verifyUser]', err);
    res.status(500).json({ message: 'Gagal memperbarui status verifikasi pengguna.' });
  }
}

/**
 * DELETE /api/users/:id & DELETE /api/members/:id
 * Menghapus akun user berdasarkan id.
 */
export async function deleteUser(req: Request, res: Response) {
  try {
    const id = String(req.params.id);
    const userRows = await getUserById(id);
    if (!userRows || userRows.length === 0) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    await deleteUserById(id);
    res.json({
      success: true,
      message: 'Akun pengguna berhasil dihapus.',
    });
  } catch (err: any) {
    console.error('[deleteUser]', err);
    res.status(500).json({ message: 'Gagal menghapus akun pengguna.' });
  }
}

/**
 * GET /api/users/profile & GET /api/members/profile
 * Mengambil detail profil pengguna yang sedang login beserta statistik riil dari MySQL.
 */
export async function getProfile(req: Request, res: Response) {
  try {
    const authUser = (req as any).user;
    const userId = authUser?.id ?? authUser?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Token tidak valid atau pengguna tidak terautentikasi.' });
    }

    const userRows = await getUserById(String(userId));
    if (!userRows || userRows.length === 0) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    const u = userRows[0];
    const isVerified = isUserVerifiedValue(u.is_verified);

    let bukuPinjamCount = 0;
    let agendaBudayaCount = 0;
    const koleksiSukaCount = 0;
    const ulasanCount = 0;

    try {
      const [loanRows]: any = await pool.query(
        'SELECT COALESCE(COUNT(*), 0) AS total FROM book_loans WHERE user_id = ?',
        [userId]
      );
      bukuPinjamCount = Number(loanRows?.[0]?.total ?? 0);
    } catch (loanErr) {
      console.error('[getProfile][book_loans]', loanErr);
      bukuPinjamCount = 0;
    }

    try {
      const [ticketRows]: any = await pool.query(
        'SELECT COALESCE(COUNT(*), 0) AS total FROM ticket_transactions WHERE user_id = ?',
        [userId]
      );
      agendaBudayaCount = Number(ticketRows?.[0]?.total ?? 0);
    } catch (ticketErr) {
      console.error('[getProfile][ticket_transactions]', ticketErr);
      agendaBudayaCount = 0;
    }

    res.json({
      id: Number(u.id),
      name: u.name,
      email: u.email,
      phone: u.phone || null,
      role: u.role,
      is_verified: isVerified ? 1 : 0,
      verified: isVerified,
      status: isVerified ? 'Terverifikasi' : 'Menunggu Verifikasi',
      buku_pinjam_count: bukuPinjamCount,
      agenda_budaya_count: agendaBudayaCount,
      koleksi_suka_count: koleksiSukaCount,
      ulasan_count: ulasanCount,
    });
  } catch (err: any) {
    console.error('[getProfile]', err);
    res.status(500).json({ message: 'Gagal mengambil profil pengguna.' });
  }
}

/**
 * GET /api/users/realtime-profile?email=...&userId=...&name=...
 * Mengambil profil realtime pengguna beserta statistik dan riwayat aktivitasnya.
 * Mendukung login Email/Password, Register baru, dan Google Sign-In (auto-insert jika belum ada).
 */
export async function getRealtimeProfile(req: Request, res: Response) {
  try {
    const rawUserId = req.query.userId ? String(req.query.userId).trim() : '';
    const rawEmail = req.query.email ? String(req.query.email).trim() : '';
    const rawName = req.query.name ? String(req.query.name).trim() : '';

    if (!rawUserId && !rawEmail) {
      return res.status(400).json({ message: 'Parameter email atau userId wajib diisi.' });
    }

    let userRow: any = null;

    if (rawUserId) {
      const [rows]: any = await pool.query(
        'SELECT id, name, email, phone, role, is_verified FROM users WHERE id = ? LIMIT 1',
        [rawUserId]
      );
      if (rows && rows.length > 0) {
        userRow = rows[0];
      }
    }

    if (!userRow && rawEmail) {
      const [rows]: any = await pool.query(
        'SELECT id, name, email, phone, role, is_verified FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) ORDER BY id ASC LIMIT 1',
        [rawEmail]
      );
      if (rows && rows.length > 0) {
        userRow = rows[0];
      }
    }

    // Auto-insert user baru jika login via Google mengirim email & name yang belum ada
    if (!userRow && rawEmail && rawName) {
      let insertResult: any = null;
      try {
        const [result]: any = await pool.query(
          'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
          [rawName, rawEmail, 'GOOGLE_OAUTH', 'member']
        );
        insertResult = result;
      } catch {
        // Fallback jika kolom role menggunakan ENUM('admin', 'user')
        const [result]: any = await pool.query(
          'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
          [rawName, rawEmail, 'GOOGLE_OAUTH', 'user']
        );
        insertResult = result;
      }

      const newId = insertResult?.insertId;
      if (newId) {
        const [newRows]: any = await pool.query(
          'SELECT id, name, email, phone, role, is_verified FROM users WHERE id = ? LIMIT 1',
          [newId]
        );
        if (newRows && newRows.length > 0) {
          userRow = newRows[0];
        }
      }
    }

    if (!userRow) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    const userId = Number(userRow.id);
    const userEmail = String(userRow.email || rawEmail || '');
    const memberCode = `RBR-${userId}`;

    // 1. Peminjaman buku (book_loans JOIN books)
    let borrowings: any[] = [];
    let borrowedCount = 0;
    try {
      const [loanRows]: any = await pool.query(
        `SELECT bl.*, b.id AS book_id, b.cover_image, b.category, b.synopsis, b.year
         FROM book_loans bl
         LEFT JOIN books b ON bl.book_code = b.code
         WHERE bl.member_id = ? OR LOWER(TRIM(bl.member_email)) = LOWER(TRIM(?))
         ORDER BY bl.created_at DESC`,
        [userId, userEmail]
      );
      borrowings = Array.isArray(loanRows) ? loanRows : [];
      borrowedCount = borrowings.length;
    } catch (err) {
      console.error('[getRealtimeProfile][book_loans]', err);
    }

    // 2. Buku favorit (tabel opsional)
    let favorites: any[] = [];
    let favoriteCount = 0;
    try {
      const [favRows]: any = await pool.query(
        `SELECT f.*, b.title, b.author, b.cover_image, b.category, b.code
         FROM favorites f
         LEFT JOIN books b ON f.book_id = b.id
         WHERE f.user_id = ?
         ORDER BY f.created_at DESC`,
        [userId]
      );
      favorites = Array.isArray(favRows) ? favRows : [];
      favoriteCount = favorites.length;
    } catch (err) {
      console.error('[getRealtimeProfile][favorites]', err);
    }

    // 3. Ulasan buku (tabel opsional)
    let reviews: any[] = [];
    let reviewCount = 0;
    let avgRating = 0;
    let totalLikes = 0;
    try {
      const [revRows]: any = await pool.query(
        `SELECT r.*, b.title, b.author, b.cover_image, b.code
         FROM reviews r
         LEFT JOIN books b ON r.book_id = b.id
         WHERE r.user_id = ?
         ORDER BY r.created_at DESC`,
        [userId]
      );
      reviews = Array.isArray(revRows) ? revRows : [];
      reviewCount = reviews.length;
      if (reviewCount > 0) {
        const sumRating = reviews.reduce((acc, r) => acc + (Number(r.rating) || 0), 0);
        avgRating = Number((sumRating / reviewCount).toFixed(2));
        totalLikes = reviews.reduce((acc, r) => acc + (Number(r.likes_count ?? r.likes ?? 0) || 0), 0);
      }
    } catch (err) {
      console.error('[getRealtimeProfile][reviews]', err);
    }

    // 4. Pesanan kedai (orders)
    let orders: any[] = [];
    try {
      let [orderRows]: any = await pool.query(
        `SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC`,
        [userId]
      );
      if (Array.isArray(orderRows) && orderRows.length > 0) {
        try {
          const pendingOrders = orderRows
            .filter((o: any) => {
              const ps = String(o.payment_status || 'UNPAID').trim().toUpperCase();
              const st = String(o.status || '').trim().toLowerCase();
              return ['UNPAID', 'PENDING', ''].includes(ps) && !['batal', 'selesai', 'completed', 'done'].includes(st);
            })
            .slice(0, 15);
          if (pendingOrders.length > 0) {
            const syncResults = await Promise.all(
              pendingOrders.map((o: any) => syncOrderStatusWithMidtrans(o))
            );
            if (syncResults.some((r) => r.updatedToPaid)) {
              const [refreshedOrders]: any = await pool.query(
                `SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC`,
                [userId]
              );
              orderRows = refreshedOrders;
            }
          }
        } catch (syncErr: any) {
          console.warn('[getRealtimeProfile][orders-sync]', syncErr?.message || syncErr);
        }
      }
      orders = (Array.isArray(orderRows) ? orderRows : []).map((o: any) => {
        let parsedItems: any = [];
        const rawItems = o.items_json || o.items;
        if (typeof rawItems === 'string') {
          try {
            parsedItems = JSON.parse(rawItems);
          } catch {
            parsedItems = rawItems;
          }
        } else if (rawItems) {
          parsedItems = rawItems;
        }
        return {
          ...o,
          items: parsedItems,
        };
      });
    } catch (err) {
      console.error('[getRealtimeProfile][orders]', err);
    }

    // 5. Tiket agenda budaya (ticket_transactions JOIN events)
    let tickets: any[] = [];
    let eventCount = 0;
    try {
      const [ticketRows]: any = await pool.query(
        `SELECT tt.*, e.title AS event_title, e.date AS event_date, e.time AS event_time,
                e.location AS event_location, e.image AS event_image, e.category AS event_category,
                e.description AS event_description
         FROM ticket_transactions tt
         LEFT JOIN events e ON tt.event_id = e.id
         WHERE tt.user_id = ? OR LOWER(TRIM(tt.customer_email)) = LOWER(TRIM(?))
         ORDER BY tt.created_at DESC`,
        [userId, userEmail]
      );
      if (Array.isArray(ticketRows) && ticketRows.length > 0) {
        try {
          const pendingTickets = ticketRows
            .filter((t: any) => {
              const st = String(t.status || '').trim().toLowerCase();
              return ['menunggu pembayaran', 'pending', 'unpaid', ''].includes(st) && t.order_id;
            })
            .slice(0, 15);
          if (pendingTickets.length > 0) {
            await Promise.all(pendingTickets.map((t: any) => syncTicketStatusWithMidtrans(t)));
          }
        } catch (syncErr: any) {
          console.warn('[getRealtimeProfile][tickets-sync]', syncErr?.message || syncErr);
        }
      }
      tickets = (Array.isArray(ticketRows) ? ticketRows : []).map((t: any) => ({
        ...t,
        ticket_code: t.ticket_code || `#TKT-${String(t.id).padStart(4, '0')}`,
        nama_pemesan: t.customer_name || '',
        email_pemesan: t.customer_email || '',
        no_whatsapp: t.customer_phone || '',
        customer_phone: t.customer_phone || '',
        jenis_tiket: t.tier_name || 'Reguler',
        tier_name: t.tier_name || 'Reguler',
        schedule: [t.event_date, t.event_time].filter(Boolean).join(' ').trim(),
        total: Number(t.amount || 0),
      }));
      eventCount = tickets.length;
    } catch (err) {
      console.error('[getRealtimeProfile][ticket_transactions]', err);
    }

    const userIsVerified = isUserVerifiedValue(userRow.is_verified);

    res.json({
      user: {
        id: userId,
        name: userRow.name,
        email: userEmail,
        phone: userRow.phone || null,
        role: userRow.role || 'user',
        is_verified: userIsVerified ? 1 : 0,
        verified: userIsVerified,
        status: userIsVerified ? 'Terverifikasi' : 'Menunggu Verifikasi',
        member_code: memberCode,
      },
      stats: {
        borrowedCount,
        eventCount,
        favoriteCount,
        reviewCount,
      },
      borrowings,
      favorites,
      reviews,
      avgRating,
      totalLikes,
      orders,
      tickets,
    });
  } catch (err: any) {
    console.error('[getRealtimeProfile]', err);
    res.status(500).json({ message: 'Gagal mengambil profil realtime pengguna.' });
  }
}

/**
 * POST /api/users/favorites/toggle
 * Menambah atau menghapus buku favorit user berdasarkan email.
 */
export async function toggleFavorite(req: Request, res: Response) {
  try {
    const email = req.body.email ? String(req.body.email).trim() : '';
    const bookId = req.body.bookId ?? req.body.book_id;

    if (!email || !bookId) {
      return res.status(400).json({ message: 'email dan bookId wajib diisi.' });
    }

    const [userRows]: any = await pool.query(
      'SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1',
      [email]
    );
    if (!userRows || userRows.length === 0) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    const userId = Number(userRows[0].id);
    const [existing]: any = await pool.query(
      'SELECT id FROM favorites WHERE user_id = ? AND book_id = ? LIMIT 1',
      [userId, bookId]
    );

    if (existing && existing.length > 0) {
      await pool.query('DELETE FROM favorites WHERE user_id = ? AND book_id = ?', [userId, bookId]);
      return res.json({ success: true, isFavorite: false, message: 'Buku dihapus dari favorit.' });
    }

    await pool.query('INSERT INTO favorites (user_id, book_id) VALUES (?, ?)', [userId, bookId]);
    res.status(201).json({ success: true, isFavorite: true, message: 'Buku ditambahkan ke favorit.' });
  } catch (err: any) {
    console.error('[toggleFavorite]', err);
    res.status(500).json({ message: 'Gagal memperbarui favorit buku.' });
  }
}

/**
 * POST /api/users/reviews
 * Menyimpan ulasan buku user berdasarkan email.
 */
export async function createReview(req: Request, res: Response) {
  try {
    const email = req.body.email ? String(req.body.email).trim() : '';
    const bookId = req.body.bookId ?? req.body.book_id;
    const rating = Number(req.body.rating);
    const comment = req.body.comment ? String(req.body.comment).trim() : '';

    if (!email || !bookId || !Number.isFinite(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'email, bookId, dan rating (1-5) wajib diisi.' });
    }

    const [userRows]: any = await pool.query(
      'SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1',
      [email]
    );
    if (!userRows || userRows.length === 0) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    const userId = Number(userRows[0].id);
    const [result]: any = await pool.query(
      'INSERT INTO reviews (user_id, book_id, rating, comment) VALUES (?, ?, ?, ?)',
      [userId, bookId, rating, comment]
    );

    res.status(201).json({
      success: true,
      message: 'Ulasan berhasil disimpan.',
      data: { id: result?.insertId, user_id: userId, book_id: bookId, rating, comment },
    });
  } catch (err: any) {
    console.error('[createReview]', err);
    res.status(500).json({ message: 'Gagal menyimpan ulasan buku.' });
  }
}

/**
 * PUT/PATCH /api/users/profile & /api/members/profile
 * Memperbarui nama (dan/atau email) profil pengguna yang sedang login (email maupun Google).
 */
export async function updateProfile(req: Request, res: Response) {
  try {
    const newName = req.body.name ? String(req.body.name).trim() : '';
    const newEmail = req.body.email ? String(req.body.email).trim() : '';
    const currentEmail = req.body.currentEmail
      ? String(req.body.currentEmail).trim()
      : newEmail;
    const authUser = (req as any).user;
    const tokenUserId = extractUserId(req as any);
    const tokenEmail = authUser?.email ? String(authUser.email).trim() : '';

    if (!newName) {
      return res.status(400).json({ message: 'Nama lengkap wajib diisi.' });
    }

    let userRow: any = null;

    if (tokenUserId) {
      const [rows]: any = await pool.query(
        'SELECT id, name, email, phone, role, is_verified FROM users WHERE id = ? LIMIT 1',
        [tokenUserId]
      );
      if (rows && rows.length > 0) {
        userRow = rows[0];
      }
    }

    const lookupEmail = currentEmail || tokenEmail;
    if (!userRow && lookupEmail) {
      const [rows]: any = await pool.query(
        'SELECT id, name, email, phone, role, is_verified FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) ORDER BY id ASC LIMIT 1',
        [lookupEmail]
      );
      if (rows && rows.length > 0) {
        userRow = rows[0];
      }
    }

    // Jika akun Google belum tercatat di MySQL, auto-insert dengan nama baru
    if (!userRow && lookupEmail) {
      let insertResult: any = null;
      try {
        const [result]: any = await pool.query(
          'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
          [newName, newEmail || lookupEmail, 'GOOGLE_OAUTH', 'member']
        );
        insertResult = result;
      } catch {
        const [result]: any = await pool.query(
          'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
          [newName, newEmail || lookupEmail, 'GOOGLE_OAUTH', 'user']
        );
        insertResult = result;
      }

      if (insertResult?.insertId) {
        const [newRows]: any = await pool.query(
          'SELECT id, name, email, phone, role, is_verified FROM users WHERE id = ? LIMIT 1',
          [insertResult.insertId]
        );
        if (newRows && newRows.length > 0) {
          userRow = newRows[0];
        }
      }
    }

    if (!userRow) {
      return res.status(404).json({ message: 'Pengguna tidak ditemukan.' });
    }

    const userId = Number(userRow.id);
    const existingEmail = String(userRow.email || '').trim();
    const shouldUpdateEmail =
      Boolean(newEmail) &&
      newEmail.toLowerCase() !== existingEmail.toLowerCase();

    if (shouldUpdateEmail) {
      const [conflictRows]: any = await pool.query(
        'SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) AND id <> ? LIMIT 1',
        [newEmail, userId]
      );
      if (conflictRows && conflictRows.length > 0) {
        return res.status(409).json({
          message: 'Alamat email sudah digunakan oleh akun lain.',
        });
      }
      await pool.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [
        newName,
        newEmail,
        userId,
      ]);
    } else {
      await pool.query('UPDATE users SET name = ? WHERE id = ?', [
        newName,
        userId,
      ]);
    }

    const [updatedRows]: any = await pool.query(
      'SELECT id, name, email, phone, role, is_verified FROM users WHERE id = ? LIMIT 1',
      [userId]
    );
    const updated = updatedRows?.[0] || {
      id: userId,
      name: newName,
      email: shouldUpdateEmail ? newEmail : existingEmail,
      phone: userRow.phone || null,
      role: userRow.role || 'user',
      is_verified: userRow.is_verified ?? 0,
    };

    res.json({
      success: true,
      message: 'Profil berhasil diperbarui.',
      user: {
        id: Number(updated.id),
        name: updated.name,
        email: updated.email,
        phone: updated.phone || null,
        role: updated.role,
        is_verified: isUserVerifiedValue(updated.is_verified) ? 1 : 0,
        member_code: `RBR-${updated.id}`,
      },
    });
  } catch (err: any) {
    console.error('[updateProfile]', err);
    res.status(500).json({ message: 'Gagal memperbarui profil pengguna.' });
  }
}

module.exports = {
  getUsers,
  getProfile,
  getRealtimeProfile,
  updateProfile,
  toggleFavorite,
  createReview,
  verifyUser,
  deleteUser,
};
