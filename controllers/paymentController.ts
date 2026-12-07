import { Request, Response } from 'express';
import pool from '../config/db';
import {
  createTransaction as createTransactionModel,
  createTicketTransaction,
  updateTransactionSettlement,
  updateTicketTransactionPaid,
  getTransactionByOrderId,
  updateTransactionStatus,
  updateTicketTransactionStatus,
  getTicketTransactionByOrderId,
} from '../models/transactionModel';
import { getCouponByCode } from '../models/couponModel';
import { getUserById, getUserByEmail, isUserVerifiedValue } from '../models/userModel';
import { createUserNotification } from '../models/notificationModel';
import {
  getEventTiersWithActive,
  findUnclaimedSoldTier,
  claimOrDeductTierQuotaOnce,
  refundQuotaIdempotent,
} from '../models/presaleModel';
import { calculateEventTiers } from './eventController';

const midtransClient = require('midtrans-client');

// ─── Inisialisasi Midtrans Core API & Snap (Sandbox Mode) ───────────────────
const coreApi = new midtransClient.CoreApi({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv',
  clientKey: process.env.MIDTRANS_CLIENT_KEY || 'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv',
});

const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv',
  clientKey: process.env.MIDTRANS_CLIENT_KEY || 'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv',
});

/**
 * Helper untuk memvalidasi kupon promo dan menghitung nilai diskon:
 * - Memeriksa keberadaan kode kupon (case-insensitive)
 * - Memeriksa status aktif kupon
 * - Memeriksa kepemilikan status Anggota Terverifikasi jika target_member === 'verified'
 * - Menghitung diskon persen maupun nominal fixed
 * - Memastikan gross_amount akhir minimal Rp 1 sesuai aturan Midtrans
 */
interface ApplyCouponParams {
  couponCode?: string;
  subtotal: number;
  userId?: number | string;
  customerEmail?: string;
  transactionCategory?: 'agenda' | 'kedai' | string;
}

const AGENDA_CATEGORY_ALIASES = new Set(['agenda', 'event', 'tiket', 'ticket']);
const KEDAI_CATEGORY_ALIASES = new Set(['kedai', 'kedai kopi', 'coffee', 'kopi']);
const ALL_CATEGORY_ALIASES = new Set(['all', 'semua', '']);

function normalizeTransactionCategory(raw: unknown): 'agenda' | 'kedai' {
  const normalized = String(raw || '').trim().toLowerCase();
  return AGENDA_CATEGORY_ALIASES.has(normalized) ? 'agenda' : 'kedai';
}

function normalizeCouponScope(raw: unknown): 'all' | 'agenda' | 'kedai' | string {
  const normalized = String(raw || '').trim().toLowerCase();
  if (ALL_CATEGORY_ALIASES.has(normalized)) return 'all';
  if (AGENDA_CATEGORY_ALIASES.has(normalized)) return 'agenda';
  if (KEDAI_CATEGORY_ALIASES.has(normalized)) return 'kedai';
  return normalized;
}

interface ApplyCouponResult {
  valid: boolean;
  message?: string;
  coupon?: any;
  discountAmount: number;
}

export const applyCouponDiscount = async ({
  couponCode,
  subtotal,
  userId,
  customerEmail,
  transactionCategory,
}: ApplyCouponParams): Promise<ApplyCouponResult> => {
  if (!couponCode || !String(couponCode).trim()) {
    return { valid: true, discountAmount: 0 };
  }

  const cleanCode = String(couponCode).trim().toUpperCase();
  const coupons = await getCouponByCode(cleanCode);

  if (!coupons || coupons.length === 0) {
    return {
      valid: false,
      message: `Kupon promo "${cleanCode}" tidak ditemukan atau tidak valid.`,
      discountAmount: 0,
    };
  }

  const coupon: any = coupons[0];

  const rawApplicableTo = String(coupon.applicable_to || '').trim();
  const normalizedScope = normalizeCouponScope(rawApplicableTo || 'all');
  const normalizedOrderType = normalizeTransactionCategory(transactionCategory);
  if (normalizedScope !== 'all' && normalizedScope !== normalizedOrderType) {
    return {
      valid: false,
      message: `Kupon promo "${cleanCode}" hanya berlaku untuk transaksi ${normalizedScope === 'agenda' ? 'agenda' : 'kedai kopi'}.`,
      discountAmount: 0,
    };
  }

  // Periksa apakah kupon aktif
  const isActive = coupon.is_active === 1 || coupon.is_active === true || coupon.status === 'Aktif';
  if (!isActive) {
    return {
      valid: false,
      message: `Kupon promo "${cleanCode}" sudah tidak aktif atau kedaluwarsa.`,
      discountAmount: 0,
    };
  }

  // Fallback pengecekan theme hanya jika kolom applicable_to tidak diisi secara eksplisit
  if (transactionCategory && !rawApplicableTo) {
    const theme = String(coupon.theme || 'maroon').trim().toLowerCase();
    const isKedaiCoupon = theme === 'amber' || KEDAI_CATEGORY_ALIASES.has(theme);
    const isAgendaCoupon = theme === 'maroon' || AGENDA_CATEGORY_ALIASES.has(theme);

    if (normalizedOrderType === 'agenda' && isKedaiCoupon) {
      return {
        valid: false,
        message: 'Kupon ini hanya berlaku untuk transaksi Kedai Kopi.',
        discountAmount: 0,
      };
    }

    if (normalizedOrderType === 'kedai' && isAgendaCoupon) {
      return {
        valid: false,
        message: 'Kupon ini hanya berlaku untuk pembayaran Tiket Agenda.',
        discountAmount: 0,
      };
    }
  }

  // Periksa target member ('verified' vs 'all')
  const targetMember = String(coupon.target_member || 'all').toLowerCase();
  if (targetMember === 'verified' || targetMember === 'terverifikasi') {
    let user = null;
    if (userId) {
      const users = await getUserById(userId);
      if (users.length > 0) user = users[0];
    }
    if (!user && customerEmail) {
      const users = await getUserByEmail(customerEmail);
      if (users.length > 0) user = users[0];
    }

    const isUserVerified = Boolean(user && isUserVerifiedValue(user.is_verified));
    if (!isUserVerified) {
      return {
        valid: false,
        message: `Kupon promo "${cleanCode}" hanya berlaku untuk Anggota Terverifikasi. Silakan hubungi admin atau lengkapi verifikasi akun Anda.`,
        discountAmount: 0,
      };
    }
  }

  // Hitung besaran diskon
  let discountAmount = 0;
  const discValue = Number(coupon.discount_value) || 0;
  const discType = String(coupon.discount_type || 'percent').toLowerCase();

  if (discType === 'percent' || discType === 'percentage' || discType === '%') {
    discountAmount = Math.round((subtotal * discValue) / 100);
  } else {
    // Nominal tetap (fixed)
    discountAmount = Math.round(discValue);
  }

  // Aturan Midtrans: gross_amount minimal 1 rupiah, diskon tidak boleh membuat total <= 0
  if (discountAmount >= subtotal) {
    discountAmount = Math.max(0, subtotal - 1);
  }

  return {
    valid: true,
    coupon,
    discountAmount,
  };
};

/**
 * POST /api/payment/charge
 * Membuat transaksi charge langsung via Midtrans Core API:
 * - QRIS: menghasilkan qr_string dan url generate qr-code
 * - Bank Transfer VA: BCA, BNI, BRI, Mandiri (echannel), Permata -> menghasilkan nomor VA dinamis
 */
