import pool from '../config/db';

export interface PresaleTier {
  id: number;
  event_id: number;
  tier_name: string;
  tier_order: number;
  price: number;
  quota: number;
  sold: number;
  remaining: number;
  is_active: number | boolean;
  is_soldout: boolean;
  is_current_active: boolean;
}

export interface EventTiersResult {
  activeTier: PresaleTier | null;
  allTiers: PresaleTier[];
  allSoldOut: boolean;
  activePrice: number;
  activeQuota: number;
  activeRemaining: number;
  currentTierName: string;
}

/**
 * Pastikan 3 tier baku (Presale 1, Presale 2, Reguler) dibuat jika event belum memiliki tier.
 */
export async function ensureDefaultTiers(
  connOrPool: any,
  eventId: number | string,
  basePrice = 0,
  totalQuota = 50,
  bookedCount = 0
): Promise<void> {
  try {
    const [existing]: any = await connOrPool.query(
      'SELECT id FROM event_presale_tiers WHERE event_id = ?',
      [eventId]
    );

    if (existing && existing.length > 0) return;

    const price = Math.max(0, Number(basePrice) || 0);
    const quota = Math.max(10, Number(totalQuota) || 50);
    const booked = Math.max(0, Number(bookedCount) || 0);

    // Alokasi kuota per tier
    const quotaP1 = Math.max(5, Math.floor(quota * 0.25));
    const quotaP2 = Math.max(5, Math.floor(quota * 0.35));
    const quotaReg = Math.max(1, quota - quotaP1 - quotaP2);

    // Alokasi harga berjenjang (Presale 1: 70%, Presale 2: 85%, Reguler: 100%)
    const priceP1 = Math.round(price * 0.7);
    const priceP2 = Math.round(price * 0.85);
    const priceReg = price;

    // Alokasi sold yang sudah tercatat sebelumnya
    const soldP1 = Math.min(quotaP1, booked);
    const remainingAfterP1 = Math.max(0, booked - quotaP1);
    const soldP2 = Math.min(quotaP2, remainingAfterP1);
    const soldReg = Math.min(quotaReg, Math.max(0, remainingAfterP1 - quotaP2));

    await connOrPool.query(
      `INSERT INTO event_presale_tiers (event_id, tier_name, tier_order, price, quota, sold, is_active)
       VALUES 
       (?, 'Presale 1', 1, ?, ?, ?, 1),
       (?, 'Presale 2', 2, ?, ?, ?, 1),
       (?, 'Reguler', 3, ?, ?, ?, 1)`,
      [
        eventId, priceP1, quotaP1, soldP1,
        eventId, priceP2, quotaP2, soldP2,
        eventId, priceReg, quotaReg, soldReg,
      ]
    );
  } catch (err: any) {
    console.warn(`[ensureDefaultTiers] Gagal inisialisasi default tier event ${eventId}:`, err.message);
  }
}

/**
 * Logika penentuan tier aktif otomatis secara berurutan:
 * 1. Presale 1 jika sisa kuota Presale 1 > 0
 * 2. Presale 2 jika sisa kuota Presale 1 = 0 dan Presale 2 > 0
 * 3. Reguler jika sisa kuota Presale 1 & 2 = 0 dan Reguler > 0
 * 4. Habis / Sold Out jika semua kuota = 0
 */
