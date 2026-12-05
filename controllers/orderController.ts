import { Request, Response } from 'express';
import pool from '../config/db';
import {
  getAllOrdersQuery,
  getOrderByIdOrCode,
  insertOrUpdateOrder,
  payOrderById,
  updateOrderStatusById,
  deleteOrderByIdOrCode,
} from '../models/orderModel';
import { createUserNotification } from '../models/notificationModel';
import { AuthRequest, extractUserId } from '../middleware/authMiddleware';
import { normalizeTableNumber, occupyTableForOrder, releaseTableIfNoActiveOrders } from '../models/tableModel';
import { formatMidtransPaymentMethod } from './paymentController';

const CASH_PAYMENT_METHODS = [
  'cash',
  'kasir',
  'tunai',
  'bayar di kasir',
  'pay_at_cashier',
];

const isCashPaymentMethod = (value: unknown) =>
  CASH_PAYMENT_METHODS.includes(String(value || '').trim().toLowerCase());

// ─── Helper: Auto-expire order kedai yang sudah melewati 30 menit ─────────────
export async function autoExpireKedaiOrders() {
  try {
    await pool.query(`
      UPDATE orders
      SET payment_status = 'EXPIRED',
          order_status = 'Batal (Kedaluwarsa)',
          status = 'batal',
          updated_at = NOW()
      WHERE payment_status = 'UNPAID'
        AND LOWER(COALESCE(payment_method, '')) NOT IN ('cash', 'kasir', 'tunai', 'bayar di kasir', 'pay_at_cashier')
        AND (
          (expired_at IS NOT NULL AND expired_at < NOW())
          OR (expired_at IS NULL AND created_at < NOW() - INTERVAL 30 MINUTE)
        )
    `);
  } catch (err: any) {
    console.warn('[autoExpireKedaiOrders] Warning:', err.message);
  }
}

/**
 * Normalisasi items menjadi array terstruktur: [ { name, qty, price }, ... ]
 */
export function normalizeItems(items: any): any[] {
  if (!items) return [];
  if (Array.isArray(items)) {
    return items.map((it) => {
      if (typeof it === 'string') {
        const match = it.match(/^(\d+)x?\s*(.+)$/i);
        if (match) {
          return { name: match[2].trim(), qty: parseInt(match[1], 10) || 1, price: 0 };
        }
        return { name: it.trim(), qty: 1, price: 0 };
      }
      if (typeof it === 'object' && it !== null) {
        return {
          name: it.name || it.title || it.item || 'Item Kedai',
          qty: Number(it.qty || it.quantity || 1),
          price: Number(it.price || 0),
        };
      }
      return { name: String(it), qty: 1, price: 0 };
    });
  }
  if (typeof items === 'string') {
    try {
      const parsed = JSON.parse(items);
      if (Array.isArray(parsed)) return normalizeItems(parsed);
    } catch (_) {}
    return items.split(',').map((it) => {
      const trimmed = it.trim();
      const match = trimmed.match(/^(\d+)x?\s*(.+)$/i);
      if (match) {
        return { name: match[2].trim(), qty: parseInt(match[1], 10) || 1, price: 0 };
      }
      return { name: trimmed, qty: 1, price: 0 };
    });
  }
  return [];
}

/**
 * Format data order dari database ke response JSON standar
 */
