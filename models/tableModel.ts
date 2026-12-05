import pool from '../config/db';

export type TableStatus = 'kosong' | 'terisi';

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

export function formatWibTimeHHmm(dateVal: Date | string | null | undefined): string | null {
  if (!dateVal) return null;
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return null;
  const wib = new Date(d.getTime() + WIB_OFFSET_MS);
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mm = String(wib.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export async function autoResetExpiredTables() {
  const [rows] = await pool.query(
    "SELECT id, occupied_at FROM kedai_tables WHERE status = 'terisi'",
  );
  const occupiedRows = rows as Array<{ id: number; occupied_at: Date | string | null }>;
  if (!occupiedRows.length) return;

  const nowWib = new Date(Date.now() + WIB_OFFSET_MS);
  const wibHour = nowWib.getUTCHours();
  const todayWibStr = nowWib.toISOString().slice(0, 10);

  const idsToReset: number[] = [];
  for (const row of occupiedRows) {
    if (wibHour >= 23 || !row.occupied_at) {
      idsToReset.push(row.id);
      continue;
    }
    const occDate = new Date(row.occupied_at);
    if (isNaN(occDate.getTime())) {
      idsToReset.push(row.id);
      continue;
    }
    const occWibStr = new Date(occDate.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
    if (occWibStr < todayWibStr) {
      idsToReset.push(row.id);
    }
  }

  if (idsToReset.length > 0) {
    const placeholders = idsToReset.map(() => '?').join(', ');
    await pool.execute(
      `UPDATE kedai_tables
       SET status = 'kosong',
           occupied_by_email = NULL,
           occupied_by_name = NULL,
           occupied_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id IN (${placeholders})`,
      idsToReset,
    );
  }
}

export function normalizeTableNumber(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('Nomor meja wajib diisi.');
  const match = raw.match(/(?:meja\s*)?(\d+)/i);
  if (!match) throw new Error('Nomor meja harus berupa angka.');
  return `Meja ${match[1].padStart(2, '0')}`;
}

export async function syncTableStatus(tableNumber: unknown, status: TableStatus) {
  const normalized = normalizeTableNumber(tableNumber);
  await pool.execute(
    'UPDATE kedai_tables SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE table_number = ?',
    [status, normalized],
  );
}

export async function releaseTableIfNoActiveOrders(tableNumber: unknown) {
  const normalized = normalizeTableNumber(tableNumber);
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS active_count FROM orders
     WHERE table_number = ? AND LOWER(COALESCE(order_status, status, '')) NOT IN
       ('selesai', 'completed', 'done', 'batal', 'dibatalkan', 'batal (kedaluwarsa)')`,
    [normalized],
  );
  const activeCount = Number((rows as any[])[0]?.active_count || 0);
  if (activeCount === 0) await releaseTable(normalized);
}

export async function releaseTable(tableNumber: unknown) {
  const normalized = normalizeTableNumber(tableNumber);
  await pool.execute(
    `UPDATE kedai_tables
     SET status = 'kosong',
         occupied_by_email = NULL,
         occupied_by_name = NULL,
         occupied_at = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE table_number = ?`,
    [normalized],
  );
}

export async function occupyTableForOrder(
  tableNumber: unknown,
  email?: string | null,
  name?: string | null,
) {
  const normalized = normalizeTableNumber(tableNumber);
  const cleanEmail = email ? String(email).trim() : null;
  const cleanName = name ? String(name).trim() : null;

  const [existingRows] = await pool.execute(
    'SELECT status, occupied_by_email, occupied_at FROM kedai_tables WHERE table_number = ? LIMIT 1',
    [normalized],
  );
  const existing = (existingRows as any[])[0];

  const isSameEmailOccupied =
    existing &&
    existing.status === 'terisi' &&
    existing.occupied_at &&
    cleanEmail &&
    existing.occupied_by_email &&
    String(existing.occupied_by_email).trim().toLowerCase() === cleanEmail.toLowerCase();

  if (isSameEmailOccupied) {
    await pool.execute(
      `UPDATE kedai_tables
       SET status = 'terisi',
           occupied_by_email = ?,
           occupied_by_name = COALESCE(?, occupied_by_name),
           updated_at = CURRENT_TIMESTAMP
       WHERE table_number = ?`,
      [cleanEmail, cleanName, normalized],
    );
  } else {
    await pool.execute(
      `UPDATE kedai_tables
       SET status = 'terisi',
           occupied_by_email = ?,
           occupied_by_name = ?,
           occupied_at = NOW(),
           updated_at = CURRENT_TIMESTAMP
       WHERE table_number = ?`,
      [cleanEmail, cleanName, normalized],
    );
  }
}

export async function syncTableForOrder(tableNumber: unknown) {
  await syncTableStatus(tableNumber, 'terisi');
}
