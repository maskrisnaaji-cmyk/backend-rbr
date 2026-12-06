import { Request, Response } from 'express';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../config/db';
import { syncOrderStatusWithMidtrans } from './orderController';

const toItems = (items: any): any[] => {
  if (Array.isArray(items)) return items;
  if (typeof items !== 'string' || !items.trim()) return [];
  try {
    const parsed = JSON.parse(items);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
};

const itemsSummary = (items: any): string =>
  toItems(items)
    .map((item) => `${Number(item.quantity || item.qty || 1)}x ${item.name || item.title || 'Pesanan'}`)
    .join(', ');

const mapOrder = (row: RowDataPacket) => ({
  ...row,
  order_code: row.order_code || row.id,
  total_price: Number(row.total_price || 0),
  items: toItems(row.items_json || row.items),
  items_summary: row.items_summary || row.items || '',
  order_status: row.order_status || row.status || 'menunggu',
  payment_status: row.payment_status || 'UNPAID',
});

/**
 * Helper: simpan notifikasi ke DB (tidak fatal jika gagal)
 */
const saveNotification = async (
  userId: any,
  orderId: string,
  title: string,
  message: string,
  orderStatus: string
) => {
  try {
    await pool.execute(
      `INSERT INTO notifications (user_id, order_id, title, message, type, order_status, is_read)
       VALUES (?, ?, ?, ?, 'order', ?, 0)`,
      [userId || null, orderId, title, message, orderStatus]
    );
  } catch (err: any) {
    console.warn('[kedai:saveNotification] warning:', err.message);
  }
};

/** GET /api/kedai/orders */
export const getOrders = async (_req: Request, res: Response) => {
  try {
    let [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM orders ORDER BY created_at DESC, id DESC');

    // Sinkronkan order yang masih pending ke Midtrans Status API (aman untuk order tunai)
    try {
      const pendingOrders = rows
        .filter((r) => {
          const ps = String(r.payment_status || 'UNPAID').trim().toUpperCase();
          const st = String(r.status || '').trim().toLowerCase();
          return ['UNPAID', 'PENDING', ''].includes(ps) && !['batal', 'selesai', 'completed', 'done'].includes(st);
        })
        .slice(0, 20);
      if (pendingOrders.length > 0) {
        const results = await Promise.all(pendingOrders.map((o) => syncOrderStatusWithMidtrans(o)));
        if (results.some((r) => r.updatedToPaid)) {
          const [refreshed] = await pool.query<RowDataPacket[]>('SELECT * FROM orders ORDER BY created_at DESC, id DESC');
          rows = refreshed;
        }
      }
    } catch (syncErr: any) {
      console.warn('[kedai:getOrders] Midtrans sync skipped:', syncErr?.message || syncErr);
    }

    res.json({ success: true, data: rows.map(mapOrder) });
  } catch (err) {
    console.error('[kedai:getOrders]', err);
    res.status(500).json({ success: false, message: 'Gagal mengambil pesanan kedai.' });
  }
};

/** POST /api/kedai/orders */
export const createOrder = async (req: Request, res: Response) => {
  try {
    const { order_code, table_number, items, total_price, user_id, userId: bodyUserId, email } = req.body;
    // Ambil user_id dari JWT, body, atau lookup email
    let userId = (req as any).user?.id || user_id || bodyUserId || null;
    if (!userId && email) {
      const [uRows] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1',
        [String(email).trim()]
      );
      if (uRows && uRows.length > 0) userId = uRows[0].id;
    }
    const orderCode = String(order_code || `RBR-KEDAI-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '');
    const table = String(table_number || 'Meja 01');
    const orderItems = toItems(items);
    const total = Math.max(0, Math.round(Number(total_price) || 0));
    const summary = itemsSummary(orderItems) || (typeof items === 'string' ? items : 'Pesanan Kedai');

    await pool.execute(
      `INSERT INTO orders
        (id, table_number, items, total, total_price, items_json, items_summary,
         status, order_status, payment_status, time, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'menunggu', 'menunggu', 'UNPAID', 'Baru saja', ?)
       ON DUPLICATE KEY UPDATE
         table_number = VALUES(table_number), items = VALUES(items), total = VALUES(total),
         total_price = VALUES(total_price), items_json = VALUES(items_json),
         items_summary = VALUES(items_summary),
         user_id = COALESCE(user_id, VALUES(user_id))`,
      [
        orderCode,
        table,
        summary,
        `Rp ${total.toLocaleString('id-ID')}`,
        total,
        JSON.stringify(orderItems),
        summary,
        userId,
      ]
    );

    await saveNotification(
      userId,
      orderCode,
      'Pesanan Baru Dibuat',
      `Pesanan ${orderCode} (${table}) berhasil dibuat dan menunggu pembayaran.`,
      'Pesanan Dibuat'
    );

    const [rows] = await pool.execute<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [orderCode]);
    res.status(201).json({ success: true, message: 'Pesanan kedai berhasil dibuat.', data: mapOrder(rows[0]) });
  } catch (err) {
    console.error('[kedai:createOrder]', err);
    res.status(500).json({ success: false, message: 'Gagal membuat pesanan kedai.' });
  }
};

/** PATCH / PUT /api/kedai/orders/:id/status */
export const updateStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const rawStatus = String(req.body.order_status || req.body.status || '').trim().toLowerCase();

    let statusInput = '';
    let orderStatusLabel = '';
    if (['menunggu', 'pending', 'waiting', 'antri'].includes(rawStatus)) {
      statusInput = 'menunggu';
      orderStatusLabel = 'Menunggu';
    } else if (['disiapkan', 'sedang diproses', 'diproses', 'sedang disiapkan', 'proses', 'preparing', 'processing'].includes(rawStatus)) {
      statusInput = 'disiapkan';
      orderStatusLabel = 'Disiapkan';
    } else if (['diantar', 'dalam pengantaran'].includes(rawStatus)) {
      statusInput = 'diantar';
      orderStatusLabel = 'Disiapkan';
    } else if (['siap_diambil', 'siap diambil', 'siap', 'ready'].includes(rawStatus)) {
      statusInput = 'siap_diambil';
      orderStatusLabel = 'Disiapkan';
    } else if (['selesai', 'selesai dinikmati', 'completed', 'complete', 'done', 'finished'].includes(rawStatus)) {
      statusInput = 'selesai';
      orderStatusLabel = 'Selesai';
    } else if (['batal', 'cancelled', 'canceled'].includes(rawStatus)) {
      statusInput = 'batal';
      orderStatusLabel = 'Batal';
    } else {
      return res.status(400).json({ success: false, message: 'Status pesanan tidak valid.' });
    }

    const [result] = await pool.execute<ResultSetHeader>(
      'UPDATE orders SET status = ?, order_status = ?, updated_at = NOW() WHERE id = ? OR order_code = ?',
      [statusInput, orderStatusLabel, id, id]
    );
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });

    // Ambil data order untuk mendapatkan user_id
    const [rows] = await pool.execute<RowDataPacket[]>('SELECT * FROM orders WHERE id = ? OR order_code = ?', [id, id]);
    const orderRow = rows[0];
    const userId = orderRow?.user_id || null;

    // Tentukan judul & pesan notifikasi sesuai status
    let notifTitle = 'Update Status Pesanan';
    let notifMessage = `Pesanan ${id} diperbarui menjadi ${statusInput}.`;
    let notifStatus = statusInput;

    if (statusInput === 'disiapkan') {
      notifTitle = 'Pesanan Sedang Disiapkan';
      notifMessage = `Pesanan ${id} sedang diracik oleh Barista kami.`;
      notifStatus = 'Sedang Diproses';
    } else if (statusInput === 'diantar') {
      notifTitle = 'Pesanan Diantar';
      notifMessage = `Pesanan ${id} sedang diantarkan oleh staf kami.`;
      notifStatus = 'Dalam Pengantaran';
    } else if (statusInput === 'siap_diambil') {
      notifTitle = 'Pesanan Siap Diambil';
      notifMessage = `Pesanan ${id} sudah siap diambil. Silakan ke kasir.`;
      notifStatus = 'Siap Diambil';
    } else if (statusInput === 'selesai') {
      notifTitle = 'Pesanan Selesai';
      notifMessage = `Pesanan ${id} telah selesai. Terima kasih telah berkunjung ke Kedai RBR!`;
      notifStatus = 'Selesai';
    }

    await saveNotification(userId, String(id), notifTitle, notifMessage, notifStatus);

    res.json({ success: true, data: mapOrder(orderRow) });
  } catch (err) {
    console.error('[kedai:updateStatus]', err);
    res.status(500).json({ success: false, message: 'Gagal memperbarui status pesanan.' });
  }
};

/** PATCH /api/kedai/orders/:id/pay — dipakai untuk pembayaran tunai atau verifikasi mobile */
export const confirmPayment = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const [result] = await pool.execute<ResultSetHeader>(
      `UPDATE orders SET payment_status = 'PAID', order_status = 'Disiapkan', status = 'disiapkan' WHERE id = ?`,
      [id]
    );
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });

    try {
      await pool.execute(
        "UPDATE transactions SET status = 'paid', transaction_status = 'settlement', updated_at = NOW() WHERE order_id = ?",
        [id]
      );
    } catch (_) {}

    const [rows] = await pool.execute<RowDataPacket[]>('SELECT * FROM orders WHERE id = ?', [id]);
    const orderRow = rows[0];
    const userId = orderRow?.user_id || null;

    await saveNotification(
      userId,
      String(id),
      'Pembayaran Berhasil — Pesanan Disiapkan',
      `Pembayaran pesanan ${id} dikonfirmasi. Barista sedang meracik pesanan Anda.`,
      'Sedang Diproses'
    );

    res.json({ success: true, message: 'Pembayaran pesanan dikonfirmasi.', data: mapOrder(orderRow) });
  } catch (err) {
    console.error('[kedai:confirmPayment]', err);
    res.status(500).json({ success: false, message: 'Gagal mengonfirmasi pembayaran pesanan.' });
  }
};

export const deleteOrder = async (req: Request, res: Response) => {
  try {
    const [result] = await pool.execute<ResultSetHeader>('DELETE FROM orders WHERE id = ?', [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    res.json({ success: true, message: 'Pesanan berhasil dihapus.' });
  } catch (err) {
    console.error('[kedai:deleteOrder]', err);
    res.status(500).json({ success: false, message: 'Gagal menghapus pesanan.' });
  }
};

export default { getOrders, createOrder, updateStatus, confirmPayment, deleteOrder };