export function formatOrderRow(row: any) {
  if (!row) return null;

  let itemsArr: any[] = [];
  try {
    if (typeof row.items === 'string') {
      const parsed = JSON.parse(row.items);
      if (Array.isArray(parsed)) {
        itemsArr = parsed;
      } else {
        itemsArr = normalizeItems(row.items);
      }
    } else if (Array.isArray(row.items)) {
      itemsArr = row.items;
    }
  } catch (_) {
    itemsArr = normalizeItems(row.items);
  }

  const itemsSummary = itemsArr.length > 0
    ? itemsArr.map((i: any) => `${i.qty || 1}x ${i.name}`).join(', ')
    : (typeof row.items === 'string' ? row.items : '');

  const totalPrice = Number(row.total_price) ||
    Number(String(row.total || '0').replace(/[^0-9]/g, '')) || 0;

  const now = new Date();
  const createdAt = row.created_at ? new Date(row.created_at) : null;
  const expiredAt = row.expired_at
    ? new Date(row.expired_at)
    : (createdAt ? new Date(createdAt.getTime() + 30 * 60 * 1000) : null);

  const isPaid = (row.payment_status || 'UNPAID').toUpperCase() === 'PAID';
  const isCash = isCashPaymentMethod(row.payment_method);
  const isExpired = !isPaid && !isCash && expiredAt ? now.getTime() > expiredAt.getTime() : false;
  const remainingSeconds = !isPaid && expiredAt && !isExpired
    ? Math.max(0, Math.floor((expiredAt.getTime() - now.getTime()) / 1000))
    : 0;

  let paymentStatus = (row.payment_status || 'UNPAID').toUpperCase();
  if (isExpired && paymentStatus === 'UNPAID') {
    paymentStatus = 'EXPIRED';
  }

  let orderStatus = row.order_status || (
    row.status === 'disiapkan' ? 'Disiapkan' :
    row.status === 'selesai' ? 'Selesai' : 'Menunggu'
  );
  if (isExpired && (orderStatus === 'Menunggu' || row.status === 'menunggu')) {
    orderStatus = 'Batal (Kedaluwarsa)';
  }

  return {
    id: row.id,
    order_code: row.order_code || row.id,
    order_type: row.order_type || 'DINE IN',
    table_number: row.table_number || null,
    table: row.table_number || null, // alias untuk komponen UI yang memakai .table
    items: itemsArr,                     // array objek { name, qty, price }
    items_summary: itemsSummary,         // ringkasan string ramah UI
    total_price: totalPrice,
    total: row.total || `Rp ${totalPrice.toLocaleString('id-ID')}`,
    payment_status: paymentStatus,       // 'UNPAID' | 'PAID' | 'EXPIRED'
    order_status: orderStatus,           // 'Menunggu' | 'Disiapkan' | 'Selesai' | 'Batal (Kedaluwarsa)'
    status: orderStatus.toLowerCase(),   // 'menunggu' | 'disiapkan' | 'selesai' | 'batal'
    payment_method: row.payment_method || 'Kasir',
    time: row.time || 'Baru saja',
    created_at: createdAt ? createdAt.toISOString() : null,
    expired_at: expiredAt ? expiredAt.toISOString() : null,
    expiry_duration_seconds: 1800,
    is_expired: isExpired,
    remaining_seconds: remainingSeconds,
  };
}

/**
 * GET /api/kedai/orders & /api/orders
 * Mengambil antrean pesanan untuk Admin Kedai Kopi.
 * Pesanan cash/tunai tetap ditampilkan walaupun masih UNPAID agar kasir
 * dapat mengonfirmasi pelunasannya dari antrean admin.
 */
export const getAllOrders = async (req: Request, res: Response) => {
  try {
    await autoExpireKedaiOrders();

    const { status, all, payment_status } = req.query as { status?: string; all?: string; payment_status?: string };

    let sql = 'SELECT * FROM orders';
    const conditions: string[] = [];
    const params: any[] = [];

    // Tab default menampilkan order lunas + order tunai yang menunggu
    // konfirmasi kasir. Query payment_status eksplisit tetap dihormati.
    if (all === 'true') {
      if (payment_status) {
        conditions.push('payment_status = ?');
        params.push(payment_status.toUpperCase());
      }
    } else {
      conditions.push(
        "(payment_status = 'PAID' OR LOWER(COALESCE(payment_method, '')) IN ('cash', 'tunai', 'bayar di kasir', 'kasir', 'pay_at_cashier'))"
      );
    }

    if (status && status !== 'semua') {
      conditions.push('(order_status = ? OR status = ?)');
      params.push(status, status.toLowerCase());
    }

    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }

    sql += ' ORDER BY created_at DESC, id DESC';

    const rows = await getAllOrdersQuery(sql, params);
    const formatted = rows.map(formatOrderRow);

    res.json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (err) {
    console.error('[getAllOrders]', err);
    res.status(500).json({ success: false, message: 'Gagal mengambil data antrean pesanan.' });
  }
};