export const createCharge = async (req: Request, res: Response) => {
  try {
    const {
      order_id,
      gross_amount,
      customer_name,
      customer_email,
      customer_phone,
      nama_pemesan,
      email_pemesan,
      no_whatsapp,
      jenis_tiket,
      tier_name,
      payment_type, // 'qris' atau 'bank_transfer'
      bank,         // 'bca', 'bni', 'bri', 'mandiri', 'permata'
      order_type,   // 'kedai' atau 'ticket'
      event_id,
      items,
      coupon_code,
      promo_code,
      user_id,
    } = req.body;

    const resolvedBuyerName = String(nama_pemesan ?? customer_name ?? req.body.name ?? '').trim();
    const resolvedBuyerEmail = String(email_pemesan ?? customer_email ?? req.body.email ?? '').trim();
    const rawBuyerPhone = String(no_whatsapp ?? customer_phone ?? req.body.phone ?? req.body.whatsapp ?? '').trim();
    const resolvedBuyerPhone = rawBuyerPhone === '081234567890' ? '' : rawBuyerPhone;
    const requestedTicketType = String(jenis_tiket ?? tier_name ?? '').trim();
    let resolvedTicketUserId: number | null = (req as any).user?.id || user_id || req.body.userId || null;
    if (!resolvedTicketUserId && resolvedBuyerEmail) {
      try {
        const u = await getUserByEmail(resolvedBuyerEmail);
        if (u && u.length > 0) resolvedTicketUserId = Number(u[0].id) || null;
      } catch (_) {}
    }

    // ── Validasi & Kunci Tier Aktif Otomatis untuk Tiket Acara / Event ────────
    let activeTierInfo: any = null;
    let ticketQty = 1;
    let baseAmount = Math.round(Number(gross_amount));

    if (order_type === 'ticket' || event_id) {
      const evId = event_id || req.body.eventId;
      if (!evId) {
        return res.status(400).json({
          success: false,
          message: 'event_id wajib disertakan untuk pemesanan tiket acara.',
        });
      }

      ticketQty = Array.isArray(items) && items.length > 0
        ? items.reduce((sum: number, it: any) => sum + Math.max(1, Number(it.quantity || it.qty || 1)), 0)
        : Math.max(1, Number(req.body.quantity || 1));

      // Ambil tier aktif secara dinamis (Presale 1 -> Presale 2 -> Reguler) sama dengan GET /api/events
      const [evRows]: any = await pool.query(
        'SELECT id, quota, price, booked_count, sold, title FROM events WHERE id = ? LIMIT 1',
        [evId]
      );
      if (!evRows || evRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Acara tidak ditemukan.',
        });
      }

      const [soldRows]: any = await pool.query(
        `SELECT COALESCE(SUM(dedup.qty), 0) AS total_sold
         FROM (
           SELECT MAX(COALESCE(quantity, 1)) AS qty
           FROM ticket_transactions
           WHERE event_id = ?
             AND LOWER(COALESCE(status, '')) IN ('paid', 'settlement', 'capture', 'lunas')
           GROUP BY COALESCE(NULLIF(TRIM(order_id), ''), CONCAT('tt-', id))
         ) AS dedup`,
        [evId]
      );
      const totalSold = Math.max(0, Math.round(Number(soldRows?.[0]?.total_sold) || 0));
      const reservedTier = await findUnclaimedSoldTier(pool, evId, ticketQty);
      const tierState = calculateEventTiers(evRows[0], totalSold);

      if (reservedTier) {
        activeTierInfo = {
          id: reservedTier.id,
          tier_name: reservedTier.tier_name,
          price: reservedTier.price,
          remaining: reservedTier.remaining,
        };
        baseAmount = reservedTier.price * ticketQty;
      } else {
        if (tierState.is_sold_out || !tierState.active_tier) {
          return res.status(400).json({
            success: false,
            message: 'Semua tiket presale dan reguler untuk acara ini sudah habis (Sold Out).',
            all_soldout: true,
          });
        }

        const activeTier = tierState.active_tier;
        if (ticketQty > activeTier.remaining) {
          return res.status(400).json({
            success: false,
            message: `Jumlah tiket yang dipesan (${ticketQty}) melebihi sisa kuota tier aktif "${activeTier.name}" (sisa: ${activeTier.remaining}).`,
            remaining: activeTier.remaining,
            active_tier: activeTier.name,
          });
        }

        // Sinkronkan kolom status & available_quota lama di tabel events
        try {
          await pool.query(
            "UPDATE events SET status = 'Tersedia', available_quota = ? WHERE id = ?",
            [tierState.remaining_quota, evId]
          );
        } catch (_) {}

        const tableTiers = await getEventTiersWithActive(pool, evId);
        activeTierInfo = {
          id: tableTiers.activeTier?.id || null,
          tier_name: activeTier.name,
          price: activeTier.price,
          remaining: activeTier.remaining,
        };
        // Backend WAJIB mengunci harga dari tier aktif saat checkout
        baseAmount = activeTier.price * ticketQty;
      }
    }

    const amount = baseAmount;
    if (!amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Nominal transaksi (gross_amount) wajib diisi dan harus lebih dari 0.',
      });
    }

    const rawOrderTypeForCoupon = String(order_type || '').toLowerCase().trim();
    const isAgendaCharge =
      AGENDA_CATEGORY_ALIASES.has(rawOrderTypeForCoupon) ||
      Boolean(event_id || req.body.eventId);

    // Terapkan kupon promo jika diberikan
    const code = coupon_code || promo_code || req.body.code;
    let discountAmount = 0;
    let appliedCoupon = null;

    if (code) {
      const discountResult = await applyCouponDiscount({
        couponCode: code,
        subtotal: amount,
        userId: resolvedTicketUserId ?? user_id,
        customerEmail: resolvedBuyerEmail || customer_email,
        transactionCategory: isAgendaCharge ? 'agenda' : 'kedai',
      });

      if (!discountResult.valid) {
        return res.status(400).json({
          success: false,
          message: discountResult.message,
        });
      }

      discountAmount = discountResult.discountAmount;
      appliedCoupon = discountResult.coupon;
    }

    const finalAmount = Math.max(1, amount - discountAmount);

    const cleanOrderId = (order_id && String(order_id).trim())
      ? String(order_id).trim().replace(/[^a-zA-Z0-9\-_]/g, '')
      : `RBR-${(order_type || 'ORD').toUpperCase()}-${Date.now()}`;

    const rawOrderType = (order_type || '').toLowerCase().trim();
    const isKedai = rawOrderType === 'kedai' ||
                    cleanOrderId.toUpperCase().startsWith('RBR-KEDAI') ||
                    cleanOrderId.toUpperCase().startsWith('RBR-ORD') ||
                    (!rawOrderType && !event_id);

    const pt = (payment_type || '').toLowerCase().trim();
    const isQris = pt === 'qris' || pt.includes('qris');
    const isCash = ['cash', 'kasir', 'tunai', 'bayar_di_kasir', 'bayar_kasir'].includes(pt);
    const isVa = ['bank_transfer', 'va', 'virtual_account', 'echannel', 'permata', 'bca', 'bni', 'bri', 'cimb', 'mandiri'].includes(pt) || (!isQris && !isCash && !!bank);

    // Tentukan bank yang dipilih (bca, bni, bri, mandiri, permata, cimb)
    let selectedBank = (bank || '').toLowerCase().trim();
    if (!selectedBank && isVa) {
      if (['bca', 'bni', 'bri', 'mandiri', 'permata', 'cimb', 'echannel'].includes(pt)) {
        selectedBank = pt;
      }
    }
    if (!selectedBank) {
      selectedBank = 'bca';
    }
    if (selectedBank === 'echannel') selectedBank = 'mandiri';
    if (selectedBank === 'cimb_niaga' || selectedBank === 'cimbniaga') selectedBank = 'cimb';

    // ── Validasi Metode Pembayaran Kedai: mendukung QRIS, Virtual Account (Multi-Bank), dan Bayar di Kasir ──
    if (isKedai && !isQris && !isCash && !isVa) {
      return res.status(400).json({
        success: false,
        message: "Metode pembayaran tidak valid untuk pesanan Kedai. Mendukung 'QRIS', 'Virtual Account', dan 'Bayar di Kasir'.",
      });
    }

    // ── ATURAN 2: Simpan waktu server konsisten & batas waktu pembayaran 30 menit ──────
    const createdAt = new Date();
    const expiredAt = new Date(createdAt.getTime() + 30 * 60 * 1000);

    // ── Penanganan Khusus: "Bayar di Kasir" (Cash) untuk Kedai / Tiket ─────────────────
    if (isCash) {
      const cashOrderType = (order_type === 'ticket' || event_id) ? 'ticket' : 'kedai';
      const resolvedCashTierName = activeTierInfo?.tier_name || requestedTicketType || null;
      try {
        await createTransactionModel(
          cleanOrderId,
          'cash',
          'kasir',
          finalAmount,
          'pending',
          'pending',
          null,
          'kasir',
          null,
          null,
          resolvedBuyerName || (cashOrderType === 'ticket' ? 'Pengunjung RBR' : 'Pengunjung Kedai RBR'),
          resolvedBuyerEmail || 'customer@rumahbudayaratna.id',
          cashOrderType,
          items ? JSON.stringify(items) : '',
          expiredAt,
          null,
          null,
          resolvedBuyerPhone || null
        );
      } catch (dbErr: any) {
        console.warn('[paymentController] Simpan transactions (kasir) error:', dbErr.message);
      }

      if (cashOrderType === 'ticket') {
        try {
          const evId = event_id || req.body.eventId;
          const ttResult = await createTicketTransaction(
            evId || 0,
            resolvedBuyerName,
            resolvedBuyerEmail,
            ticketQty,
            finalAmount,
            'Menunggu Pembayaran',
            cleanOrderId,
            'Bayar di Kasir',
            activeTierInfo?.id || null,
            resolvedCashTierName,
            resolvedBuyerPhone,
            resolvedTicketUserId
          );

          if (evId && !ttResult?.isQuotaDeducted) {
            await claimOrDeductTierQuotaOnce(pool, {
              ticketTransactionId: ttResult?.insertId,
              orderId: cleanOrderId,
              eventId: evId,
              tierId: activeTierInfo?.id || null,
              tierName: resolvedCashTierName,
              quantity: ticketQty,
            });
          }
        } catch (ttErr: any) {
          console.warn('[paymentController] Simpan ticket_transactions (kasir) error:', ttErr.message);
        }
      } else {
        try {
          await pool.query(
            `UPDATE orders
             SET payment_method = 'kasir',
                 expired_at = COALESCE(expired_at, ?),
                 updated_at = NOW()
             WHERE id = ? OR order_code = ?`,
            [expiredAt, cleanOrderId, cleanOrderId]
          );
        } catch (_) {}
      }

      return res.status(200).json({
        success: true,
        message: 'Pesanan dengan metode Bayar di Kasir berhasil dibuat. Silakan lakukan pembayaran di kasir dalam 30 menit.',
        data: {
          order_id: cleanOrderId,
          payment_type: 'cash',
          payment_method: 'Bayar di Kasir',
          gross_amount: finalAmount,
          subtotal: amount,
          discount_amount: discountAmount,
          coupon_code: appliedCoupon ? appliedCoupon.code : null,
          nama_pemesan: resolvedBuyerName,
          email_pemesan: resolvedBuyerEmail,
          no_whatsapp: resolvedBuyerPhone,
          customer_name: resolvedBuyerName,
          customer_email: resolvedBuyerEmail,
          customer_phone: resolvedBuyerPhone,
          jenis_tiket: resolvedCashTierName || '',
          tier_name: resolvedCashTierName || '',
          quantity: ticketQty,
          transaction_status: 'pending',
          status: 'pending',
          bank: 'kasir',
          va_number: null,
          biller_code: null,
          bill_key: null,
          qr_code_url: null,
          qr_url: null,
          qr_string: null,
          created_at: createdAt.toISOString(),
          expired_at: expiredAt.toISOString(),
          expiry_duration_seconds: 1800,
          is_expired: false,
          is_paid: false,
        },
        order_id: cleanOrderId,
        nama_pemesan: resolvedBuyerName,
        email_pemesan: resolvedBuyerEmail,
        no_whatsapp: resolvedBuyerPhone,
        jenis_tiket: resolvedCashTierName || '',
        quantity: ticketQty,
      });
    }

    let chargeParameter: any = {
      transaction_details: {
        order_id: cleanOrderId,
        gross_amount: finalAmount,
      },
      customer_details: {
        first_name: resolvedBuyerName || 'Pengunjung RBR',
        email: resolvedBuyerEmail || 'customer@rumahbudayaratna.id',
        phone: resolvedBuyerPhone || '081234567890',
      },
    };

    if (activeTierInfo) {
      chargeParameter.item_details = [
        {
          id: `TICKET-${event_id || req.body.eventId}`.substring(0, 50),
          price: Math.round(activeTierInfo.price),
          quantity: ticketQty,
          name: `Tiket ${activeTierInfo.tier_name}`.substring(0, 50),
        },
      ];

      if (discountAmount > 0) {
        chargeParameter.item_details.push({
          id: 'DISCOUNT',
          name: `Diskon Kupon ${appliedCoupon?.code || code}`.substring(0, 50),
          price: -Math.round(discountAmount),
          quantity: 1,
        });
      }

      chargeParameter.transaction_details.gross_amount = chargeParameter.item_details.reduce(
        (sum: number, item: any) => sum + item.price * item.quantity,
        0
      );
    } else if (Array.isArray(items) && items.length > 0) {
      chargeParameter.item_details = items.map((item: any, idx: number) => ({
        id: String(item.id || idx + 1).substring(0, 50),
        price: Math.round(Number(item.price || item.harga || amount)),
        quantity: Math.max(1, Number(item.quantity || item.qty || 1)),
        name: String(item.name || item.title || 'Pesanan RBR').substring(0, 50),
      }));

      // Tambahkan item promo berharga negatif jika ada diskon
      if (discountAmount > 0) {
        chargeParameter.item_details.push({
          id: 'PROMO',
          name: `Diskon Kupon ${appliedCoupon?.code || code}`.substring(0, 50),
          price: -discountAmount,
          quantity: 1,
        });
      }
    }

    // Susun parameter sesuai Core API Midtrans (QRIS dengan batas waktu 30 menit atau Multi-Bank VA Sandbox)
    if (isQris) {
      chargeParameter.payment_type = 'qris';
      chargeParameter.qris = { acquirer: 'gopay' };
      chargeParameter.custom_expiry = {
        expiry_duration: 30,
        unit: 'minute',
      };
    } else {
      // Virtual Account Sandbox: BCA, BNI, BRI, CIMB, Mandiri (echannel), Permata
      if (selectedBank === 'mandiri') {
        chargeParameter.payment_type = 'echannel';
        chargeParameter.echannel = {
          bill_info1: 'Pembayaran RBR',
          bill_info2: 'Rumah Budaya Ratna',
        };
      } else if (selectedBank === 'permata') {
        chargeParameter.payment_type = 'permata';
      } else if (['bca', 'bni', 'bri', 'cimb'].includes(selectedBank)) {
        chargeParameter.payment_type = 'bank_transfer';
        chargeParameter.bank_transfer = { bank: selectedBank };
      } else {
        chargeParameter.payment_type = 'bank_transfer';
        chargeParameter.bank_transfer = { bank: selectedBank };
      }
      chargeParameter.custom_expiry = {
        expiry_duration: 30,
        unit: 'minute',
      };
    }

    console.log(`[CoreApi Charge] Mengirim tagihan ${chargeParameter.payment_type} (${selectedBank}) untuk order ${cleanOrderId}...`);
    const chargeResponse = await coreApi.charge(chargeParameter);

    // Ekstraksi data mentah dari respons Midtrans
    let extractedVaNumber: string | null = null;
    let extractedBillKey: string | null = null;
    let extractedBillerCode: string | null = null;
    let extractedBank: string = selectedBank;

    // 1. Array va_numbers (BCA, BNI, BRI, CIMB)
    if (Array.isArray(chargeResponse.va_numbers) && chargeResponse.va_numbers.length > 0) {
      extractedVaNumber = chargeResponse.va_numbers[0].va_number || null;
      if (chargeResponse.va_numbers[0].bank) {
        extractedBank = String(chargeResponse.va_numbers[0].bank).toLowerCase();
      }
    }
    // 2. Permata VA (permata_va_number)
    else if (chargeResponse.permata_va_number) {
      extractedVaNumber = chargeResponse.permata_va_number;
      extractedBank = 'permata';
    }

    // 3. Mandiri Bill (bill_key & biller_code)
    if (chargeResponse.bill_key || chargeResponse.biller_code) {
      extractedBillKey = chargeResponse.bill_key || null;
      extractedBillerCode = chargeResponse.biller_code || null;
      extractedBank = 'mandiri';
      if (!extractedVaNumber) {
        extractedVaNumber = chargeResponse.bill_key || null;
      }
    }

    // 4. Ekstraksi QRIS (actions -> generate-qr-code URL & qr_string)
    let extractedQrString: string | null = chargeResponse.qr_string || null;
    let extractedQrCodeUrl: string | null = null;

    if (Array.isArray(chargeResponse.actions)) {
      const qrAction = chargeResponse.actions.find((a: any) => a.name === 'generate-qr-code') || chargeResponse.actions[0];
      if (qrAction && qrAction.url) {
        extractedQrCodeUrl = qrAction.url;
      }
    }

    // Simpan data transaksi ke tabel transactions di database MySQL
    const resolvedChargeTierName = activeTierInfo?.tier_name || requestedTicketType || null;
    try {
      await createTransactionModel(
        cleanOrderId,
        chargeParameter.payment_type,
        isQris ? 'qris' : `va_${extractedBank}`,
        finalAmount,
        'pending',
        'pending',
        extractedVaNumber || null,
        isQris ? 'qris' : extractedBank,
        extractedQrString || null,
        extractedQrCodeUrl || null,
        resolvedBuyerName || 'Pengunjung RBR',
        resolvedBuyerEmail || 'customer@rumahbudayaratna.id',
        order_type || (isKedai ? 'kedai' : 'ticket'),
        chargeParameter.item_details ? JSON.stringify(chargeParameter.item_details) : (items ? JSON.stringify(items) : ''),
        expiredAt,
        extractedBillerCode,
        extractedBillKey,
        resolvedBuyerPhone || null
      );
    } catch (dbErr: any) {
      console.warn('[paymentController] Simpan transactions error:', dbErr.message);
    }

    // Jika pesanan kedai, sinkronkan payment_method dan expired_at ke tabel orders
    if (isKedai) {
      try {
        const orderPaymentMethod = isQris ? 'qris' : (isCash ? 'kasir' : `va_${extractedBank}`);
        await pool.query(
          `UPDATE orders
           SET payment_method = ?,
               expired_at = COALESCE(expired_at, ?),
               updated_at = NOW()
           WHERE id = ? OR order_code = ?`,
          [orderPaymentMethod, expiredAt, cleanOrderId, cleanOrderId]
        );
      } catch (_) {}
    }

    // Jika transaksi adalah tiket acara, simpan ke ticket_transactions & potong kuota tier
    if (isAgendaCharge) {
      try {
        const evId = event_id || req.body.eventId;
        const ttResult = await createTicketTransaction(
          evId || 0,
          resolvedBuyerName,
          resolvedBuyerEmail,
          ticketQty,
          finalAmount,
          'Menunggu Pembayaran',
          cleanOrderId,
          isQris ? 'QRIS' : (isCash ? 'Bayar di Kasir' : `Transfer VA ${extractedBank.toUpperCase()}`),
          activeTierInfo?.id || null,
          resolvedChargeTierName,
          resolvedBuyerPhone,
          resolvedTicketUserId
        );

        // Kurangi kuota tier aktif tepat 1x per transaksi (idempoten; klaim reservasi /sell jika sudah dipotong sebelumnya)
        if (evId && !ttResult?.isQuotaDeducted) {
          await claimOrDeductTierQuotaOnce(pool, {
            ticketTransactionId: ttResult?.insertId,
            orderId: cleanOrderId,
            eventId: evId,
            tierId: activeTierInfo?.id || null,
            tierName: resolvedChargeTierName,
            quantity: ticketQty,
          });
        }
      } catch (ttErr: any) {
        console.warn('[paymentController] Simpan ticket_transactions error:', ttErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: isQris
        ? 'Transaksi QRIS Midtrans berhasil dibuat.'
        : `Transaksi VA ${extractedBank.toUpperCase()} Midtrans berhasil dibuat.`,
      data: {
        order_id: cleanOrderId,
        payment_type: chargeParameter.payment_type,
        payment_method: isQris ? 'qris' : `va_${extractedBank}`,
        gross_amount: finalAmount,
        subtotal: amount,
        discount_amount: discountAmount,
        coupon_code: appliedCoupon ? appliedCoupon.code : null,
        nama_pemesan: resolvedBuyerName,
        email_pemesan: resolvedBuyerEmail,
        no_whatsapp: resolvedBuyerPhone,
        customer_name: resolvedBuyerName,
        customer_email: resolvedBuyerEmail,
        customer_phone: resolvedBuyerPhone,
        jenis_tiket: resolvedChargeTierName || '',
        tier_name: resolvedChargeTierName || '',
        quantity: ticketQty,
        transaction_status: chargeResponse.transaction_status || 'pending',
        status: 'pending',
        bank: extractedBank,
        va_number: extractedVaNumber,
        biller_code: extractedBillerCode,
        bill_key: extractedBillKey,
        qr_code_url: extractedQrCodeUrl,
        qr_url: extractedQrCodeUrl,
        qr_string: extractedQrString,
        actions: chargeResponse.actions || [],
        va_numbers: chargeResponse.va_numbers || (extractedVaNumber ? [{ bank: extractedBank, va_number: extractedVaNumber }] : []),
        created_at: createdAt.toISOString(),
        expired_at: expiredAt.toISOString(),
        expiry_duration_seconds: 1800,
        is_expired: false,
        is_paid: false,
        raw: chargeResponse,
      },
      // Top-level aliases for direct client access
      order_id: cleanOrderId,
      bank: extractedBank,
      va_number: extractedVaNumber,
      biller_code: extractedBillerCode,
      bill_key: extractedBillKey,
      qr_code_url: extractedQrCodeUrl,
      qr_url: extractedQrCodeUrl,
      qr_string: extractedQrString,
    });
  } catch (err: any) {
    console.error('[paymentController] createCharge error:', err.message);
    return res.status(500).json({
      success: false,
      message: `Gagal membuat tagihan Core API: ${err.message}`,
    });
  }
};

