import pool from '../config/db';

export interface DashboardKPIs {
  kedaiRevenue: {
    total: number;
    today: number;
    formatted: string;
    todayFormatted: string;
    growthPercentage: number;
  };
  ticketsSold: {
    total: number;
    activeEventsCount: number;
    formatted: string;
    subtitle: string;
  };
  borrowedBooks: {
    total: number;
    totalBooks: number;
    formatted: string;
    subtitle: string;
  };
  totalMembers: {
    total: number;
    verifiedMembers: number;
    formatted: string;
    subtitle: string;
  };
  total_omset_tiket: number;
  total_omset_gabungan: number;
}

export interface ChartPoint {
  label: string;
  kedaiOmset: number;
  eventOmset: number;
  totalOmset: number;
}

export interface ActiveOrderFeed {
  id: string;
  order_code: string;
  table_number: string;
  items_summary: string;
  items: Array<{ name: string; qty: number; price: number }>;
  total_price: number;
  total_formatted: string;
  status: string;
  payment_status: string;
  order_status: string;
  created_at: string;
  time_ago: string;
}

export interface EventOccupancyItem {
  id: number;
  title: string;
  date: string;
  formatted_date: string;
  time: string;
  location: string;
  category: string;
  price: number;
  quota: number;
  booked_count: number;
  percentage: number;
  status: string;
}

