import { Request, Response } from 'express';
import pool from '../config/db';
import {
  getAllOrdersQuery,
  getOrderByIdOrCode,
  insertOrUpdateOrder,
  payOrderById,
  deleteOrderByIdOrCode,
} from '../models/orderModel';
import { createUserNotification } from '../models/notificationModel';
import { AuthRequest, extractUserId } from '../middleware/authMiddleware';
import { normalizeTableNumber, occupyTableForOrder, releaseTableIfNoActiveOrders } from '../models/tableModel';
import { fetchMidtransStatusFromApi, formatMidtransPaymentMethod } from './paymentController';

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
        AND LOWER(COALESCE(status, '')) NOT IN ('selesai', 'completed', 'done', 'batal')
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

function parseValidDate(value: unknown): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Format data order dari database ke response JSON standar
 */
export function formatOrderRow(row: any, txRow?: any) {
  if (!row) return null;

  let itemsArr: any[] = [];
  try {
    if (typeof row.items === 'string') {
      const parsed = JSON.parse(row.items);
      if (Array.isArray(parsed)) {
        itemsArr = parsed;
      } else if (typeof row.items_json === 'string' && row.items_json.trim()) {
        const parsedJson = JSON.parse(row.items_json);
        itemsArr = Array.isArray(parsedJson) ? parsedJson : normalizeItems(row.items);
      } else {
        itemsArr = normalizeItems(row.items);
      }
    } else if (Array.isArray(row.items)) {
      itemsArr = row.items;
    } else if (typeof row.items_json === 'string' && row.items_json.trim()) {
      const parsedJson = JSON.parse(row.items_json);
      itemsArr = Array.isArray(parsedJson) ? parsedJson : [];
    }
  } catch (_) {
    itemsArr = normalizeItems(row.items_json || row.items);
  }

  const itemsSummary = itemsArr.length > 0
    ? itemsArr.map((i: any) => `${i.qty || i.quantity || 1}x ${i.name}`).join(', ')
    : (typeof row.items === 'string' ? row.items : '');

  const totalPrice = Number(row.total_price) ||
    Number(String(row.total || '0').replace(/[^0-9]/g, '')) || 0;

  const now = new Date();
  const createdAt =
    parseValidDate(row.created_at) ??
    parseValidDate(txRow?.created_at) ??
    parseValidDate(row.updated_at) ??
    parseValidDate(txRow?.updated_at);
  const paidAt = parseValidDate(row.paid_at);
  const updatedAt = parseValidDate(row.updated_at) ?? parseValidDate(txRow?.updated_at);
  const transactionTime = createdAt ?? paidAt ?? updatedAt;
  const expiredAt = row.expired_at
    ? parseValidDate(row.expired_at)
    : (createdAt ? new Date(createdAt.getTime() + 30 * 60 * 1000) : null);

  const rawPaymentStatus = String(row.payment_status || 'UNPAID').trim().toUpperCase();
  const rawTxStatus = String(
    txRow?.transaction_status || row.midtrans_status || row.transaction_status || ''
  ).trim().toLowerCase();
  const rawTxLocalStatus = String(txRow?.status || '').trim().toLowerCase();

  const isPaid =
    ['PAID', 'SETTLEMENT', 'CAPTURE', 'LUNAS'].includes(rawPaymentStatus) ||
    ['settlement', 'capture', 'paid', 'lunas'].includes(rawTxStatus) ||
    ['paid', 'settlement', 'lunas'].includes(rawTxLocalStatus);
  const isCancelled =
    !isPaid &&
    (['CANCEL', 'CANCELLED', 'DENY', 'FAILED'].includes(rawPaymentStatus) ||
      ['cancel', 'deny', 'failed'].includes(rawTxStatus));
  const isCash = isCashPaymentMethod(row.payment_method);
  const isExpired =
    !isPaid &&
    !isCancelled &&
    !isCash &&
    (['EXPIRE', 'EXPIRED'].includes(rawPaymentStatus) ||
      rawTxStatus === 'expire' ||
      (expiredAt ? now.getTime() > expiredAt.getTime() : false));
  const remainingSeconds = !isPaid && !isCancelled && expiredAt && !isExpired
    ? Math.max(0, Math.floor((expiredAt.getTime() - now.getTime()) / 1000))
    : 0;

  let paymentStatus = 'UNPAID';
  if (isPaid) {
    paymentStatus = 'PAID';
  } else if (isExpired) {
    paymentStatus = 'EXPIRED';
  } else if (isCancelled) {
    paymentStatus = 'CANCELLED';
  }

  const midtransStatus = isPaid
    ? (rawTxStatus === 'capture' ? 'capture' : 'settlement')
    : isExpired
      ? 'expire'
      : isCancelled
        ? (rawTxStatus || 'cancel')
        : (rawTxStatus || 'pending');

  const rawStatusLower = String(row.status || '').trim().toLowerCase();
  const rawOrderStatusLower = String(row.order_status || '').trim().toLowerCase();
  const isCompletedStatus =
    ['selesai', 'selesai dinikmati', 'completed', 'done', 'finished'].includes(rawStatusLower) ||
    ['selesai', 'selesai dinikmati', 'completed', 'done', 'finished'].includes(rawOrderStatusLower);

  let orderStatus = row.order_status || (
    ['disiapkan', 'diantar', 'siap_diambil'].includes(rawStatusLower) ? 'Disiapkan' :
    isCompletedStatus ? 'Selesai' :
    rawStatusLower === 'batal' ? 'Batal (Kedaluwarsa)' : 'Menunggu'
  );
  if (isCompletedStatus) {
    orderStatus = 'Selesai';
  } else if (isExpired && (orderStatus === 'Menunggu' || rawStatusLower === 'menunggu')) {
    orderStatus = 'Batal (Kedaluwarsa)';
  }

  const normalizedStatus = isExpired
    ? 'batal'
    : isCompletedStatus
      ? 'selesai'
      : (['diantar', 'siap_diambil'].includes(rawStatusLower) ? rawStatusLower : orderStatus.toLowerCase());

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
    payment_status: paymentStatus,       // 'UNPAID' | 'PAID' | 'EXPIRED' | 'CANCELLED'
    midtrans_status: midtransStatus,     // 'pending' | 'settlement' | 'capture' | 'expire' | 'cancel'
    transaction_status: midtransStatus,  // alias status pembayaran transaksi
    is_paid: isPaid,
    order_status: orderStatus,           // 'Menunggu' | 'Disiapkan' | 'Selesai' | 'Batal (Kedaluwarsa)'
    status: normalizedStatus,            // 'menunggu' | 'disiapkan' | 'diantar' | 'siap_diambil' | 'selesai' | 'batal'
    payment_method: row.payment_method || txRow?.payment_method || 'Kasir',
    time: row.time || 'Baru saja',
    created_at: createdAt ? createdAt.toISOString() : null,
    paid_at: paidAt ? paidAt.toISOString() : null,
    updated_at: updatedAt ? updatedAt.toISOString() : null,
    transaction_time: transactionTime ? transactionTime.toISOString() : null,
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

    // Sinkronkan order kedai yang masih pending ke Midtrans Status API (aman tanpa ngrok)
    try {
      const [pendingRows]: any = await pool.query(
        `SELECT * FROM orders
         WHERE UPPER(COALESCE(payment_status, 'UNPAID')) IN ('UNPAID', 'PENDING', '')
           AND LOWER(COALESCE(status, '')) NOT IN ('batal', 'selesai', 'completed', 'done')
         ORDER BY created_at DESC, id DESC
         LIMIT 20`
      );
      if (Array.isArray(pendingRows) && pendingRows.length > 0) {
        await Promise.all(pendingRows.map((row: any) => syncOrderStatusWithMidtrans(row)));
      }
    } catch (syncErr: any) {
      console.warn('[getAllOrders] Midtrans sync skipped:', syncErr?.message || syncErr);
    }

    const { status, all, payment_status } = req.query as { status?: string; all?: string; payment_status?: string };

    let sql = 'SELECT * FROM orders';
    const conditions: string[] = [];
    const params: any[] = [];

    // Tab default menampilkan order lunas + order tunai + order yang sudah selesai
    // agar baik pesanan aktif maupun riwayat pesanan selesai ikut dikembalikan.
    if (all === 'true') {
      if (payment_status) {
        conditions.push('payment_status = ?');
        params.push(payment_status.toUpperCase());
      }
    } else {
      conditions.push(
        "(payment_status = 'PAID' OR LOWER(COALESCE(payment_method, '')) IN ('cash', 'tunai', 'bayar di kasir', 'kasir', 'pay_at_cashier') OR LOWER(COALESCE(status, '')) IN ('selesai', 'completed', 'done') OR LOWER(COALESCE(order_status, '')) IN ('selesai', 'selesai dinikmati', 'completed', 'done'))"
      );
    }

    const normalizedFilterStatus = String(status || '').trim().toLowerCase();
    if (normalizedFilterStatus && normalizedFilterStatus !== 'semua' && normalizedFilterStatus !== 'all') {
      if (['selesai', 'selesai dinikmati', 'completed', 'done', 'finished'].includes(normalizedFilterStatus)) {
        conditions.push(
          "(LOWER(COALESCE(order_status, '')) IN ('selesai', 'selesai dinikmati', 'completed', 'done', 'finished') OR LOWER(COALESCE(status, '')) IN ('selesai', 'selesai dinikmati', 'completed', 'done', 'finished'))"
        );
      } else {
        conditions.push("(LOWER(COALESCE(order_status, '')) = ? OR LOWER(COALESCE(status, '')) = ?)");
        params.push(normalizedFilterStatus, normalizedFilterStatus);
      }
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

interface MidtransSyncResult {
  transactionStatus: string;
  midtransChecked: boolean;
  updatedToPaid: boolean;
}

/**
 * Sinkronkan status pembayaran order kedai ke Midtrans Status API jika di DB lokal
 * masih berstatus pending/UNPAID dan bukan metode pembayaran tunai di kasir.
 * Dibungkus try-catch agar kegagalan Midtrans atau order tunai tidak memicu HTTP 500.
 */
export async function syncOrderStatusWithMidtrans(orderRow: any): Promise<MidtransSyncResult> {
  if (!orderRow) {
    return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
  }

  const localPaymentStatus = String(orderRow.payment_status || 'UNPAID').trim().toUpperCase();
  const localStatus = String(orderRow.status || '').trim().toLowerCase();
  const isAlreadyPaid = ['PAID', 'SETTLEMENT', 'CAPTURE', 'LUNAS'].includes(localPaymentStatus);

  if (isAlreadyPaid) {
    return { transactionStatus: 'settlement', midtransChecked: false, updatedToPaid: false };
  }

  if (localPaymentStatus === 'EXPIRED' || ['batal', 'selesai', 'completed', 'done'].includes(localStatus)) {
    return {
      transactionStatus: localPaymentStatus === 'EXPIRED' ? 'expire' : localStatus,
      midtransChecked: false,
      updatedToPaid: false,
    };
  }

  const isPendingLocal = ['UNPAID', 'PENDING', ''].includes(localPaymentStatus) || localStatus === 'pending';
  const midtransOrderId = String(orderRow.midtrans_order_id || orderRow.order_code || orderRow.id || '').trim();

  if (!isPendingLocal || !midtransOrderId) {
    return {
      transactionStatus: 'pending',
      midtransChecked: false,
      updatedToPaid: false,
    };
  }

  try {
    const midtransStatus = await fetchMidtransStatusFromApi(midtransOrderId);
    if (!midtransStatus) {
      return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
    }

    const transactionStatus = String(midtransStatus.transaction_status || '').toLowerCase();
    const fraudStatus = String(midtransStatus.fraud_status || '').toLowerCase();
    const targetId = orderRow.id;
    const formattedPaymentMethod = midtransStatus?.payment_type
      ? formatMidtransPaymentMethod(midtransStatus)
      : null;

    if (formattedPaymentMethod) {
      try {
        await pool.execute(
          'UPDATE orders SET payment_method = ?, updated_at = NOW() WHERE id = ? OR order_code = ?',
          [formattedPaymentMethod, targetId, midtransOrderId]
        );
      } catch (_) {}
    }

    const isPaid =
      transactionStatus === 'settlement' ||
      (transactionStatus === 'capture' && fraudStatus !== 'deny');

    if (isPaid) {
      const nextPaymentMethod =
        formattedPaymentMethod && formattedPaymentMethod !== 'Midtrans'
          ? formattedPaymentMethod
          : (isCashPaymentMethod(orderRow.payment_method)
            ? 'Midtrans'
            : (orderRow.payment_method || 'Midtrans'));

      const [updateOrderRes]: any = await pool.execute(
        `UPDATE orders
         SET payment_status = 'PAID',
             order_status = 'Disiapkan',
             status = 'disiapkan',
             payment_method = ?,
             updated_at = NOW()
         WHERE (id = ? OR order_code = ?) AND payment_status != 'PAID'`,
        [nextPaymentMethod, targetId, midtransOrderId]
      );

      try {
        await pool.execute(
          `UPDATE transactions
           SET status = 'paid',
               transaction_status = ?,
               payment_method = COALESCE(?, payment_method),
               payment_type = COALESCE(?, payment_type),
               payment_response = ?,
               updated_at = NOW()
           WHERE order_id IN (?, ?)`,
          [
            transactionStatus === 'capture' ? 'capture' : 'settlement',
            nextPaymentMethod,
            midtransStatus?.payment_type || null,
            JSON.stringify(midtransStatus),
            targetId,
            midtransOrderId,
          ]
        );
      } catch (_) {}

      if (updateOrderRes?.affectedRows > 0) {
        try {
          await createUserNotification({
            userId: orderRow.user_id || null,
            orderId: String(midtransOrderId),
            title: 'Pesanan Disiapkan',
            message: `Pembayaran pesanan ${midtransOrderId} berhasil. Pesanan Anda sedang disiapkan.`,
            type: 'order',
            orderStatus: 'Sedang Diproses',
            email: orderRow.customer_email || null,
            phone: orderRow.customer_phone || null,
          });
        } catch (_) {}
      }

      return { transactionStatus: transactionStatus || 'settlement', midtransChecked: true, updatedToPaid: true };
    }

    return { transactionStatus: transactionStatus || 'pending', midtransChecked: true, updatedToPaid: false };
  } catch (midtransErr: any) {
    console.warn(`[syncOrderStatusWithMidtrans] Midtrans check skipped for ${midtransOrderId}:`, midtransErr?.message || midtransErr);
    return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
  }
}

/**
 * GET /api/kedai/orders/:id & /api/orders/:id
 * Mengambil detail satu pesanan berdasarkan ID atau Order Code,
 * sekaligus melakukan pengecekan aktif ke Midtrans jika masih pending.
 */
export const getOrderById = async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { id } = req.params;
    const rows = await getOrderByIdOrCode(id);

    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    await syncOrderStatusWithMidtrans(rows[0]);
    await autoExpireKedaiOrders();

    let updatedRows = await getOrderByIdOrCode(id);
    let latestOrder: any = updatedRows && updatedRows.length > 0 ? updatedRows[0] : rows[0];

    let txRow: any = null;
    try {
      const orderIdCandidates = [latestOrder.id, latestOrder.order_code || latestOrder.id];
      const [txRows]: any = await pool.execute(
        'SELECT status, transaction_status, payment_method, payment_type, created_at, updated_at FROM transactions WHERE order_id IN (?, ?) ORDER BY id DESC LIMIT 1',
        orderIdCandidates
      );
      if (Array.isArray(txRows) && txRows.length > 0) {
        txRow = txRows[0];
        const txPaid =
          ['paid', 'settlement', 'lunas'].includes(String(txRow.status || '').toLowerCase()) ||
          ['settlement', 'capture', 'paid', 'lunas'].includes(String(txRow.transaction_status || '').toLowerCase());
        const orderAlreadyPaid = ['PAID', 'SETTLEMENT', 'CAPTURE', 'LUNAS'].includes(
          String(latestOrder.payment_status || '').toUpperCase()
        );
        if (txPaid && !orderAlreadyPaid) {
          await pool.execute(
            `UPDATE orders
             SET payment_status = 'PAID',
                 order_status = CASE WHEN LOWER(COALESCE(status, '')) = 'menunggu' THEN 'Disiapkan' ELSE order_status END,
                 status = CASE WHEN LOWER(COALESCE(status, '')) = 'menunggu' THEN 'disiapkan' ELSE status END,
                 updated_at = NOW()
             WHERE id = ?`,
            [latestOrder.id]
          );
          updatedRows = await getOrderByIdOrCode(id);
          if (updatedRows && updatedRows.length > 0) {
            latestOrder = updatedRows[0];
          }
        }
      }
    } catch (_) {}

    res.json({
      success: true,
      data: formatOrderRow(latestOrder, txRow),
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

    const syncResult = await syncOrderStatusWithMidtrans(existing[0]);
    await autoExpireKedaiOrders();

    const updated = await getOrderByIdOrCode(orderCode);
    const latestOrder = updated && updated.length > 0 ? updated[0] : existing[0];
    const formattedOrder = formatOrderRow(latestOrder);
    return res.json({
      success: true,
      payment_status: String(latestOrder.payment_status || 'UNPAID').toUpperCase(),
      transaction_status: syncResult.transactionStatus || 'pending',
      payment_method: formattedOrder.payment_method,
      data: formattedOrder,
    });
  } catch (err: any) {
    console.error('[checkOrderPaymentStatus]', err);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengecek status pembayaran pesanan.',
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

    // Normalisasi order_status ke 'Menunggu' | 'Disiapkan' | 'Selesai' | 'Batal'
    let targetOrderStatus = '';
    let targetStatus = '';

    const lower = String(inputStatus).trim().toLowerCase();
    if (['menunggu', 'pending', 'waiting', 'antri'].includes(lower)) {
      targetOrderStatus = 'Menunggu';
      targetStatus = 'menunggu';
    } else if (['disiapkan', 'sedang diproses', 'diproses', 'sedang disiapkan', 'proses', 'preparing', 'processing'].includes(lower)) {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'disiapkan';
    } else if (['selesai', 'selesai dinikmati', 'completed', 'complete', 'done', 'finished'].includes(lower)) {
      targetOrderStatus = 'Selesai';
      targetStatus = 'selesai';
    } else if (['diantar', 'dalam pengantaran'].includes(lower)) {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'diantar';
    } else if (['siap_diambil', 'siap diambil', 'siap', 'ready'].includes(lower)) {
      targetOrderStatus = 'Disiapkan';
      targetStatus = 'siap_diambil';
    } else if (['batal', 'cancelled', 'canceled'].includes(lower)) {
      targetOrderStatus = 'Batal';
      targetStatus = 'batal';
    } else {
      return res.status(400).json({ success: false, message: 'Status pesanan tidak valid.' });
    }

    const existing = await getOrderByIdOrCode(id);

    if (!existing || existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    const orderRow: any = existing[0];
    const targetId = orderRow.id;
    // Ambil user_id dari JWT (admin) atau dari baris order (user pemesan)
    const userId: number | null = orderRow.user_id || null;

    await pool.execute(
      'UPDATE orders SET order_status = ?, status = ?, updated_at = NOW() WHERE id = ?',
      [targetOrderStatus, targetStatus, targetId]
    );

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

