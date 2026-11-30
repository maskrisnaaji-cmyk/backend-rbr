import pool from '../config/db';

export type TableStatus = 'AVAILABLE' | 'OCCUPIED';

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
  if (activeCount === 0) await syncTableStatus(normalized, 'AVAILABLE');
}

export async function syncTableForOrder(tableNumber: unknown) {
  await syncTableStatus(tableNumber, 'OCCUPIED');
}