export async function getEventTiersWithActive(
  connOrPool: any = pool,
  eventId: number | string,
  options?: { forUpdate?: boolean; defaultPrice?: number; defaultQuota?: number }
): Promise<EventTiersResult> {
  const querySql = `
    SELECT id, event_id, tier_name, tier_order, price, quota, sold, is_active
    FROM event_presale_tiers
    WHERE event_id = ?
    ORDER BY tier_order ASC, id ASC
    ${options?.forUpdate ? 'FOR UPDATE' : ''}
  `;

  let [rows]: any = await connOrPool.query(querySql, [eventId]);

  // Jika belum ada tier, inisialisasi default tier
  if (!rows || rows.length === 0) {
    let basePrice = options?.defaultPrice ?? 0;
    let baseQuota = options?.defaultQuota ?? 50;
    let bookedCount = 0;

    try {
      const [evRows]: any = await connOrPool.query(
        'SELECT price, quota, booked_count, sold FROM events WHERE id = ?',
        [eventId]
      );
      if (evRows && evRows.length > 0) {
        basePrice = Number(evRows[0].price) || basePrice;
        baseQuota = Number(evRows[0].quota) || baseQuota;
        bookedCount = Number(evRows[0].booked_count ?? evRows[0].sold ?? 0);
      }
    } catch (_) {}

    await ensureDefaultTiers(connOrPool, eventId, basePrice, baseQuota, bookedCount);
    const [newRows]: any = await connOrPool.query(querySql, [eventId]);
    rows = newRows || [];
  }

  // Hitung remaining & cari tier aktif pertama (Presale 1 -> Presale 2 -> Reguler)
  const tiersWithRemaining = (rows as any[]).map((t) => {
    const quota = Number(t.quota) || 0;
    const sold = Number(t.sold) || 0;
    const remaining = Math.max(0, quota - sold);
    const isSoldOut = quota > 0 && remaining <= 0;
    return {
      id: Number(t.id),
      event_id: Number(t.event_id),
      tier_name: String(t.tier_name),
      tier_order: Number(t.tier_order) || 1,
      price: Number(t.price) || 0,
      quota,
      sold,
      remaining,
      is_active: t.is_active === 1 || t.is_active === true,
      is_soldout: isSoldOut,
      is_current_active: false,
    };
  });

  // Urutan seleksi berurutan: tier aktif paling awal yang remaining > 0
  const active = tiersWithRemaining.find((t) => t.is_active && t.remaining > 0) || null;

  const allTiers = tiersWithRemaining.map((t) => ({
    ...t,
    is_current_active: active ? t.id === active.id : false,
  }));

  const allSoldOut = !active;
  const currentTierName = active ? active.tier_name : 'Habis / Sold Out';
  const activePrice = active ? active.price : (allTiers[allTiers.length - 1]?.price || 0);
  const activeQuota = active ? active.quota : 0;
  const activeRemaining = active ? active.remaining : 0;

  return {
    activeTier: active ? { ...active, is_current_active: true } : null,
    allTiers,
    allSoldOut,
    activePrice,
    activeQuota,
    activeRemaining,
    currentTierName,
  };
}

/**
 * Lock row dan dapatkan tier aktif di dalam transaksi DB
 */
export async function lockAndGetActiveTier(
  conn: any,
  eventId: number | string
): Promise<EventTiersResult> {
  return getEventTiersWithActive(conn, eventId, { forUpdate: true });
}

/**
 * Potong kuota tier aktif dan sinkronkan booked_count pada tabel events
 */
export async function deductTierQuota(
  conn: any,
  tierId: number | string,
  eventId: number | string,
  quantity: number
): Promise<{ success: boolean; tier: any; remaining: number }> {
  const qty = Math.max(1, Number(quantity) || 1);

  // Ambil dan kunci tier
  const [tierRows]: any = await conn.query(
    'SELECT * FROM event_presale_tiers WHERE id = ? FOR UPDATE',
    [tierId]
  );
  if (!tierRows || tierRows.length === 0) {
    throw new Error('Tier tiket tidak ditemukan.');
  }

  const tier = tierRows[0];
  const quota = Number(tier.quota) || 0;
  const sold = Number(tier.sold) || 0;
  const remaining = Math.max(0, quota - sold);

  if (sold + qty > quota) {
    throw new Error(`Sisa kuota tier ${tier.tier_name} tidak mencukupi (sisa: ${remaining}, diminta: ${qty}).`);
  }

  const newTierSold = sold + qty;
  await conn.query(
    'UPDATE event_presale_tiers SET sold = ? WHERE id = ?',
    [newTierSold, tierId]
  );

  // Sinkronkan ke tabel events
  const [evRows]: any = await conn.query(
    'SELECT quota, booked_count, sold FROM events WHERE id = ? FOR UPDATE',
    [eventId]
  );
  if (evRows && evRows.length > 0) {
    const evQuota = Number(evRows[0].quota) || 0;
    const newBooked = Number(evRows[0].booked_count ?? evRows[0].sold ?? 0) + qty;
    const newStatus = evQuota > 0 && newBooked >= evQuota ? 'Tiket Penuh' : 'Tiket Tersedia';
    await conn.query(
      'UPDATE events SET booked_count = ?, sold = ?, status = ? WHERE id = ?',
      [newBooked, newBooked, newStatus, eventId]
    );
  }

  return {
    success: true,
    tier: { ...tier, sold: newTierSold },
    remaining: Math.max(0, quota - newTierSold),
  };
}

/**
 * Kembalikan kuota tier dan event saat transaksi dibatalkan atau kedaluwarsa
 */
export async function refundTierQuota(
  connOrPool: any,
  tierId: number | string | null,
  eventId: number | string,
  quantity: number
): Promise<void> {
  const qty = Math.max(1, Number(quantity) || 1);

  try {
    if (tierId) {
      await connOrPool.query(
        'UPDATE event_presale_tiers SET sold = GREATEST(0, sold - ?) WHERE id = ?',
        [qty, tierId]
      );
    }

    // Kembalikan booked_count di events
    await connOrPool.query(
      `UPDATE events 
       SET booked_count = GREATEST(0, booked_count - ?),
           sold = GREATEST(0, sold - ?),
           status = 'Tiket Tersedia'
       WHERE id = ?`,
      [qty, qty, eventId]
    );
  } catch (err: any) {
    console.error(`[refundTierQuota] Gagal mengembalikan kuota event ${eventId} tier ${tierId}:`, err.message);
  }
}

