import fs from 'fs';
import path from 'path';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  timezone: '+07:00',
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

interface ParityColumnSpec {
  table: string;
  column: string;
  definition: string;
}

const ENVIRONMENT_PARITY_COLUMNS: ParityColumnSpec[] = [
  // Tabel events / lokakarya
  { table: 'events', column: 'image', definition: 'VARCHAR(255) NULL' },
  { table: 'events', column: 'banner_image', definition: 'VARCHAR(255) NULL' },
  { table: 'events', column: 'poster', definition: 'VARCHAR(255) NULL' },
  { table: 'events', column: 'category', definition: 'VARCHAR(50) NULL' },
  { table: 'events', column: 'organizer_name', definition: 'VARCHAR(150) NULL' },
  { table: 'events', column: 'organizer_contact', definition: 'VARCHAR(100) NULL' },
  { table: 'events', column: 'organizer_email', definition: 'VARCHAR(150) NULL' },
  { table: 'events', column: 'description', definition: 'TEXT NULL' },
  { table: 'events', column: 'status_approval', definition: "VARCHAR(50) NULL DEFAULT 'approved'" },
  { table: 'events', column: 'rejection_reason', definition: 'TEXT NULL' },
  { table: 'events', column: 'booked_count', definition: 'INT NULL DEFAULT 0' },
  // Tabel orders (Kedai)
  { table: 'orders', column: 'order_code', definition: 'VARCHAR(50) NULL' },
  { table: 'orders', column: 'order_type', definition: "VARCHAR(20) NULL DEFAULT 'DINE IN'" },
  { table: 'orders', column: 'payment_method', definition: 'VARCHAR(50) NULL' },
  { table: 'orders', column: 'items_json', definition: 'TEXT NULL' },
  { table: 'orders', column: 'items_summary', definition: 'TEXT NULL' },
  { table: 'orders', column: 'expired_at', definition: 'TIMESTAMP NULL' },
  { table: 'orders', column: 'user_id', definition: 'INT NULL' },
  // Tabel ticket_transactions (Tiket Event)
  { table: 'ticket_transactions', column: 'order_id', definition: 'VARCHAR(100) NULL' },
  { table: 'ticket_transactions', column: 'quantity', definition: 'INT NULL DEFAULT 1' },
  { table: 'ticket_transactions', column: 'customer_phone', definition: 'VARCHAR(50) NULL' },
  { table: 'ticket_transactions', column: 'payment_proof', definition: 'VARCHAR(500) NULL' },
  { table: 'ticket_transactions', column: 'snap_token', definition: 'VARCHAR(255) NULL' },
  { table: 'ticket_transactions', column: 'redirect_url', definition: 'VARCHAR(500) NULL' },
  { table: 'ticket_transactions', column: 'payment_method', definition: 'VARCHAR(50) NULL' },
  { table: 'ticket_transactions', column: 'tier_id', definition: 'INT NULL' },
  { table: 'ticket_transactions', column: 'tier_name', definition: 'VARCHAR(50) NULL' },
  { table: 'ticket_transactions', column: 'user_id', definition: 'INT NULL' },
  { table: 'ticket_transactions', column: 'is_quota_deducted', definition: 'TINYINT(1) NOT NULL DEFAULT 0' },
  // Tabel event_presale_tiers (Reservasi sementara saat sellTier -> checkout)
  { table: 'event_presale_tiers', column: 'unclaimed_sold', definition: 'INT NOT NULL DEFAULT 0' },
  { table: 'event_presale_tiers', column: 'last_sell_at', definition: 'TIMESTAMP NULL' },
  // Tabel transactions (Payment Gateway)
  { table: 'transactions', column: 'order_type', definition: "VARCHAR(50) NULL DEFAULT 'kedai'" },
  { table: 'transactions', column: 'payment_method', definition: 'VARCHAR(50) NULL' },
  { table: 'transactions', column: 'payment_type', definition: 'VARCHAR(50) NULL' },
  { table: 'transactions', column: 'biller_code', definition: 'VARCHAR(50) NULL' },
  { table: 'transactions', column: 'bill_key', definition: 'VARCHAR(100) NULL' },
  { table: 'transactions', column: 'qr_string', definition: 'TEXT NULL' },
  { table: 'transactions', column: 'qr_url', definition: 'TEXT NULL' },
  { table: 'transactions', column: 'snap_token', definition: 'VARCHAR(255) NULL' },
  { table: 'transactions', column: 'redirect_url', definition: 'VARCHAR(500) NULL' },
  { table: 'transactions', column: 'items_json', definition: 'TEXT NULL' },
  { table: 'transactions', column: 'expired_at', definition: 'TIMESTAMP NULL' },
  // Tabel books, menus, users
  { table: 'books', column: 'cover_image', definition: 'VARCHAR(255) NULL' },
  { table: 'books', column: 'digital_url', definition: 'TEXT NULL' },
  { table: 'books', column: 'efaksimili_url', definition: 'TEXT NULL' },
  { table: 'menus', column: 'image', definition: 'VARCHAR(255) NULL' },
  { table: 'menus', column: 'is_available', definition: 'BOOLEAN NULL DEFAULT TRUE' },
  { table: 'users', column: 'phone', definition: 'VARCHAR(20) NULL' },
  { table: 'users', column: 'security_pin', definition: "VARCHAR(50) NULL DEFAULT 'RBR2026'" },
];

/**
 * Memastikan folder uploads (termasuk subfolder multer) dan kesetaraan kolom MySQL lokal
 * tersedia saat startup tanpa mengubah struktur kolom/data lama.
 */
export async function ensureEnvironmentParity(): Promise<void> {
  const uploadsRoot = path.resolve(__dirname, '..', 'uploads');
  const uploadDirs = [
    uploadsRoot,
    path.join(uploadsRoot, 'efaksimili'),
    path.join(uploadsRoot, 'workshops'),
  ];

  for (const dir of uploadDirs) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const dbName = process.env.DB_NAME || 'rumah_budaya_ratna';
  const [rows]: any = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = ?`,
    [dbName]
  );

  const tableColumns = new Map<string, Set<string>>();
  for (const row of rows || []) {
    const tName = String(row.TABLE_NAME || '').toLowerCase();
    const cName = String(row.COLUMN_NAME || '').toLowerCase();
    if (!tName || !cName) continue;
    if (!tableColumns.has(tName)) {
      tableColumns.set(tName, new Set<string>());
    }
    tableColumns.get(tName)!.add(cName);
  }

  for (const spec of ENVIRONMENT_PARITY_COLUMNS) {
    const existingCols = tableColumns.get(spec.table.toLowerCase());
    // Lewati tabel yang memang belum ada; tidak membuat/menghapus tabel secara paksa
    if (!existingCols) continue;
    if (existingCols.has(spec.column.toLowerCase())) continue;

    try {
      await pool.query(
        `ALTER TABLE \`${spec.table}\` ADD COLUMN \`${spec.column}\` ${spec.definition}`
      );
      existingCols.add(spec.column.toLowerCase());
      console.log(`  + [PARITY] Kolom '${spec.column}' ditambahkan ke tabel '${spec.table}'.`);
    } catch (err: any) {
      if (err.code === 'ER_DUP_FIELDNAME' || err.message?.includes('Duplicate column')) {
        existingCols.add(spec.column.toLowerCase());
        continue;
      }
      console.warn(`  ⚠️ [PARITY] Gagal menambah kolom ${spec.table}.${spec.column}:`, err.message);
    }
  }
}

(pool as any).ensureEnvironmentParity = ensureEnvironmentParity;

export default pool;
// @ts-ignore
module.exports = pool;