/**
 * GET /api/kedai/orders/:id & /api/orders/:id
 * Mengambil detail satu pesanan berdasarkan ID atau Order Code
 */
export const getOrderById = async (req: Request, res: Response) => {
  try {
    await autoExpireKedaiOrders();

    const { id } = req.params;
    const rows = await getOrderByIdOrCode(id);

    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    res.json({
      success: true,
      data: formatOrderRow(rows[0]),
    });
  } catch (err) {
    console.error('[getOrderById]', err);
    res.status(500).json({ success: false, message: 'Gagal mengambil detail pesanan.' });
  }
};

/**
 * GET /api/kedai/orders/:orderCode/check-status
 * Cek status transaksi langsung ke Midtrans agar tidak bergantung pada webhook.
 */
export const checkOrderPaymentStatus = async (req: Request, res: Response) => {
  const orderCode = String(req.params.orderCode || '').trim();
  if (!orderCode) {
    return res.status(400).json({ success: false, message: 'Order code wajib diisi.' });
  }

  try {
    const existing = await getOrderByIdOrCode(orderCode);
    if (!existing || existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    const serverKey = process.env.MIDTRANS_SERVER_KEY ||
      'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv';
    const encodedAuth = Buffer.from(`${serverKey}:`).toString('base64');
    const isProduction = process.env.MIDTRANS_IS_PRODUCTION === 'true';
    const midtransOrigin = isProduction
      ? 'https://api.midtrans.com'
      : 'https://api.sandbox.midtrans.com';
    const statusResponse = await fetch(
      `${midtransOrigin}/v2/${encodeURIComponent(orderCode)}/status`,
      { headers: { Authorization: `Basic ${encodedAuth}`, Accept: 'application/json' } }
    );

    if (!statusResponse.ok) {
      const body = await statusResponse.text();
      return res.status(statusResponse.status === 404 ? 200 : 502).json({
        success: statusResponse.status === 404,
        payment_status: String(existing[0].payment_status || 'UNPAID').toUpperCase(),
        transaction_status: statusResponse.status === 404 ? 'pending' : undefined,
        message: statusResponse.status === 404
          ? 'Transaksi belum ditemukan di Midtrans.'
          : `Gagal mengecek status Midtrans: ${body}`,
        data: formatOrderRow(existing[0]),
      });
    }

    const midtransStatus: any = await statusResponse.json();
    const transactionStatus = String(midtransStatus.transaction_status || '').toLowerCase();
    const isPaid = transactionStatus === 'settlement' || transactionStatus === 'capture';
    const targetId = (existing[0] as any).id;

    let formattedPaymentMethod: string | null = null;
    if (midtransStatus?.payment_type) {
      formattedPaymentMethod = formatMidtransPaymentMethod(midtransStatus);
      try {
        await pool.execute(
          'UPDATE orders SET payment_method = ?, updated_at = NOW() WHERE id = ? OR order_code = ?',
          [formattedPaymentMethod, targetId, orderCode]
        );
      } catch (_) {}
    }

    if (isPaid) {
      await payOrderById(targetId);
      try {
        await pool.execute(
          "UPDATE transactions SET status = 'paid', transaction_status = ?, updated_at = NOW() WHERE order_id IN (?, ?)",
          [transactionStatus === 'capture' ? 'capture' : 'settlement', targetId, orderCode]
        );
      } catch (_) {}
    }

    const updated = await getOrderByIdOrCode(orderCode);
    const formattedOrder = formatOrderRow(updated[0]);
    return res.json({
      success: true,
      payment_status: String(updated[0].payment_status || 'UNPAID').toUpperCase(),
      transaction_status: transactionStatus || 'pending',
      payment_method: formattedOrder.payment_method,
      data: formattedOrder,
    });
  } catch (err: any) {
    console.error('[checkOrderPaymentStatus]', err);
    return res.status(502).json({
      success: false,
      message: 'Gagal mengecek status pembayaran Midtrans.',
    });
  }
};

/**
 * POST /api/kedai/orders & /api/orders
 * Membuat atau memperbarui data pesanan dari aplikasi mobile
 */
export const createOrder = async (req: AuthRequest, res: Response) => {
  try {
    const {
      id,
      order_code,
      table_number,
      table,
      items,
      total_price,
      total,
      time,
    } = req.body;

    // Ambil user_id dari JWT (jika login) atau dari body request, atau resolve/auto-insert via email
    let userId: number | null = extractUserId(req);
    const bodyEmail = String(req.body.email || req.body.customer_email || '').trim();
    const bodyName = String(req.body.name || req.body.customer_name || '').trim();
    if (!userId && bodyEmail) {
      const [uRows]: any = await pool.query(
        'SELECT id FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1',
        [bodyEmail]
      );
      if (uRows && uRows.length > 0) {
        userId = Number(uRows[0].id);
      } else {
        const displayName = bodyName || bodyEmail.split('@')[0] || 'Pengunjung RBR';
        try {
          const [ins]: any = await pool.query(
            'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
            [displayName, bodyEmail, 'GUEST_CHECKOUT', 'member']
          );
          if (ins?.insertId) userId = Number(ins.insertId);
        } catch {
          const [ins]: any = await pool.query(
            'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
            [displayName, bodyEmail, 'GUEST_CHECKOUT', 'user']
          );
          if (ins?.insertId) userId = Number(ins.insertId);
        }
      }
    }

    const rawCode = order_code || id || `RBR-${Math.floor(1000 + Math.random() * 9000)}`;
    const formattedCode = rawCode.startsWith('#') ? rawCode.substring(1) : rawCode;
    const rowId = formattedCode.startsWith('RBR-') ? formattedCode : `RBR-${formattedCode}`;
    const rawOrderType = String(req.body.order_type || '').trim().toUpperCase();
    const orderType = rawOrderType === 'TAKE AWAY' || rawOrderType === 'TAKEAWAY' ? 'TAKE AWAY' : 'DINE IN';
    const rawTableInput = table_number || table;
    const tableNum = orderType === 'TAKE AWAY'
      ? (rawTableInput ? String(rawTableInput).trim() : null)
      : normalizeTableNumber(rawTableInput || 'Meja 01');

    const normalizedItems = normalizeItems(items);
    const itemsJsonStr = JSON.stringify(normalizedItems);
    const itemsSummary = normalizedItems.length > 0
      ? normalizedItems.map((i: any) => `${i.qty || 1}x ${i.name}`).join(', ')
      : 'Pesanan Kedai';

    let calcPrice = Number(total_price);
    if (isNaN(calcPrice) || calcPrice <= 0) {
      if (typeof total === 'number') {
        calcPrice = total;
      } else if (typeof total === 'string') {
        calcPrice = Number(total.replace(/[^0-9]/g, '')) || 0;
      } else {
        calcPrice = normalizedItems.reduce((acc: number, curr: any) => acc + ((curr.price || 0) * (curr.qty || 1)), 0);
      }
    }

    const totalFormatted = `Rp ${calcPrice.toLocaleString('id-ID')}`;
    const initialPaymentStatus = 'UNPAID';
    const initialOrderStatus = 'Menunggu';
    const initialStatus = 'menunggu';
    const orderTime = time || 'Baru saja';

    // ── Simpan waktu dibuat (created_at) & batas waktu 30 menit (expired_at) konsisten dari server
    const serverCreatedAt = new Date();
    const serverExpiredAt = new Date(serverCreatedAt.getTime() + 30 * 60 * 1000);
    const rawPt = (req.body.payment_type || '').toLowerCase();
    const rawPaymentMethod = String(req.body.payment_method || '').trim().toLowerCase();
    const paymentMethod = rawPaymentMethod ||
      (rawPt === 'qris' ? 'qris' : (['bank_transfer', 'va', 'echannel', 'permata'].includes(rawPt) ? 'va' : 'kasir'));

    await insertOrUpdateOrder(
      rowId,
      tableNum,
      itemsJsonStr,
      calcPrice,
      totalFormatted,
      initialPaymentStatus,
      initialOrderStatus,
      initialStatus,
      orderTime,
      paymentMethod,
      serverExpiredAt,
      userId,
      orderType
    );
    if (orderType === 'DINE IN' && tableNum) {
      await occupyTableForOrder(tableNum, bodyEmail || null, bodyName || null);
    }

    const created = await getOrderByIdOrCode(rowId);
    res.status(201).json({
      success: true,
      message: 'Pesanan berhasil dibuat (Menunggu Pembayaran 30 Menit).',
      data: formatOrderRow(created[0]),
    });
  } catch (err) {
    console.error('[createOrder]', err);
    res.status(500).json({ success: false, message: 'Gagal membuat pesanan baru.' });
  }
};

/**
 * POST /api/kedai/orders/:id/pay & /api/orders/:id/pay
 * Mengubah payment_status menjadi PAID dan otomatis mengubah status menjadi 'Disiapkan'
 */
export const payOrder = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const existing = await getOrderByIdOrCode(id);

    if (!existing || existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    const orderRow: any = existing[0];
    const targetId = orderRow.id;
    // Ambil user_id: dari JWT → body → kolom user_id di baris order
    const userId: number | null = extractUserId(req) || orderRow.user_id || null;

    await payOrderById(targetId);

    // Sinkronkan tabel transactions jika ada transaksi yang tercatat untuk pesanan ini
    try {
      const orderCode = orderRow.order_code || targetId;
      await pool.execute(
        "UPDATE transactions SET status = 'paid', transaction_status = 'settlement', updated_at = NOW() WHERE order_id IN (?, ?)",
        [targetId, orderCode]
      );
    } catch (_) {}

    // Kirim notifikasi pembayaran kedai selesai
    try {
      const orderCode = orderRow.order_code || targetId;
      await createUserNotification({
        userId,
        orderId: String(orderCode),
        title: 'Pesanan Disiapkan',
        message: `Pembayaran pesanan ${orderCode} berhasil. Pesanan Anda sedang disiapkan.`,
        type: 'order',
        orderStatus: 'Sedang Diproses',
        email: orderRow.customer_email || req.body?.email || null,
        phone: orderRow.customer_phone || req.body?.phone || null,
      });
    } catch (notifErr: any) {
      console.warn('[payOrder] Warning saving notif:', notifErr.message);
    }

    const updated = await getOrderByIdOrCode(targetId);
    res.json({
      success: true,
      message: 'Pesanan berhasil dilunasi. Status diubah menjadi Disiapkan.',
      payment_status: 'PAID',
      data: formatOrderRow(updated[0]),
    });
  } catch (err) {
    console.error('[payOrder]', err);
    res.status(500).json({ success: false, message: 'Gagal memproses pelunasan pesanan.' });
  }
};