/**
 * Cari tier yang baru saja dikurangi kuotanya oleh endpoint /sell dalam 120 detik terakhir
 * agar checkout berikutnya tidak memotong kuota dua kali atau berpindah tier secara keliru.
 */
export async function findUnclaimedSoldTier(
  connOrPool: any,
  eventId: number | string,
  quantity: number
): Promise<PresaleTier | null> {
  const qty = Math.max(1, Number(quantity) || 1);
  try {
    const [rows]: any = await connOrPool.query(
      `SELECT id, event_id, tier_name, tier_order, price, quota, sold, is_active, unclaimed_sold
       FROM event_presale_tiers
       WHERE event_id = ?
         AND COALESCE(unclaimed_sold, 0) >= ?
         AND last_sell_at >= NOW() - INTERVAL 120 SECOND
       ORDER BY last_sell_at DESC, tier_order ASC
       LIMIT 1`,
      [eventId, qty]
    );
    if (!rows || rows.length === 0) return null;
    const t = rows[0];
    const quota = Number(t.quota) || 0;
    const sold = Number(t.sold) || 0;
    const remaining = Math.max(0, quota - sold);
    return {
      id: Number(t.id),
      event_id: Number(t.event_id),
      tier_name: String(t.tier_name),
      tier_order: Number(t.tier_order),
      price: Number(t.price) || 0,
      quota,
      sold,
      remaining,
      is_active: Number(t.is_active) === 1,
      is_soldout: quota > 0 && remaining <= 0,
      is_current_active: true,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Kurangi kuota tier & event secara IDEMPOTEN (maksimal tepat 1x per transaksi tiket).
 * Jika transaksi sudah ditandai is_quota_deducted = 1, tidak mengurangi lagi.
 * Jika /sell baru saja mengurangi kuota (unclaimed_sold >= qty), klaim reservasi tersebut tanpa mengurangi lagi.
 */
export async function claimOrDeductTierQuotaOnce(
  connOrPool: any,
  params: {
    ticketTransactionId?: number | string | null;
    orderId?: string | null;
    eventId?: number | string | null;
    tierId?: number | string | null;
    tierName?: string | null;
    quantity: number;
  }
): Promise<{ deducted: boolean; claimedFromSell: boolean; alreadyDeducted: boolean }> {
  const qty = Math.max(1, Number(params.quantity) || 1);
  const evId = params.eventId ? Number(params.eventId) : null;
  let ttId = params.ticketTransactionId ? Number(params.ticketTransactionId) : null;
  let currentIsDeducted = 0;
  let currentTierId = params.tierId ? Number(params.tierId) : null;
  let currentTierName = params.tierName || null;

  try {
    if (ttId) {
      const [rows]: any = await connOrPool.query(
        'SELECT id, tier_id, tier_name, COALESCE(is_quota_deducted, 0) AS is_quota_deducted FROM ticket_transactions WHERE id = ? LIMIT 1',
        [ttId]
      );
      if (rows && rows.length > 0) {
        currentIsDeducted = Number(rows[0].is_quota_deducted) || 0;
        if (!currentTierId && rows[0].tier_id) currentTierId = Number(rows[0].tier_id);
        if (!currentTierName && rows[0].tier_name) currentTierName = rows[0].tier_name;
      }
    } else if (params.orderId) {
      const [rows]: any = await connOrPool.query(
        'SELECT id, tier_id, tier_name, COALESCE(is_quota_deducted, 0) AS is_quota_deducted FROM ticket_transactions WHERE order_id = ? LIMIT 1',
        [params.orderId]
      );
      if (rows && rows.length > 0) {
        ttId = Number(rows[0].id);
        currentIsDeducted = Number(rows[0].is_quota_deducted) || 0;
        if (!currentTierId && rows[0].tier_id) currentTierId = Number(rows[0].tier_id);
        if (!currentTierName && rows[0].tier_name) currentTierName = rows[0].tier_name;
      }
    }

    if (currentIsDeducted === 1) {
      return { deducted: false, claimedFromSell: false, alreadyDeducted: true };
    }

    // 1. Cek apakah /api/presale/tiers/:tierId/sell baru saja memotong kuota untuk event ini
    if (evId) {
      const unclaimedTier = currentTierId
        ? await (async () => {
            const [r]: any = await connOrPool.query(
              `SELECT id, tier_name FROM event_presale_tiers
               WHERE id = ? AND COALESCE(unclaimed_sold, 0) >= ? AND last_sell_at >= NOW() - INTERVAL 120 SECOND
               LIMIT 1`,
              [currentTierId, qty]
            ).catch(() => [[]]);
            return r && r.length > 0 ? r[0] : null;
          })()
        : await findUnclaimedSoldTier(connOrPool, evId, qty);

      if (unclaimedTier) {
        const [claimRes]: any = await connOrPool.query(
          `UPDATE event_presale_tiers
           SET unclaimed_sold = unclaimed_sold - ?
           WHERE id = ? AND COALESCE(unclaimed_sold, 0) >= ?`,
          [qty, unclaimedTier.id, qty]
        );
        if (claimRes?.affectedRows > 0) {
          if (ttId) {
            await connOrPool.query(
              `UPDATE ticket_transactions
               SET is_quota_deducted = 1,
                   tier_id = COALESCE(tier_id, ?),
                   tier_name = COALESCE(tier_name, ?)
               WHERE id = ? AND COALESCE(is_quota_deducted, 0) = 0`,
              [unclaimedTier.id, unclaimedTier.tier_name, ttId]
            );
          }
          return { deducted: false, claimedFromSell: true, alreadyDeducted: false };
        }
      }
    }

    // 2. Klaim flag is_quota_deducted secara atomik pada ticket_transactions terlebih dahulu
    if (ttId) {
      const [flagRes]: any = await connOrPool.query(
        'UPDATE ticket_transactions SET is_quota_deducted = 1 WHERE id = ? AND COALESCE(is_quota_deducted, 0) = 0',
        [ttId]
      );
      if (!flagRes?.affectedRows) {
        return { deducted: false, claimedFromSell: false, alreadyDeducted: true };
      }
    }

    // 3. Kurangi kuota tepat satu kali pada tier dan events
    if (evId) {
      if (currentTierId) {
        await deductTierQuota(connOrPool, currentTierId, evId, qty);
      } else {
        const [evRows]: any = await connOrPool.query(
          'SELECT quota, booked_count, sold FROM events WHERE id = ? LIMIT 1',
          [evId]
        );
        if (evRows && evRows.length > 0) {
          const evQuota = Number(evRows[0].quota) || 0;
          const curBooked = Number(evRows[0].booked_count ?? evRows[0].sold ?? 0);
          const newBooked = curBooked + qty;
          const newStatus = evQuota > 0 && newBooked >= evQuota ? 'Tiket Penuh' : 'Tiket Tersedia';
          await connOrPool.query(
            'UPDATE events SET booked_count = ?, sold = ?, status = ? WHERE id = ?',
            [newBooked, newBooked, newStatus, evId]
          );
        }
      }
    }

    return { deducted: true, claimedFromSell: false, alreadyDeducted: false };
  } catch (err: any) {
    console.error('[claimOrDeductTierQuotaOnce] Warning:', err.message);
    return { deducted: false, claimedFromSell: false, alreadyDeducted: false };
  }
}

/**
 * Kembalikan kuota tier & event secara IDEMPOTEN saat transaksi tiket dibatalkan / kedaluwarsa.
 */
export async function refundQuotaIdempotent(
  connOrPool: any,
  ticket: {
    id?: number | string | null;
    order_id?: string | null;
    event_id?: number | string | null;
    tier_id?: number | string | null;
    quantity?: number | null;
    status?: string | null;
    is_quota_deducted?: number | boolean | null;
  }
): Promise<boolean> {
  if (!ticket || !ticket.event_id) return false;
  const qty = Math.max(1, Number(ticket.quantity) || 1);
  const rawStatus = String(ticket.status || '').trim().toLowerCase();
  if (['batal', 'gagal', 'cancelled', 'canceled', 'expire', 'expired'].includes(rawStatus)) {
    return false;
  }

  try {
    if (ticket.id) {
      const [flagRes]: any = await connOrPool.query(
        'UPDATE ticket_transactions SET is_quota_deducted = 0 WHERE id = ? AND COALESCE(is_quota_deducted, 0) = 1',
        [ticket.id]
      );
      if (flagRes?.affectedRows > 0) {
        await refundTierQuota(connOrPool, ticket.tier_id ?? null, ticket.event_id, qty);
        return true;
      }
      // Jika is_quota_deducted sudah 0, jangan kembalikan kuota (cegah double refund / refund transaksi yang belum memotong kuota)
      return false;
    }

    await refundTierQuota(connOrPool, ticket.tier_id ?? null, ticket.event_id, qty);
    return true;
  } catch (err: any) {
    console.warn('[refundQuotaIdempotent] Warning:', err.message);
    return false;
  }
}