export function formatRupiah(amount: number): string {
  const safeAmount = Math.max(0, Math.round(Number(amount) || 0));
  return `Rp ${safeAmount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

const INDO_DAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const INDO_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const PAID_TICKET_STATUS_SQL = "('paid', 'settlement', 'confirmed', 'capture', 'lunas', 'success')";

function toSafeAmount(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

/**
 * Format selisih waktu menjadi 'X mnt lalu' dsb
 */
function formatTimeAgo(dateInput: Date | string | null | undefined): string {
  if (!dateInput) return 'Baru saja';
  const date = new Date(dateInput);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 1) return 'Baru saja';
  if (diffMins < 60) return `${diffMins} mnt lalu`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours} jam lalu`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} hari lalu`;
}

/**
 * Parse & normalisasi item pesanan menjadi array dan ringkasan teks
 */
function parseOrderItems(itemsRaw: any): {
  items: Array<{ name: string; qty: number; price: number }>;
  summary: string;
} {
  let list: Array<{ name: string; qty: number; price: number }> = [];

  if (Array.isArray(itemsRaw)) {
    list = itemsRaw.map((it) => {
      if (typeof it === 'string') {
        const match = it.match(/^(\d+)x?\s*(.+)$/i);
        return match
          ? { name: match[2].trim(), qty: parseInt(match[1], 10) || 1, price: 0 }
          : { name: it.trim(), qty: 1, price: 0 };
      }
      return {
        name: String(it.name || it.title || it.item || 'Item Kedai'),
        qty: Number(it.qty || it.quantity || 1),
        price: Number(it.price || 0),
      };
    });
  } else if (typeof itemsRaw === 'string') {
    try {
      const parsed = JSON.parse(itemsRaw);
      if (Array.isArray(parsed)) {
        return parseOrderItems(parsed);
      }
    } catch (_) {}

    list = itemsRaw.split(',').map((part) => {
      const trimmed = part.trim();
      const match = trimmed.match(/^(\d+)x?\s*(.+)$/i);
      return match
        ? { name: match[2].trim(), qty: parseInt(match[1], 10) || 1, price: 0 }
        : { name: trimmed || 'Pesanan Kedai', qty: 1, price: 0 };
    });
  }

  const summary =
    list.length > 0
      ? list.map((it) => `${it.qty}x ${it.name}`).join(', ')
      : 'Pesanan Kedai Kopi';

  return { items: list, summary };
}

/**
 * 1. 4 METRIK KPI UTAMA
 */
export async function getDashboardKPIs(): Promise<DashboardKPIs> {
  // A. Kedai Revenue (total + hari ini + pertumbuhan)
  let totalKedaiRevenue = 0;
  let todayKedaiRevenue = 0;
  let yesterdayKedaiRevenue = 0;

  try {
    const [revRows]: any = await pool.query(`
      SELECT 
        COALESCE(SUM(total_price), 0) AS total_rev,
        COALESCE(SUM(CASE WHEN DATE(created_at) = CURDATE() THEN total_price ELSE 0 END), 0) AS today_rev,
        COALESCE(SUM(CASE WHEN DATE(created_at) = CURDATE() - INTERVAL 1 DAY THEN total_price ELSE 0 END), 0) AS yesterday_rev
      FROM orders
      WHERE LOWER(COALESCE(payment_status, '')) NOT IN ('cancelled', 'dibatalkan', 'failed')
        AND LOWER(COALESCE(order_status, '')) NOT IN ('cancelled', 'dibatalkan')
        AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'dibatalkan')
    `);
    if (revRows && revRows.length > 0) {
      totalKedaiRevenue = Math.round(Number(revRows[0].total_rev) || 0);
      todayKedaiRevenue = Math.round(Number(revRows[0].today_rev) || 0);
      yesterdayKedaiRevenue = Math.round(Number(revRows[0].yesterday_rev) || 0);
    }
  } catch (err: any) {
    console.error('[DashboardModel] getDashboardKPIs kedaiRevenue error:', err.message);
  }

  let growthPercentage = 0;
  if (yesterdayKedaiRevenue > 0) {
    growthPercentage = Math.round(
      ((todayKedaiRevenue - yesterdayKedaiRevenue) / yesterdayKedaiRevenue) * 100
    );
  } else if (todayKedaiRevenue > 0) {
    growthPercentage = 100;
  }

  // B. Tiket Terjual & Omset Tiket Lunas (dideduplikasi per order_id agar SUM(quantity) tidak terlipat ganda)
  let totalTicketsSold = 0;
  let totalOmsetTiket = 0;
  let activeEventsCount = 0;

  try {
    const [ttRows]: any = await pool.query(`
      SELECT
        COALESCE(SUM(dedup.qty), 0) AS total_sold,
        COALESCE(SUM(dedup.amt), 0) AS total_revenue
      FROM (
        SELECT
          COALESCE(NULLIF(TRIM(order_id), ''), CONCAT('tt-', id)) AS tx_key,
          MAX(COALESCE(quantity, 1)) AS qty,
          MAX(COALESCE(amount, 0)) AS amt
        FROM ticket_transactions
        WHERE LOWER(COALESCE(status, '')) IN ${PAID_TICKET_STATUS_SQL}
        GROUP BY COALESCE(NULLIF(TRIM(order_id), ''), CONCAT('tt-', id))
      ) AS dedup
    `);
    if (ttRows && ttRows.length > 0) {
      totalTicketsSold = toSafeAmount(ttRows[0].total_sold);
      totalOmsetTiket = toSafeAmount(ttRows[0].total_revenue);
    }

    try {
      const [txRows]: any = await pool.query(`
        SELECT COALESCE(SUM(gross_amount), 0) AS total_revenue
        FROM transactions
        WHERE order_type = 'ticket'
          AND LOWER(COALESCE(status, '')) IN ${PAID_TICKET_STATUS_SQL}
      `);
      if (txRows && txRows.length > 0) {
        totalOmsetTiket = Math.max(totalOmsetTiket, toSafeAmount(txRows[0].total_revenue));
      }
    } catch (_) {}

    const [eventRows]: any = await pool.query(`
      SELECT 
        COUNT(CASE WHEN (quota = 0 OR COALESCE(booked_count, sold, 0) < quota)
          AND LOWER(COALESCE(status, '')) NOT IN ('selesai', 'dibatalkan', 'tiket penuh', 'penuh')
          THEN 1 END) AS active_events
      FROM events
    `);
    if (eventRows && eventRows.length > 0) {
      activeEventsCount = Math.round(Number(eventRows[0].active_events) || 0);
    }
  } catch (err: any) {
    console.error('[DashboardModel] getDashboardKPIs ticketsSold error:', err.message);
  }

  // C. Peminjaman Buku Aktif (Dihitung langsung dari tabel loans yang belum dikembalikan)
  let borrowedBooksCount = 0;
  let totalBooksCount = 0;

  try {
    // Total koleksi buku dari tabel books
    const [bookRows]: any = await pool.query(`
      SELECT COUNT(*) AS total_books FROM books
    `);
    if (bookRows && bookRows.length > 0) {
      totalBooksCount = Math.round(Number(bookRows[0].total_books) || 0);
    }
  } catch (err: any) {
    console.error('[DashboardModel] getDashboardKPIs totalBooks error:', err.message);
  }

  // Hitung jumlah peminjaman aktif langsung dari tabel loans (atau book_loans)
  // yang BELUM dikembalikan (bukan 'dikembalikan', 'returned', 'selesai', 'ditolak', 'dibatalkan')
  try {
    let loanRows: any = null;
    try {
      [loanRows] = await pool.query(`
        SELECT COUNT(*) AS active_loans 
        FROM loans 
        WHERE LOWER(TRIM(status)) NOT IN ('dikembalikan', 'returned', 'selesai', 'ditolak', 'rejected', 'dibatalkan', 'cancelled')
      `);
    } catch (loansErr: any) {
      // Fallback jika tabel loans belum ada, gunakan tabel book_loans
      [loanRows] = await pool.query(`
        SELECT COUNT(*) AS active_loans 
        FROM book_loans 
        WHERE LOWER(TRIM(status)) NOT IN ('dikembalikan', 'returned', 'selesai', 'ditolak', 'rejected', 'dibatalkan', 'cancelled')
      `);
    }

    if (loanRows && loanRows.length > 0) {
      borrowedBooksCount = Math.max(0, Math.round(Number(loanRows[0].active_loans) || 0));
    }
  } catch (err: any) {
    console.error('[DashboardModel] getDashboardKPIs borrowedBooks error:', err.message);
    borrowedBooksCount = 0;
  }

  // D. Member Komunitas (role = 'user' + is_verified = 1)
  let totalMembersCount = 0;
  let verifiedMembersCount = 0;

  try {
    const [memberRows]: any = await pool.query(`
      SELECT 
        COUNT(*) AS total_members,
        COUNT(CASE WHEN is_verified = 1 OR is_verified = TRUE THEN 1 END) AS verified_members
      FROM users
      WHERE role = 'user'
    `);
    if (memberRows && memberRows.length > 0) {
      totalMembersCount = Math.round(Number(memberRows[0].total_members) || 0);
      verifiedMembersCount = Math.round(Number(memberRows[0].verified_members) || 0);
    }
  } catch (mErr: any) {
    // Tangani aman jika kolom is_verified belum dibuat
    try {
      const [fallbackRows]: any = await pool.query(`
        SELECT COUNT(*) AS total_members FROM users WHERE role = 'user'
      `);
      totalMembersCount = Math.round(Number(fallbackRows[0]?.total_members) || 0);
      verifiedMembersCount = 0;
    } catch (fErr: any) {
      console.error('[DashboardModel] getDashboardKPIs totalMembers error:', fErr.message);
    }
  }

  const totalOmsetGabungan = toSafeAmount(totalKedaiRevenue) + toSafeAmount(totalOmsetTiket);

  return {
    kedaiRevenue: {
      total: totalKedaiRevenue,
      today: todayKedaiRevenue,
      formatted: formatRupiah(totalKedaiRevenue),
      todayFormatted: formatRupiah(todayKedaiRevenue),
      growthPercentage,
    },
    ticketsSold: {
      total: totalTicketsSold,
      activeEventsCount,
      formatted: `${totalTicketsSold} Tiket`,
      subtitle: `${activeEventsCount} Event Aktif Kuota Tersedia`,
    },
    borrowedBooks: {
      total: borrowedBooksCount,
      totalBooks: totalBooksCount,
      formatted: `${borrowedBooksCount} Judul`,
      subtitle: `Dari total ${totalBooksCount} koleksi buku`,
    },
    totalMembers: {
      total: totalMembersCount,
      verifiedMembers: verifiedMembersCount,
      formatted: `${totalMembersCount} Member`,
      subtitle: `${verifiedMembersCount} Terverifikasi`,
    },
    total_omset_tiket: toSafeAmount(totalOmsetTiket),
    total_omset_gabungan: totalOmsetGabungan,
  };
}

/**
 * Ambil omset kedai dan tiket event lunas untuk satu bucket waktu
 */
async function fetchBucketOmset(
  whereClause: string,
  params: any[]
): Promise<{ kedaiOmset: number; eventOmset: number }> {
  let kedaiOmset = 0;
  let eventOmset = 0;

  try {
    const [kRows]: any = await pool.query(
      `SELECT COALESCE(SUM(total_price), 0) AS omset 
       FROM orders 
       WHERE ${whereClause}
         AND LOWER(COALESCE(payment_status, '')) NOT IN ('cancelled', 'dibatalkan', 'failed')
         AND LOWER(COALESCE(order_status, '')) NOT IN ('cancelled', 'dibatalkan')`,
      params
    );
    kedaiOmset = toSafeAmount(kRows?.[0]?.omset);
  } catch (_) {}

  try {
    const [tRows]: any = await pool.query(
      `SELECT COALESCE(SUM(dedup.amt), 0) AS omset
       FROM (
         SELECT MAX(COALESCE(amount, 0)) AS amt
         FROM ticket_transactions
         WHERE ${whereClause}
           AND LOWER(COALESCE(status, '')) IN ${PAID_TICKET_STATUS_SQL}
         GROUP BY COALESCE(NULLIF(TRIM(order_id), ''), CONCAT('tt-', id))
       ) AS dedup`,
      params
    );
    eventOmset = toSafeAmount(tRows?.[0]?.omset);

    const [txRows]: any = await pool.query(
      `SELECT COALESCE(SUM(dedup.amt), 0) AS omset
       FROM (
         SELECT MAX(COALESCE(gross_amount, 0)) AS amt
         FROM transactions
         WHERE order_type = 'ticket' AND ${whereClause}
           AND LOWER(COALESCE(status, '')) IN ${PAID_TICKET_STATUS_SQL}
         GROUP BY COALESCE(NULLIF(TRIM(order_id), ''), CONCAT('tx-', id))
       ) AS dedup`,
      params
    );
    eventOmset = Math.max(eventOmset, toSafeAmount(txRows?.[0]?.omset));
  } catch (_) {}

  return { kedaiOmset, eventOmset };
}

/**
 * 2. DATA GRAFIK OMSET REAL-TIME (range: '7d' | 'month' | 'year')
 */
export async function getDashboardChartData(
  range: string = 'month'
): Promise<{
  range: string;
  totalChartOmset: number;
  totalChartOmsetFormatted: string;
  period_omset_kedai: number;
  period_omset_tiket: number;
  period_omset_gabungan: number;
  chartData: ChartPoint[];
}> {
  const cleanRange = String(range || 'month').trim().toLowerCase();
  const normalizedRange =
    cleanRange === '7d' ||
    cleanRange === 'week' ||
    cleanRange === 'minggu' ||
    cleanRange === 'minggu ini' ||
    cleanRange === '7hari'
      ? '7d'
      : cleanRange === 'year' ||
        cleanRange === '1y' ||
        cleanRange === 'tahun' ||
        cleanRange === 'tahun ini'
      ? 'year'
      : 'month';

  const chartData: ChartPoint[] = [];
  const now = new Date();

  if (normalizedRange === '7d') {
    // 7 hari terakhir hingga hari ini
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const dateStr = `${yyyy}-${mm}-${dd}`;

      const dayName = INDO_DAYS[d.getDay()];
      const monthName = INDO_MONTHS[d.getMonth()];
      const label = `${dayName}, ${d.getDate()} ${monthName}`;

      const { kedaiOmset, eventOmset } = await fetchBucketOmset(
        'DATE(created_at) = ?',
        [dateStr]
      );

      chartData.push({
        label,
        kedaiOmset,
        eventOmset,
        totalOmset: kedaiOmset + eventOmset,
      });
    }
  } else if (normalizedRange === 'year') {
    // 12 bulan pada tahun berjalan
    const currentYear = now.getFullYear();

    for (let m = 0; m < 12; m++) {
      const monthNum = m + 1;
      const label = INDO_MONTHS[m];

      const { kedaiOmset, eventOmset } = await fetchBucketOmset(
        'YEAR(created_at) = ? AND MONTH(created_at) = ?',
        [currentYear, monthNum]
      );

      chartData.push({
        label,
        kedaiOmset,
        eventOmset,
        totalOmset: kedaiOmset + eventOmset,
      });
    }
  } else {
    // Default: 'month' (Bulan berjalan, dibagi 7 titik tanggal berkala: 1, 5, 10, 15, 20, 25, akhir bulan)
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const monthName = INDO_MONTHS[currentMonth];
    const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();

    const sampleDays = [1, 5, 10, 15, 20, 25, daysInMonth];

    for (let i = 0; i < sampleDays.length; i++) {
      const day = sampleDays[i];
      const startDay = i === 0 ? 1 : sampleDays[i - 1] + 1;
      const endDay = day;

      const label = `${day} ${monthName}`;

      const { kedaiOmset, eventOmset } = await fetchBucketOmset(
        'YEAR(created_at) = ? AND MONTH(created_at) = ? AND DAY(created_at) >= ? AND DAY(created_at) <= ?',
        [currentYear, currentMonth + 1, startDay, endDay]
      );

      chartData.push({
        label,
        kedaiOmset,
        eventOmset,
        totalOmset: kedaiOmset + eventOmset,
      });
    }
  }

  const period_omset_kedai = chartData.reduce(
    (sum, pt) => sum + toSafeAmount(pt.kedaiOmset),
    0
  );
  const period_omset_tiket = chartData.reduce(
    (sum, pt) => sum + toSafeAmount(pt.eventOmset),
    0
  );
  const period_omset_gabungan = period_omset_kedai + period_omset_tiket;
  const totalChartOmset = period_omset_gabungan;

  return {
    range: normalizedRange,
    totalChartOmset,
    totalChartOmsetFormatted: formatRupiah(totalChartOmset),
    period_omset_kedai,
    period_omset_tiket,
    period_omset_gabungan,
    chartData,
  };
}

/**
 * 3. LIVE FEED: PESANAN AKTIF KEDAI (maksimal 4 pesanan)
 */
export async function getActiveOrdersFeed(): Promise<ActiveOrderFeed[]> {
  try {
    // Cari pesanan yang statusnya aktif (Menunggu Bayar, Diproses, Disiapkan)
    let [rows]: any = await pool.query(`
      SELECT 
        id,
        order_code,
        table_number,
        items,
        total_price,
        total,
        payment_status,
        order_status,
        status,
        time,
        created_at
      FROM orders
      WHERE (
        LOWER(COALESCE(order_status, '')) IN ('menunggu', 'menunggu bayar', 'diproses', 'disiapkan', 'sedang disiapkan', 'antre', 'antrean')
        OR LOWER(COALESCE(status, '')) IN ('menunggu', 'menunggu bayar', 'diproses', 'disiapkan', 'sedang disiapkan', 'antre', 'antrean')
        OR payment_status = 'UNPAID'
      )
      AND LOWER(COALESCE(order_status, '')) NOT IN ('selesai', 'dibatalkan', 'cancelled', 'diantar')
      AND LOWER(COALESCE(status, '')) NOT IN ('selesai', 'dibatalkan', 'cancelled')
      ORDER BY created_at DESC
      LIMIT 4
    `);

    // Fallback: Jika antrean aktif kosong, ambil 4 pesanan terbaru yang tidak dibatalkan
    if (!rows || rows.length === 0) {
      const [fallbackRows]: any = await pool.query(`
        SELECT 
          id,
          order_code,
          table_number,
          items,
          total_price,
          total,
          payment_status,
          order_status,
          status,
          time,
          created_at
        FROM orders
        WHERE LOWER(COALESCE(payment_status, '')) NOT IN ('cancelled', 'dibatalkan', 'failed')
        ORDER BY created_at DESC
        LIMIT 4
      `);
      rows = fallbackRows || [];
    }

    return rows.map((r: any) => {
      const { items, summary } = parseOrderItems(r.items);
      const price = Math.round(Number(r.total_price) || 0);

      // Label status bersahabat untuk UI
      let displayStatus = r.order_status || r.status || 'Disiapkan';
      if (r.payment_status === 'UNPAID') {
        displayStatus = 'Menunggu Bayar';
      } else if (displayStatus.toLowerCase() === 'menunggu') {
        displayStatus = 'Antre Masuk Barista';
      } else if (displayStatus.toLowerCase() === 'disiapkan') {
        displayStatus = 'Disiapkan Barista';
      }

      const tableNum = String(r.table_number || '').replace(/meja\s*/i, '').trim();

      return {
        id: String(r.id || r.order_code),
        order_code: String(r.order_code || r.id),
        table_number: tableNum ? `Meja ${tableNum}` : 'Meja 01',
        items_summary: summary,
        items,
        total_price: price,
        total_formatted: formatRupiah(price),
        status: displayStatus,
        payment_status: r.payment_status || 'UNPAID',
        order_status: r.order_status || 'Menunggu',
        created_at: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        time_ago: formatTimeAgo(r.created_at),
      };
    });
  } catch (err: any) {
    console.error('[DashboardModel] getActiveOrdersFeed error:', err.message);
    return [];
  }
}

/**
 * 4. LIVE FEED: EVENT & OKUPANSI
 */
export async function getEventOccupancyFeed(): Promise<EventOccupancyItem[]> {
  try {
    const [rows]: any = await pool.query(`
      SELECT 
        id,
        title,
        date,
        time,
        location,
        category,
        price,
        quota,
        sold,
        booked_count,
        status
      FROM events
      ORDER BY id ASC
      LIMIT 10
    `);

    return (rows || []).map((e: any) => {
      const booked = Math.round(
        Number(e.booked_count !== undefined && e.booked_count !== null ? e.booked_count : e.sold) || 0
      );
      const quota = Math.max(1, Math.round(Number(e.quota) || 50));
      const percentage = Math.min(100, Math.round((booked / quota) * 100));

      let formattedDate = String(e.date || '').toUpperCase();
      try {
        const d = new Date(e.date);
        if (!isNaN(d.getTime())) {
          const dayName = ['MINGGU', 'SENIN', 'SELASA', 'RABU', 'KAMIS', 'JUMAT', 'SABTU'][d.getDay()];
          const monthName = ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'JUN', 'JUL', 'AGU', 'SEP', 'OKT', 'NOV', 'DES'][d.getMonth()];
          formattedDate = `${dayName}, ${d.getDate()} ${monthName}`;
        }
      } catch (_) {}

      return {
        id: Number(e.id),
        title: String(e.title || 'Agenda Budaya'),
        date: String(e.date || ''),
        formatted_date: formattedDate,
        time: String(e.time || '15:30 WIB'),
        location: String(e.location || 'Rumah Budaya Ratna'),
        category: String(e.category || 'Budaya'),
        price: Math.round(Number(e.price) || 0),
        quota,
        booked_count: booked,
        percentage,
        status: String(e.status || (percentage >= 100 ? 'Tiket Penuh' : 'Tiket Tersedia')),
      };
    });
  } catch (err: any) {
    console.error('[DashboardModel] getEventOccupancyFeed error:', err.message);
    return [];
  }
}