/**
 * PUT/PATCH /api/kedai/orders/:id/status & /api/orders/:id/status
 * Memperbarui status alur pesanan (Menunggu, Disiapkan, Selesai)
 */
export const updateOrderStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { status, order_status } = req.body;

    const inputStatus = order_status || status;
    if (!inputStatus) {
      return res.status(400).json({ success: false, message: 'Status wajib diisi.' });
    }

    // Normalisasi order_status ke 'Menunggu' | 'Disiapkan' | 'Selesai'
    let targetOrderStatus = 'Menunggu';
    let targetStatus = 'menunggu';

    const lower = inputStatus.toLowerCase();
    if (lower === 'disiapkan' || lower === 'sedang diproses' || lower === 'diproses') {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'disiapkan';
    } else if (lower === 'selesai' || lower === 'selesai dinikmati' || lower === 'completed') {
      targetOrderStatus = 'Selesai';
      targetStatus = 'selesai';
    } else if (lower === 'diantar' || lower === 'dalam pengantaran') {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'diantar';
    } else if (lower === 'siap_diambil' || lower === 'siap diambil') {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'siap_diambil';
    }

    const existing = await getOrderByIdOrCode(id);

    if (!existing || existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    const orderRow: any = existing[0];
    const targetId = orderRow.id;
    // Ambil user_id dari JWT (admin) atau dari baris order (user pemesan)
    const userId: number | null = orderRow.user_id || null;

    await updateOrderStatusById(targetOrderStatus, targetStatus, targetId);

    // Kirim notifikasi ke user pemesan sesuai status baru
    let notifTitle = 'Update Status Pesanan';
    let notifStatus = targetOrderStatus;
    let notifMessage = `Pesanan ${targetId} diperbarui menjadi ${targetOrderStatus}.`;

    if (lower === 'disiapkan' || lower === 'sedang diproses' || lower === 'diproses') {
      notifTitle = 'Pesanan Sedang Disiapkan';
      notifMessage = `Pesanan ${targetId} sedang diracik oleh Barista kami.`;
      notifStatus = 'Sedang Diproses';
    } else if (lower === 'diantar' || lower === 'dalam pengantaran') {
      notifTitle = 'Pesanan Diantar';
      notifMessage = `Pesanan ${targetId} sedang diantarkan oleh staf kami.`;
      notifStatus = 'Dalam Pengantaran';
    } else if (lower === 'siap_diambil' || lower === 'siap diambil') {
      notifTitle = 'Pesanan Siap Diambil';
      notifMessage = `Pesanan ${targetId} sudah siap diambil. Silakan ke kasir.`;
      notifStatus = 'Siap Diambil';
    } else if (targetOrderStatus === 'Selesai') {
      const orderCode = orderRow.order_code || targetId;
      notifTitle = 'Pesanan Selesai & Diantar';
      notifMessage = `Pesanan ${orderCode} sudah selesai dan sudah diantar. Terima kasih!`;
      notifStatus = 'Selesai';
      try {
        await createUserNotification({
          userId,
          orderId: String(orderCode),
          title: notifTitle,
          message: notifMessage,
          type: 'order',
          orderStatus: notifStatus,
          email: orderRow.customer_email || null,
          phone: orderRow.customer_phone || null,
        });
      } catch (notifErr: any) {
        console.warn('[updateOrderStatus] Warning saving notif:', notifErr.message);
      }
    }

    const updated = await getOrderByIdOrCode(targetId);
    res.json({
      success: true,
      message: `Status pesanan ${targetId} diperbarui menjadi ${targetOrderStatus}.`,
      data: formatOrderRow(updated[0]),
    });
  } catch (err) {
    console.error('[updateOrderStatus]', err);
    res.status(500).json({ success: false, message: 'Gagal memperbarui status pesanan.' });
  }
};

/**
 * DELETE /api/kedai/orders/:id & /api/orders/:id
 * Menghapus pesanan
 */
export const deleteOrder = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await getOrderByIdOrCode(id);
    const result = await deleteOrderByIdOrCode(id);

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    if (existing[0]?.table_number) await releaseTableIfNoActiveOrders(existing[0].table_number);

    res.json({ success: true, message: 'Pesanan berhasil dihapus.' });
  } catch (err) {
    console.error('[deleteOrder]', err);
    res.status(500).json({ success: false, message: 'Gagal menghapus pesanan.' });
  }
};