/**
 * POST /api/payment/transaction | /api/payment/create-transaction | /api/payment/snap
 * Membuat Snap Token & Redirect URL untuk pembayaran via Midtrans Snap (Sandbox).
 * Menghitung diskon kupon, menyisipkan item negatif PROMO ke item_details,
 * dan memastikan gross_amount = sum(item_details).
 */
export const createTransaction = async (req: Request, res: Response) => {
  try {
    const {
      order_id,
      gross_amount,
      customer_name,
      customer_email,
      customer_phone,
      nama_pemesan,
      email_pemesan,
      no_whatsapp,
      jenis_tiket,
      tier_name,
      order_type,   // 'kedai' atau 'ticket'
      event_id,
      items,
      coupon_code,
      promo_code,
      user_id,
    } = req.body;

    const resolvedBuyerName = String(nama_pemesan ?? customer_name ?? req.body.name ?? '').trim();
    const resolvedBuyerEmail = String(email_pemesan ?? customer_email ?? req.body.email ?? '').trim();
    const rawBuyerPhone = String(no_whatsapp ?? customer_phone ?? req.body.phone ?? req.body.whatsapp ?? '').trim();
    const resolvedBuyerPhone = rawBuyerPhone === '081234567890' ? '' : rawBuyerPhone;
    const requestedTicketType = String(jenis_tiket ?? tier_name ?? '').trim();
    let resolvedTicketUserId: number | null = (req as any).user?.id || user_id || req.body.userId || null;
    if (!resolvedTicketUserId && resolvedBuyerEmail) {
      try {
        const u = await getUserByEmail(resolvedBuyerEmail);
        if (u && u.length > 0) resolvedTicketUserId = Number(u[0].id) || null;
      } catch (_) {}
    }

    const code = coupon_code || promo_code || req.body.code;

    // ── Validasi & Kunci Tier Aktif Otomatis untuk Tiket Acara / Event ────────
    let activeTierInfo: any = null;
    let ticketQty = 1;
    let parsedItems: any[] = [];
    let subtotal = 0;

    const rawSnapOrderType = String(order_type || '').toLowerCase().trim();
    const isAgendaSnap =
      AGENDA_CATEGORY_ALIASES.has(rawSnapOrderType) ||
      Boolean(event_id || req.body.eventId);

    if (isAgendaSnap) {
      const evId = event_id || req.body.eventId;
      if (!evId) {
        return res.status(400).json({
          success: false,
          message: 'event_id wajib disertakan untuk pemesanan tiket acara.',
        });
      }

      ticketQty = Array.isArray(items) && items.length > 0
        ? items.reduce((sum: number, it: any) => sum + Math.max(1, Number(it.quantity || it.qty || 1)), 0)
        : Math.max(1, Number(req.body.quantity || 1));

      // Cek reservasi /sell terlebih dahulu agar tidak salah tier maupun memotong 2x
      const reservedTier = await findUnclaimedSoldTier(pool, evId, ticketQty);
      if (reservedTier) {
        activeTierInfo = reservedTier;
      } else {
        // Ambil tier aktif secara berurutan (Presale 1 -> Presale 2 -> Reguler)
        const tierResult = await getEventTiersWithActive(pool, evId);
        if (tierResult.allSoldOut || !tierResult.activeTier) {
          return res.status(400).json({
            success: false,
            message: 'Semua tiket presale dan reguler untuk acara ini sudah habis (Sold Out).',
            all_soldout: true,
          });
        }

        const activeTier = tierResult.activeTier;
        if (ticketQty > activeTier.remaining) {
          return res.status(400).json({
            success: false,
            message: `Jumlah tiket yang dipesan (${ticketQty}) melebihi sisa kuota tier aktif "${activeTier.tier_name}" (sisa: ${activeTier.remaining}).`,
            remaining: activeTier.remaining,
            active_tier: activeTier.tier_name,
          });
        }
        activeTierInfo = activeTier;
      }

      subtotal = activeTierInfo.price * ticketQty;
      parsedItems = [
        {
          id: `TIER-${activeTierInfo.id}`,
          price: activeTierInfo.price,
          quantity: ticketQty,
          name: `Tiket ${activeTierInfo.tier_name}`,
        },
      ];
    } else {
      // Hitung subtotal awal dari items atau gross_amount untuk kedai
      if (Array.isArray(items) && items.length > 0) {
        parsedItems = items.map((item: any, idx: number) => {
          const itemPrice = Math.round(Number(item.price || item.harga || 0));
          const itemQty = Math.max(1, Number(item.quantity || item.qty || 1));
          subtotal += itemPrice * itemQty;
          return {
            id: String(item.id || idx + 1).substring(0, 50),
            price: itemPrice,
            quantity: itemQty,
            name: String(item.name || item.title || 'Pesanan RBR').substring(0, 50),
          };
        });
      }

      if (subtotal <= 0) {
        subtotal = Math.round(Number(gross_amount || 0));
        if (subtotal > 0 && parsedItems.length === 0) {
          parsedItems = [
            {
              id: 'ITEM-1',
              price: subtotal,
              quantity: 1,
              name: 'Pesanan Kedai RBR',
            },
          ];
        }
      }
    }

    if (subtotal <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Nominal transaksi wajib diisi dan harus lebih dari 0.',
      });
    }

    // Terapkan kupon promo jika diberikan
    let discountAmount = 0;
    let appliedCoupon = null;

    if (code) {
      const discountResult = await applyCouponDiscount({
        couponCode: code,
        subtotal,
        userId: resolvedTicketUserId ?? user_id,
        customerEmail: resolvedBuyerEmail || customer_email,
        transactionCategory: isAgendaSnap ? 'agenda' : 'kedai',
      });

      if (!discountResult.valid) {
        return res.status(400).json({
          success: false,
          message: discountResult.message,
        });
      }

      discountAmount = discountResult.discountAmount;
      appliedCoupon = discountResult.coupon;
    }

    const finalGrossAmount = Math.max(1, subtotal - discountAmount);

    // Aturan Midtrans: sum(item_details) HARUS sama persis dengan gross_amount
    const finalItemDetails = [...parsedItems];
    if (discountAmount > 0) {
      finalItemDetails.push({
        id: 'PROMO',
        name: `Diskon Kupon ${appliedCoupon?.code || code}`.substring(0, 50),
        price: -discountAmount,
        quantity: 1,
      });
    }

    const cleanOrderId = (order_id && String(order_id).trim())
      ? String(order_id).trim().replace(/[^a-zA-Z0-9\-_]/g, '')
      : `RBR-${(order_type || 'ORD').toUpperCase()}-${Date.now()}`;

    const snapParameter: any = {
      transaction_details: {
        order_id: cleanOrderId,
        gross_amount: finalGrossAmount,
      },
      customer_details: {
        first_name: resolvedBuyerName || 'Pengunjung RBR',
        email: resolvedBuyerEmail || 'customer@rumahbudayaratna.id',
        phone: resolvedBuyerPhone || '081234567890',
      },
      item_details: finalItemDetails,
      callbacks: {
        finish: 'https://rumahbudayaratna.id/payment-finish',
      },
    };

    console.log(`[Snap createTransaction] Membuat transaksi Snap untuk order ${cleanOrderId} (gross_amount: ${finalGrossAmount})...`);
    const snapTransaction = await snap.createTransaction(snapParameter);

    // Simpan ke database MySQL
    const resolvedSnapTierName = activeTierInfo?.tier_name || requestedTicketType || null;
    try {
      await createTransactionModel(
        cleanOrderId,
        'snap',
        'snap',
        finalGrossAmount,
        'pending',
        'pending',
        null,
        'midtrans',
        null,
        snapTransaction.redirect_url || null,
        resolvedBuyerName || 'Pengunjung RBR',
        resolvedBuyerEmail || 'customer@rumahbudayaratna.id',
        order_type || 'kedai',
        JSON.stringify(finalItemDetails),
        null,
        null,
        null,
        resolvedBuyerPhone || null
      );
    } catch (dbErr: any) {
      console.warn('[paymentController] Simpan transactions error:', dbErr.message);
    }

    if (isAgendaSnap) {
      try {
        const evId = event_id || req.body.eventId;
        const ttResult = await createTicketTransaction(
          evId || 0,
          resolvedBuyerName,
          resolvedBuyerEmail,
          ticketQty,
          finalGrossAmount,
          'Menunggu Pembayaran',
          cleanOrderId,
          'Midtrans Snap',
          activeTierInfo?.id || null,
          resolvedSnapTierName,
          resolvedBuyerPhone,
          resolvedTicketUserId
        );

        // Kurangi kuota tier aktif tepat 1x per transaksi (idempoten; klaim reservasi /sell jika sudah dipotong sebelumnya)
        if (evId && !ttResult?.isQuotaDeducted) {
          await claimOrDeductTierQuotaOnce(pool, {
            ticketTransactionId: ttResult?.insertId,
            orderId: cleanOrderId,
            eventId: evId,
            tierId: activeTierInfo?.id || null,
            tierName: resolvedSnapTierName,
            quantity: ticketQty,
          });
        }
      } catch (ttErr: any) {
        console.warn('[paymentController] Simpan ticket_transactions error:', ttErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      status: 'success',
      message: 'Transaksi Snap Midtrans berhasil dibuat.',
      data: {
        order_id: cleanOrderId,
        token: snapTransaction.token,
        snap_token: snapTransaction.token,
        snap_url: snapTransaction.redirect_url,
        redirect_url: snapTransaction.redirect_url,
        gross_amount: finalGrossAmount,
        subtotal: subtotal,
        discount_amount: discountAmount,
        coupon_code: appliedCoupon ? appliedCoupon.code : null,
        nama_pemesan: resolvedBuyerName,
        email_pemesan: resolvedBuyerEmail,
        no_whatsapp: resolvedBuyerPhone,
        customer_name: resolvedBuyerName,
        customer_email: resolvedBuyerEmail,
        customer_phone: resolvedBuyerPhone,
        jenis_tiket: resolvedSnapTierName || '',
        tier_name: resolvedSnapTierName || '',
        quantity: ticketQty,
      },
      order_id: cleanOrderId,
      token: snapTransaction.token,
      snap_token: snapTransaction.token,
      snap_url: snapTransaction.redirect_url,
      redirect_url: snapTransaction.redirect_url,
      nama_pemesan: resolvedBuyerName,
      email_pemesan: resolvedBuyerEmail,
      no_whatsapp: resolvedBuyerPhone,
      jenis_tiket: resolvedSnapTierName || '',
      quantity: ticketQty,
    });
  } catch (err: any) {
    console.error('[paymentController] createTransaction error:', err.message);
    return res.status(500).json({
      success: false,
      message: `Gagal membuat transaksi Snap: ${err.message}`,
    });
  }
};

/**
 * GET /api/payment/status/:orderId
 * Cek status transaksi langsung ke Midtrans API dengan try-catch aman.
 * Jika Midtrans mengembalikan error 404 ("Transaction doesn't exist"),
 * tidak melempar HTTP 500, melainkan fallback membaca status dari DB lokal
 * atau mengembalikan status 'pending'.
 */
export const checkStatus = async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { orderId } = req.params;

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'Order ID wajib diisi.',
      });
    }

    // 1. Periksa status lokal di database MySQL terlebih dahulu
    const rows = await getTransactionByOrderId(orderId);
    const tx: any = rows[0] || null;

    // Periksa juga status dari tabel orders jika pesanan kedai
    const [orderCheckRows]: any = await pool.execute(
      'SELECT id, order_code, payment_status, order_status, status, payment_method, total_price FROM orders WHERE id = ? OR order_code = ? LIMIT 1',
      [orderId, orderId]
    );
    const orderRecord: any = orderCheckRows && orderCheckRows.length > 0 ? orderCheckRows[0] : null;

    const isCashTx =
      (tx && (tx.payment_type === 'cash' || tx.bank === 'kasir' || tx.payment_method === 'Bayar di Kasir')) ||
      (!tx && orderRecord && String(orderRecord.payment_method || '').trim().toLowerCase() === 'bayar di kasir');

    const now = new Date();
    const txCreatedAt = tx?.created_at ? new Date(tx.created_at) : (orderRecord?.created_at ? new Date(orderRecord.created_at) : null);
    const txExpiredAt = tx?.expired_at
      ? new Date(tx.expired_at)
      : (orderRecord?.expired_at
        ? new Date(orderRecord.expired_at)
        : (txCreatedAt ? new Date(txCreatedAt.getTime() + 30 * 60 * 1000) : null));

    const isPastExpiry = txExpiredAt ? now.getTime() > txExpiredAt.getTime() : false;
    const txStatusLower = String(tx?.transaction_status || '').trim().toLowerCase();
    const txLocalStatusLower = String(tx?.status || '').trim().toLowerCase();
    const orderPayStatusUpper = String(orderRecord?.payment_status || '').trim().toUpperCase();
    let isPaid =
      ['settlement', 'capture', 'paid', 'lunas'].includes(txStatusLower) ||
      ['paid', 'settlement', 'lunas'].includes(txLocalStatusLower) ||
      ['PAID', 'SETTLEMENT', 'CAPTURE', 'LUNAS'].includes(orderPayStatusUpper);
    let isExpired = false;
    let txStatus = isPaid
      ? (txStatusLower === 'capture' ? 'capture' : 'settlement')
      : (tx?.transaction_status || (orderPayStatusUpper === 'EXPIRED' ? 'expire' : 'pending'));
    let statusResponse: any = null;
    let formattedPaymentMethod: string | null = null;

    // 2. Jika belum lunas lokal dan BUKAN metode Bayar di Kasir, cek status ke Midtrans API
    if (!isPaid && !isCashTx) {
      try {
        statusResponse = await coreApi.transaction.status(orderId);
        const midtransTxStatus = statusResponse.transaction_status || 'pending';
        const fraudStatus = statusResponse.fraud_status;

        if (statusResponse?.payment_type) {
          formattedPaymentMethod = formatMidtransPaymentMethod(statusResponse);
          try {
            await pool.execute(
              'UPDATE orders SET payment_method = ?, updated_at = NOW() WHERE id = ? OR order_code = ?',
              [formattedPaymentMethod, orderId, orderId]
            );
            await pool.execute(
              'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
              [formattedPaymentMethod, orderId]
            );
          } catch (pmErr: any) {
            console.warn('[paymentController] Gagal update payment_method di orders/ticket_transactions:', pmErr.message);
          }
        }

        if (midtransTxStatus === 'settlement' || (midtransTxStatus === 'capture' && fraudStatus !== 'deny')) {
          isPaid = true;
          txStatus = 'settlement';
        } else if (['cancel', 'deny', 'expire'].includes(midtransTxStatus)) {
          txStatus = midtransTxStatus === 'expire' ? 'expire' : 'failed';
        } else {
          txStatus = midtransTxStatus;
        }
      } catch (midtransErr: any) {
        const errMsg = midtransErr?.message || String(midtransErr);
        const is404 =
          midtransErr?.status === 404 ||
          midtransErr?.httpStatusCode === 404 ||
          /404|doesn't exist|does not exist|not found/i.test(errMsg);

        if (is404) {
          console.log(`[paymentController] Transaksi ${orderId} belum tercatat di server Midtrans. Status: pending.`);
        } else {
          console.warn(`[paymentController] Cek status Midtrans terkendala: ${errMsg}`);
        }
      }
    }

    // 3. Evaluasi kedaluwarsa 30 menit jika transaksi belum dibayar
    if (!isPaid && !isCashTx) {
      if (isPastExpiry || txStatus === 'expire' || tx?.transaction_status === 'expire') {
        isExpired = true;
        txStatus = 'expire';

        try {
          await pool.execute(
            "UPDATE transactions SET status = 'failed', transaction_status = 'expire', updated_at = NOW() WHERE order_id = ?",
            [orderId]
          );
          await pool.execute(
            "UPDATE orders SET payment_status = 'EXPIRED', order_status = 'Batal (Kedaluwarsa)', status = 'batal', updated_at = NOW() WHERE (id = ? OR order_code = ?) AND payment_status = 'UNPAID'",
            [orderId, orderId]
          );
        } catch (dbSyncErr: any) {
          console.warn('[paymentController] Gagal update status expire:', dbSyncErr.message);
        }
      }
    }

    // 4. Jika terdeteksi lunas, sinkronkan ke database MySQL (transactions, orders, tickets)
    if (isPaid) {
      try {
        if (statusResponse) {
          await updateTransactionSettlement(statusResponse, orderId);
        } else {
          await pool.execute(
            "UPDATE transactions SET status = 'paid', transaction_status = 'settlement', updated_at = NOW() WHERE order_id = ?",
            [orderId]
          );
        }
        await updateTicketTransactionPaid(orderId);
        if (formattedPaymentMethod) {
          try {
            await pool.execute(
              'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
              [formattedPaymentMethod, orderId]
            );
          } catch (_) {}
        }

        // Sinkronkan ke pesanan kedai agar langsung masuk antrean 'Disiapkan'
        const [updateOrderRes]: any = await pool.execute(
          `UPDATE orders
           SET payment_status = 'PAID',
               order_status = 'Disiapkan',
               status = 'disiapkan',
               payment_method = COALESCE(?, payment_method),
               updated_at = NOW()
           WHERE (id = ? OR order_code = ?) AND payment_status != 'PAID'`,
          [formattedPaymentMethod, orderId, orderId]
        );

        // Kirim notifikasi ke user pemesan jika baru berubah menjadi PAID
        if (updateOrderRes?.affectedRows > 0) {
          try {
            const [orderRows]: any = await pool.execute(
              'SELECT user_id, order_code, total_price FROM orders WHERE id = ? OR order_code = ? LIMIT 1',
              [orderId, orderId]
            );
            if (orderRows && orderRows.length > 0) {
              const orderUserId = orderRows[0].user_id || null;
              const orderCode = orderRows[0].order_code || orderId;
              await createUserNotification({
                userId: orderUserId,
                orderId: String(orderCode),
                title: 'Pesanan Disiapkan',
                message: `Pembayaran pesanan ${orderCode} berhasil. Pesanan Anda sedang disiapkan.`,
                type: 'order',
                orderStatus: 'Sedang Diproses',
                email: orderRows[0].customer_email || null,
                phone: orderRows[0].customer_phone || null,
              });
            }
          } catch (_) {}
        }
      } catch (paidSyncErr: any) {
        console.warn('[paymentController] Gagal sinkron status paid:', paidSyncErr.message);
      }
    }

    // Ekstraksi data normalisasi respons Midtrans (VA & QRIS)
    let respBank = tx?.bank || (isCashTx ? 'kasir' : null);
    let respVaNumber = tx?.va_number || null;
    let respBillerCode = (tx as any)?.biller_code || null;
    let respBillKey = (tx as any)?.bill_key || null;
    let respQrCodeUrl = tx?.qr_url || null;
    let respQrString = tx?.qr_string || null;

    if (statusResponse) {
      if (Array.isArray(statusResponse.va_numbers) && statusResponse.va_numbers.length > 0) {
        respVaNumber = statusResponse.va_numbers[0].va_number || respVaNumber;
        respBank = statusResponse.va_numbers[0].bank ? String(statusResponse.va_numbers[0].bank).toLowerCase() : respBank;
      } else if (statusResponse.permata_va_number) {
        respVaNumber = statusResponse.permata_va_number || respVaNumber;
        respBank = 'permata';
      }
      if (statusResponse.bill_key || statusResponse.biller_code) {
        respBillKey = statusResponse.bill_key || respBillKey;
        respBillerCode = statusResponse.biller_code || respBillerCode;
        respBank = 'mandiri';
        if (!respVaNumber) respVaNumber = statusResponse.bill_key;
      }
      if (statusResponse.qr_string) {
        respQrString = statusResponse.qr_string;
      }
      if (Array.isArray(statusResponse.actions)) {
        const qrAct = statusResponse.actions.find((a: any) => a.name === 'generate-qr-code') || statusResponse.actions[0];
        if (qrAct && qrAct.url) {
          respQrCodeUrl = qrAct.url;
        }
      }
    }

    const remainingSeconds = !isPaid && txExpiredAt && !isExpired
      ? Math.max(0, Math.floor((txExpiredAt.getTime() - now.getTime()) / 1000))
      : 0;

    let ticketRecord: any = null;
    try {
      const [ttRows]: any = await pool.execute(
        `SELECT tt.*, e.title AS event_title
         FROM ticket_transactions tt
         LEFT JOIN events e ON tt.event_id = e.id
         WHERE tt.order_id = ?
         LIMIT 1`,
        [orderId]
      );
      if (ttRows && ttRows.length > 0) {
        ticketRecord = ttRows[0];
      }
    } catch (_) {}

    const statusBuyerName = ticketRecord?.customer_name ?? tx?.customer_name ?? '';
    const statusBuyerEmail = ticketRecord?.customer_email ?? tx?.customer_email ?? '';
    const statusBuyerPhone = ticketRecord?.customer_phone ?? tx?.customer_phone ?? '';
    const statusTicketType = ticketRecord?.tier_name ?? '';
    const statusTicketQty = ticketRecord ? Math.max(1, Number(ticketRecord.quantity) || 1) : undefined;

    return res.status(200).json({
      success: true,
      status: {
        transaction_status: txStatus,
        midtrans_status: txStatus,
        payment_status: isPaid ? 'PAID' : (isExpired ? 'EXPIRED' : 'UNPAID'),
        is_paid: isPaid,
        is_expired: isExpired,
        order_id: orderId,
        nama_pemesan: statusBuyerName,
        email_pemesan: statusBuyerEmail,
        no_whatsapp: statusBuyerPhone,
        customer_name: statusBuyerName,
        customer_email: statusBuyerEmail,
        customer_phone: statusBuyerPhone,
        jenis_tiket: statusTicketType,
        tier_name: statusTicketType,
        ...(statusTicketQty !== undefined ? { quantity: statusTicketQty } : {}),
        ...(ticketRecord?.event_id ? { event_id: ticketRecord.event_id } : {}),
        ...(ticketRecord?.event_title ? { event_title: ticketRecord.event_title } : {}),
        payment_type: statusResponse?.payment_type || (tx ? (tx.payment_type || tx.payment_method) : (isCashTx ? 'cash' : null)),
        payment_method: formattedPaymentMethod || (tx ? tx.payment_method : (isCashTx ? 'Bayar di Kasir' : (orderRecord?.payment_method || null))),
        gross_amount: tx ? tx.gross_amount : (orderRecord ? orderRecord.total_price : (ticketRecord ? ticketRecord.amount : null)),
        bank: respBank,
        va_number: respVaNumber,
        biller_code: respBillerCode,
        bill_key: respBillKey,
        qr_code_url: respQrCodeUrl,
        qr_url: respQrCodeUrl,
        qr_string: respQrString,
        created_at: txCreatedAt ? txCreatedAt.toISOString() : null,
        expired_at: txExpiredAt ? txExpiredAt.toISOString() : null,
        remaining_seconds: remainingSeconds,
        message: isExpired
          ? 'Batas waktu pembayaran (30 menit) telah kedaluwarsa.'
          : (isPaid ? 'Pembayaran berhasil dikonfirmasi.' : 'Menunggu pembayaran.'),
      },
      data: {
        order_id: orderId,
        transaction_status: txStatus,
        midtrans_status: txStatus,
        payment_status: isPaid ? 'PAID' : (isExpired ? 'EXPIRED' : 'UNPAID'),
        is_paid: isPaid,
        is_expired: isExpired,
        nama_pemesan: statusBuyerName,
        email_pemesan: statusBuyerEmail,
        no_whatsapp: statusBuyerPhone,
        customer_name: statusBuyerName,
        customer_email: statusBuyerEmail,
        customer_phone: statusBuyerPhone,
        jenis_tiket: statusTicketType,
        tier_name: statusTicketType,
        ...(statusTicketQty !== undefined ? { quantity: statusTicketQty } : {}),
        ...(ticketRecord ? { ticket: ticketRecord } : {}),
        bank: respBank,
        va_number: respVaNumber,
        biller_code: respBillerCode,
        bill_key: respBillKey,
        qr_code_url: respQrCodeUrl,
        qr_url: respQrCodeUrl,
        qr_string: respQrString,
        expired_at: txExpiredAt ? txExpiredAt.toISOString() : null,
        remaining_seconds: remainingSeconds,
        transaction: tx,
        midtrans_response: statusResponse,
      },
      // Top-level aliases for direct access
      order_id: orderId,
      bank: respBank,
      va_number: respVaNumber,
      biller_code: respBillerCode,
      bill_key: respBillKey,
      qr_code_url: respQrCodeUrl,
      qr_url: respQrCodeUrl,
      qr_string: respQrString,
    });
  } catch (err: any) {
    console.error('[paymentController] checkStatus safe catch:', err.message);
    return res.status(200).json({
      success: true,
      status: {
        transaction_status: 'pending',
        is_paid: false,
        is_expired: false,
      },
    });
  }
};

/**
 * Menerjemahkan respons aktual Midtrans ke label metode pembayaran yang jelas.
 */
export function extractMidtransPaymentMethod(midtransData: any): string {
  if (!midtransData || !midtransData.payment_type) {
    return 'Midtrans';
  }

  const paymentType = String(midtransData.payment_type).toLowerCase().trim();
  if (!paymentType || paymentType === 'snap') {
    return 'Midtrans';
  }

  if (paymentType === 'bank_transfer') {
    const vaBank = midtransData.va_numbers?.[0]?.bank;
    if (vaBank) {
      const bankUpper = String(vaBank).toUpperCase().trim();
      return bankUpper === 'PERMATA' ? 'VA Permata' : `VA ${bankUpper}`;
    }
    if (midtransData.permata_va_number) {
      return 'VA Permata';
    }
    return 'Virtual Account';
  }

  if (paymentType === 'echannel') {
    return 'VA Mandiri';
  }
  if (paymentType === 'qris') {
    return 'QRIS';
  }
  if (paymentType === 'gopay') {
    return 'GoPay';
  }
  if (paymentType === 'shopeepay') {
    return 'ShopeePay';
  }
  if (paymentType === 'cstore') {
    return midtransData.store ? String(midtransData.store).toUpperCase().trim() : 'Minimarket';
  }

  // Default fallback: format payment_type menjadi huruf rapi (bukan 'snap')
  return paymentType
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Memetakan respons aktual Midtrans ke format nama metode pembayaran yang rapi.
 */
export function formatMidtransPaymentMethod(midtransResponse: any): string {
  return extractMidtransPaymentMethod(midtransResponse);
}

/**
 * Mengambil status transaksi langsung dari Midtrans Status API (Sandbox/Production)
 * menggunakan MIDTRANS_SERVER_KEY dari .env.
 * Mengembalikan null jika gagal, timeout, atau transaksi belum tercatat (404).
 */
export async function fetchMidtransStatusFromApi(orderCode: string): Promise<any | null> {
  const cleanCode = String(orderCode || '').trim();
  if (!cleanCode) return null;

  const serverKey = process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-cNRPfg50s3Xc.ZQuesNEDHdv';
  if (!serverKey) return null;

  try {
    const encodedAuth = Buffer.from(`${serverKey}:`).toString('base64');
    const isProduction = process.env.MIDTRANS_IS_PRODUCTION === 'true';
    const midtransOrigin = isProduction
      ? 'https://api.midtrans.com'
      : 'https://api.sandbox.midtrans.com';

    const statusResponse = await fetch(
      `${midtransOrigin}/v2/${encodeURIComponent(cleanCode)}/status`,
      {
        headers: { Authorization: `Basic ${encodedAuth}`, Accept: 'application/json' },
        signal: typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
          ? (AbortSignal as any).timeout(5000)
          : undefined,
      }
    );

    if (!statusResponse.ok) {
      return null;
    }

    const payload: any = await statusResponse.json();
    if (!payload || String(payload.status_code || '') === '404') {
      return null;
    }
    return payload;
  } catch (err: any) {
    console.warn(`[fetchMidtransStatusFromApi] Lewati cek Midtrans untuk ${cleanCode}:`, err?.message || err);
    return null;
  }
}

export interface TicketMidtransSyncResult {
  transactionStatus: string;
  midtransChecked: boolean;
  updatedToPaid: boolean;
  paymentMethod?: string;
}

/**
 * Sinkronkan status transaksi tiket event (ticket_transactions) ke Midtrans Status API
 * jika status di MySQL lokal masih pending / Menunggu Pembayaran.
 */
export async function syncTicketStatusWithMidtrans(ticketRow: any): Promise<TicketMidtransSyncResult> {
  if (!ticketRow) {
    return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
  }

  const rawStatus = String(ticketRow.status || '').trim().toLowerCase();
  const rawPm = String(ticketRow.payment_method || '').trim().toLowerCase();
  const isSnapPm = rawPm === 'snap';
  const isAlreadyPaidLocal = ['lunas', 'paid', 'settlement', 'capture'].includes(rawStatus);
  const isTerminalFailedLocal = ['batal', 'gagal', 'expire', 'expired', 'cancel', 'deny'].includes(rawStatus);

  if (isAlreadyPaidLocal && !isSnapPm) {
    return { transactionStatus: 'settlement', midtransChecked: false, updatedToPaid: false };
  }
  if (isTerminalFailedLocal && !isSnapPm) {
    return { transactionStatus: rawStatus, midtransChecked: false, updatedToPaid: false };
  }

  const orderCode = String(ticketRow.order_id || '').trim();
  if (!orderCode) {
    return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
  }

  try {
    const midtransStatus = await fetchMidtransStatusFromApi(orderCode);
    if (!midtransStatus) {
      return { transactionStatus: isAlreadyPaidLocal ? 'settlement' : (isTerminalFailedLocal ? rawStatus : 'pending'), midtransChecked: false, updatedToPaid: false };
    }

    const transactionStatus = String(midtransStatus.transaction_status || '').toLowerCase();
    const fraudStatus = String(midtransStatus.fraud_status || '').toLowerCase();
    const formattedMethod = midtransStatus.payment_type
      ? extractMidtransPaymentMethod(midtransStatus)
      : null;
    const hasSpecificMethod = Boolean(formattedMethod && formattedMethod !== 'Midtrans');

    // Jika status lokal sudah final (lunas/gagal) dan dicek ulang karena payment_method masih 'snap',
    // cukup perbarui payment_method tanpa mengubah status atau menyentuh kuota.
    if (isAlreadyPaidLocal || isTerminalFailedLocal) {
      if (hasSpecificMethod && formattedMethod) {
        try {
          if (ticketRow.id) {
            await pool.execute(
              'UPDATE ticket_transactions SET payment_method = ? WHERE id = ?',
              [formattedMethod, ticketRow.id]
            );
          } else {
            await pool.execute(
              'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
              [formattedMethod, orderCode]
            );
          }
          await pool.execute(
            `UPDATE transactions
             SET payment_method = ?,
                 payment_type = COALESCE(?, payment_type),
                 payment_response = ?,
                 updated_at = NOW()
             WHERE order_id = ?`,
            [
              formattedMethod,
              midtransStatus.payment_type || null,
              JSON.stringify(midtransStatus),
              orderCode,
            ]
          );
          ticketRow.payment_method = formattedMethod;
        } catch (_) {}
      }

      return {
        transactionStatus: isAlreadyPaidLocal ? (transactionStatus || 'settlement') : rawStatus,
        midtransChecked: true,
        updatedToPaid: false,
        paymentMethod: hasSpecificMethod ? formattedMethod! : ticketRow.payment_method,
      };
    }

    const isPaid =
      transactionStatus === 'settlement' ||
      (transactionStatus === 'capture' && fraudStatus !== 'deny');

    if (isPaid) {
      const currentPmLower = String(ticketRow.payment_method || '').trim().toLowerCase();
      const nextPaymentMethod =
        hasSpecificMethod && formattedMethod
          ? formattedMethod
          : (['cash', 'kasir', 'tunai', 'bayar di kasir', 'pay_at_cashier', ''].includes(currentPmLower)
            ? 'Midtrans'
            : String(ticketRow.payment_method));

      if (ticketRow.id) {
        await pool.execute(
          `UPDATE ticket_transactions
           SET status = 'Lunas',
               payment_method = ?
           WHERE id = ?`,
          [nextPaymentMethod, ticketRow.id]
        );
      } else {
        await pool.execute(
          `UPDATE ticket_transactions
           SET status = 'Lunas',
               payment_method = ?
           WHERE order_id = ?`,
          [nextPaymentMethod, orderCode]
        );
      }

      try {
        await pool.execute(
          `UPDATE transactions
           SET status = 'paid',
               transaction_status = ?,
               payment_method = COALESCE(?, payment_method),
               payment_type = COALESCE(?, payment_type),
               payment_response = ?,
               updated_at = NOW()
           WHERE order_id = ?`,
          [
            transactionStatus === 'capture' ? 'capture' : 'settlement',
            nextPaymentMethod,
            midtransStatus.payment_type || null,
            JSON.stringify(midtransStatus),
            orderCode,
          ]
        );
      } catch (_) {}

      ticketRow.status = 'Lunas';
      ticketRow.payment_method = nextPaymentMethod;

      return {
        transactionStatus: transactionStatus || 'settlement',
        midtransChecked: true,
        updatedToPaid: true,
        paymentMethod: nextPaymentMethod,
      };
    }

    if (hasSpecificMethod && formattedMethod) {
      try {
        if (ticketRow.id) {
          await pool.execute(
            'UPDATE ticket_transactions SET payment_method = ? WHERE id = ?',
            [formattedMethod, ticketRow.id]
          );
        } else {
          await pool.execute(
            'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
            [formattedMethod, orderCode]
          );
        }
        await pool.execute(
          `UPDATE transactions
           SET payment_method = ?,
               payment_type = COALESCE(?, payment_type),
               updated_at = NOW()
           WHERE order_id = ?`,
          [formattedMethod, midtransStatus.payment_type || null, orderCode]
        );
        ticketRow.payment_method = formattedMethod;
      } catch (_) {}
    }

    return {
      transactionStatus: transactionStatus || 'pending',
      midtransChecked: true,
      updatedToPaid: false,
      paymentMethod: hasSpecificMethod ? formattedMethod! : undefined,
    };
  } catch (err: any) {
    console.warn(`[syncTicketStatusWithMidtrans] Midtrans check skipped for ${orderCode}:`, err?.message || err);
    return { transactionStatus: 'pending', midtransChecked: false, updatedToPaid: false };
  }
}

/**
 * POST /api/payment/notification
 * Webhook callback dari Midtrans untuk memperbarui status pesanan menjadi 'paid' secara otomatis saat transaksi sukses.
 * Sekaligus menambah booked_count event sesuai quantity tiket yang dibeli, dan membatalkan pesanan jika kedaluwarsa.
 */
export const handleNotification = async (req: Request, res: Response) => {
  try {
    const notificationJson = req.body;
    let statusResponse: any = notificationJson;

    try {
      statusResponse = await coreApi.transaction.notification(notificationJson);
    } catch (e: any) {
      console.warn('[paymentController] coreApi notification verification fallback:', e.message);
    }

    const orderId = statusResponse.order_id;
    const transactionStatus = statusResponse.transaction_status;
    const fraudStatus = statusResponse.fraud_status;

    let orderStatus = 'pending';
    let txStatus = transactionStatus || 'pending';

    if (transactionStatus === 'capture') {
      if (fraudStatus === 'accept') {
        orderStatus = 'paid';
        txStatus = 'settlement';
      } else {
        orderStatus = 'challenge';
        txStatus = 'challenge';
      }
    } else if (transactionStatus === 'settlement') {
      orderStatus = 'paid';
      txStatus = 'settlement';
    } else if (['cancel', 'deny', 'expire'].includes(transactionStatus)) {
      orderStatus = 'failed';
      txStatus = transactionStatus;
    }

    if (orderId) {
      // Idempotency check: jika transaksi sudah lunas, langsung return sukses tanpa update/insert ulang
      const existingTxRows = await getTransactionByOrderId(orderId);
      const existingTx: any = existingTxRows[0] || null;
      const existingTtRows = await getTicketTransactionByOrderId(orderId);
      const existingTt: any = existingTtRows[0] || null;

      const formattedPaymentMethod = statusResponse?.payment_type
        ? extractMidtransPaymentMethod(statusResponse)
        : null;
      const hasSpecificMethod = Boolean(formattedPaymentMethod && formattedPaymentMethod !== 'Midtrans');

      const isTxAlreadyPaid = existingTx && ['paid', 'settlement', 'capture'].includes(String(existingTx.status || '').toLowerCase()) ||
        (existingTx && ['settlement', 'capture'].includes(String(existingTx.transaction_status || '').toLowerCase()));
      const isTtAlreadyPaid = existingTt && ['paid', 'settlement', 'capture', 'lunas'].includes(String(existingTt.status || '').toLowerCase());

      if (isTxAlreadyPaid || isTtAlreadyPaid) {
        if (hasSpecificMethod && formattedPaymentMethod) {
          try {
            if (existingTt && String(existingTt.payment_method || '').trim().toLowerCase() === 'snap') {
              await pool.execute(
                'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
                [formattedPaymentMethod, orderId]
              );
            }
            if (existingTx && String(existingTx.payment_method || '').trim().toLowerCase() === 'snap') {
              await pool.execute(
                'UPDATE transactions SET payment_method = ?, payment_type = COALESCE(?, payment_type), updated_at = NOW() WHERE order_id = ?',
                [formattedPaymentMethod, statusResponse.payment_type || null, orderId]
              );
            }
          } catch (_) {}
        }
        return res.status(200).json({ status: 'ok', message: 'Transaksi sudah lunas (idempotent).' });
      }

      await updateTransactionStatus(orderStatus, txStatus, statusResponse, orderId);

      if (hasSpecificMethod && formattedPaymentMethod) {
        try {
          await pool.execute(
            'UPDATE orders SET payment_method = ?, updated_at = NOW() WHERE id = ? OR order_code = ?',
            [formattedPaymentMethod, orderId, orderId]
          );
          await pool.execute(
            'UPDATE ticket_transactions SET payment_method = ? WHERE order_id = ?',
            [formattedPaymentMethod, orderId]
          );
          await pool.execute(
            'UPDATE transactions SET payment_method = ?, updated_at = NOW() WHERE order_id = ?',
            [formattedPaymentMethod, orderId]
          );
        } catch (_) {}
      }

      // Sinkronkan status pesanan kedai
      if (orderStatus === 'paid') {
        try {
          const [updateOrderRes]: any = await pool.execute(
            `UPDATE orders
             SET payment_status = 'PAID',
                 order_status = 'Disiapkan',
                 status = 'disiapkan',
                 updated_at = NOW()
             WHERE (id = ? OR order_code = ?) AND payment_status != 'PAID'`,
            [orderId, orderId]
          );

          // Kirim notifikasi ke user pemesan jika baru berubah menjadi PAID
          if (updateOrderRes?.affectedRows > 0) {
            try {
              const [orderRows]: any = await pool.execute(
                'SELECT user_id, order_code, total_amount, total_price FROM orders WHERE id = ? OR order_code = ? LIMIT 1',
                [orderId, orderId]
              );
              if (orderRows && orderRows.length > 0) {
                const orderUserId = orderRows[0].user_id || null;
                const orderCode = orderRows[0].order_code || orderId;
                await createUserNotification({
                  userId: orderUserId,
                  orderId: String(orderCode),
                  title: 'Pesanan Disiapkan',
                  message: `Pembayaran pesanan ${orderCode} berhasil. Pesanan Anda sedang disiapkan.`,
                  type: 'order',
                  orderStatus: 'Sedang Diproses',
                  email: orderRows[0].customer_email || null,
                  phone: orderRows[0].customer_phone || null,
                });
              }
            } catch (_) {}
          }
        } catch (_) {}
      } else if (transactionStatus === 'expire' || ['cancel', 'deny'].includes(transactionStatus)) {
        try {
          await pool.execute(
            `UPDATE orders
             SET payment_status = 'EXPIRED',
                 order_status = 'Batal (Kedaluwarsa)',
                 status = 'batal',
                 updated_at = NOW()
             WHERE (id = ? OR order_code = ?) AND payment_status = 'UNPAID'
               AND LOWER(COALESCE(payment_method, '')) NOT IN ('cash', 'kasir', 'tunai', 'bayar di kasir', 'pay_at_cashier')`,
            [orderId, orderId]
          );
        } catch (_) {}
      }

      // Jika gagal / kedaluwarsa / dibatalkan: kembalikan kuota tier dan event otomatis secara idempoten
      if (orderStatus === 'failed' || ['expire', 'cancel', 'deny'].includes(transactionStatus)) {
        try {
          const ttRows = await getTicketTransactionByOrderId(orderId);
          if (ttRows.length > 0 && ttRows[0].event_id) {
            const ticket = ttRows[0];
            const refunded = await refundQuotaIdempotent(pool, ticket);
            if (refunded) {
              console.log(`[handleNotification] Kuota tiket ${orderId} (tier: ${ticket.tier_name}, qty: ${Math.max(1, Number(ticket.quantity) || 1)}) berhasil dikembalikan.`);
            }
          }
        } catch (rfErr: any) {
          console.warn('[handleNotification] Refund tier quota error:', rfErr.message);
        }
      }

      // Sinkronkan status tiket jika merupakan transaksi tiket (idempoten: jangan potong kuota lagi bila is_quota_deducted = 1)
      if (orderStatus === 'paid') {
        try {
          const ttRows = await getTicketTransactionByOrderId(orderId);
          if (ttRows.length > 0 && ttRows[0].event_id && !ttRows[0].is_quota_deducted) {
            await claimOrDeductTierQuotaOnce(pool, {
              ticketTransactionId: ttRows[0].id,
              orderId,
              eventId: ttRows[0].event_id,
              tierId: ttRows[0].tier_id ?? null,
              tierName: ttRows[0].tier_name ?? null,
              quantity: Math.max(1, Number(ttRows[0].quantity) || 1),
            });
          }
        } catch (_) {}
      }

      const ticketStatus =
        orderStatus === 'paid' ? 'Lunas' :
        orderStatus === 'failed' ? 'Gagal' : 'Menunggu Pembayaran';
      await updateTicketTransactionStatus(ticketStatus, orderId);

      // Jika lunas: kirim notifikasi pembayaran tiket berhasil
      if (orderStatus === 'paid') {
        try {
          const ttRows = await getTicketTransactionByOrderId(orderId);
          if (ttRows.length > 0 && ttRows[0].event_id) {
            const eventId = ttRows[0].event_id;

            // Kirim notifikasi pembayaran tiket agenda berhasil
            try {
              const [evInfoRows]: any = await pool.execute(
                'SELECT title FROM events WHERE id = ? LIMIT 1',
                [eventId]
              );
              const eventTitle = evInfoRows?.[0]?.title || 'Agenda';
              const ticketUserId = (ttRows[0] as any).user_id || null;
              await createUserNotification({
                userId: ticketUserId,
                orderId: String(orderId),
                title: 'Tiket Agenda Berhasil Dibayar',
                message: `Pembayaran tiket ${eventTitle} telah lunas.`,
                type: 'ticket',
                orderStatus: 'Lunas',
                email: (ttRows[0] as any).customer_email || null,
              });
            } catch (_) {}
          }
        } catch (ttErr: any) {
          console.error('[handleNotification] Ambil ticket_transaction gagal:', ttErr.message);
        }
      }
    }

    return res.status(200).json({
      status: 'success',
      message: `Notification for order ${orderId} processed: ${orderStatus}`,
    });
  } catch (err: any) {
    console.error('[paymentController] handleNotification error:', err.message);
    return res.status(200).json({ status: 'ok', message: err.message });
  }
};

/**
 * POST /api/payment/confirm & /api/payments/confirm
 * Konfirmasi pembayaran dari client (karena webhook Midtrans tidak menjangkau localhost).
 * Mengubah status transaksi di MySQL (orders & ticket_transactions) menjadi SETTLEMENT.
 */
export const confirmPayment = async (req: Request, res: Response) => {
  try {
    const rawOrderId = req.body.orderId || req.body.order_id || req.body.ticketCode || req.body.ticket_code || req.body.id;
    const orderId = String(rawOrderId || '').trim();

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'orderId atau ticketCode wajib diisi.',
      });
    }

    const cleanCode = orderId.startsWith('#') ? orderId.substring(1) : orderId;

    const [orderResult]: any = await pool.query(
      `UPDATE orders
       SET payment_status = 'SETTLEMENT',
           paid_at = COALESCE(paid_at, NOW()),
           status = CASE WHEN status IN ('menunggu', 'UNPAID', 'PENDING', '') OR status IS NULL THEN 'diproses' ELSE status END
       WHERE order_code = ? OR order_code = ? OR id = ?`,
      [orderId, cleanCode, orderId]
    );

    const [ticketResult]: any = await pool.query(
      `UPDATE ticket_transactions
       SET status = 'SETTLEMENT'
       WHERE order_id = ? OR order_id = ? OR ticket_code = ?`,
      [orderId, cleanCode, orderId]
    );

    return res.status(200).json({
      success: true,
      message: 'Pembayaran berhasil dikonfirmasi (SETTLEMENT).',
      data: {
        orderId,
        status: 'SETTLEMENT',
        updatedOrders: orderResult?.affectedRows || 0,
        updatedTickets: ticketResult?.affectedRows || 0,
      },
    });
  } catch (err: any) {
    console.error('[paymentController] confirmPayment error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Gagal mengonfirmasi pembayaran.',
    });
  }
};
