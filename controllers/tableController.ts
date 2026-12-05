import { Request, Response } from 'express';
import pool from '../config/db';
import {
  autoResetExpiredTables,
  formatWibTimeHHmm,
  normalizeTableNumber,
  releaseTable,
} from '../models/tableModel';

export const getTables = async (req: Request, res: Response) => {
  try {
    await autoResetExpiredTables();

    const queryEmail = String(req.query.email || '').trim().toLowerCase();
    const [rows] = await pool.query(
      `SELECT id, table_number, capacity, status, occupied_by_email, occupied_by_name, occupied_at, updated_at
       FROM kedai_tables ORDER BY CAST(SUBSTRING(table_number, 6) AS UNSIGNED), table_number`,
    );

    const normalizeStatus = (raw: unknown): 'kosong' | 'terisi' => {
      const s = String(raw || '').trim().toLowerCase();
      return s === 'terisi' || s === 'occupied' ? 'terisi' : 'kosong';
    };

    const formatted = (rows as any[]).map((row) => {
      const status = normalizeStatus(row.status);
      return {
        ...row,
        status,
        occupied_since: status === 'terisi' ? formatWibTimeHHmm(row.occupied_at) : null,
      };
    });

    const occupiedCount = formatted.filter((t) => t.status === 'terisi').length;
    const availableCount = formatted.filter((t) => t.status === 'kosong').length;
    const activeTable = queryEmail
      ? formatted.find(
          (t) =>
            t.status === 'terisi' &&
            t.occupied_by_email &&
            String(t.occupied_by_email).trim().toLowerCase() === queryEmail,
        ) || null
      : null;

    res.json({
      success: true,
      tables: formatted,
      data: formatted,
      occupied_count: occupiedCount,
      available_count: availableCount,
      total_count: 8,
      active_table: activeTable,
    });
  } catch (error) {
    console.error('[getTables]', error);
    res.status(500).json({ success: false, message: 'Gagal mengambil daftar meja.' });
  }
};

export const releaseTableHandler = async (req: Request, res: Response) => {
  try {
    const rawTable = req.body.table_number ?? req.body.table;
    const rawId = req.body.id;

    let tableNumber: string;
    if (rawTable) {
      tableNumber = normalizeTableNumber(rawTable);
    } else if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
      const [idRows] = await pool.execute('SELECT table_number FROM kedai_tables WHERE id = ?', [rawId]);
      const found = (idRows as any[])[0];
      if (!found) {
        return res.status(404).json({ success: false, message: 'Meja tidak ditemukan.' });
      }
      tableNumber = found.table_number;
    } else {
      return res.status(400).json({ success: false, message: 'Nomor meja atau ID meja wajib diisi.' });
    }

    await releaseTable(tableNumber);

    const [rows] = await pool.execute('SELECT * FROM kedai_tables WHERE table_number = ?', [tableNumber]);
    res.json({
      success: true,
      message: `${tableNumber} berhasil dikosongkan.`,
      data: (rows as any[])[0] || null,
    });
  } catch (error: any) {
    console.error('[releaseTableHandler]', error);
    res.status(400).json({ success: false, message: error.message || 'Gagal mengosongkan meja.' });
  }
};

export const createTable = async (req: Request, res: Response) => {
  try {
    const tableNumber = normalizeTableNumber(req.body.table_number);
    const capacity = Math.max(1, Number(req.body.capacity) || 2);
    const [result] = await pool.execute(
      'INSERT INTO kedai_tables (table_number, capacity) VALUES (?, ?)',
      [tableNumber, capacity],
    );
    const [rows] = await pool.execute('SELECT * FROM kedai_tables WHERE id = ?', [(result as any).insertId]);
    res.status(201).json({ success: true, data: (rows as any[])[0] });
  } catch (error: any) {
    const duplicate = error?.code === 'ER_DUP_ENTRY';
    res.status(duplicate ? 409 : 400).json({
      success: false,
      message: duplicate ? 'Nomor meja sudah digunakan.' : (error.message || 'Gagal menambah meja.'),
    });
  }
};

export const updateTable = async (req: Request, res: Response) => {
  try {
    const fields: string[] = [];
    const values: any[] = [];
    if (req.body.table_number !== undefined) {
      fields.push('table_number = ?'); values.push(normalizeTableNumber(req.body.table_number));
    }
    if (req.body.capacity !== undefined) {
      const capacity = Number(req.body.capacity);
      if (!Number.isInteger(capacity) || capacity < 1) throw new Error('Kapasitas harus berupa angka minimal 1.');
      fields.push('capacity = ?'); values.push(capacity);
    }
    if (req.body.status !== undefined) {
      const rawStatus = String(req.body.status).trim().toLowerCase();
      const statusMap: Record<string, string> = {
        kosong: 'kosong',
        available: 'kosong',
        terisi: 'terisi',
        occupied: 'terisi',
      };
      const status = statusMap[rawStatus];
      if (!status) throw new Error('Status meja tidak valid.');
      fields.push('status = ?'); values.push(status);
      if (status === 'kosong') {
        fields.push('occupied_by_email = NULL', 'occupied_by_name = NULL', 'occupied_at = NULL');
      }
    }
    if (!fields.length) return res.status(400).json({ success: false, message: 'Tidak ada data yang diubah.' });
    fields.push('updated_at = CURRENT_TIMESTAMP');
    values.push(req.params.id);
    const [result] = await pool.execute(`UPDATE kedai_tables SET ${fields.join(', ')} WHERE id = ?`, values);
    if (!(result as any).affectedRows) return res.status(404).json({ success: false, message: 'Meja tidak ditemukan.' });
    const [rows] = await pool.execute('SELECT * FROM kedai_tables WHERE id = ?', [req.params.id]);
    res.json({ success: true, data: (rows as any[])[0] });
  } catch (error: any) {
    res.status(error?.code === 'ER_DUP_ENTRY' ? 409 : 400).json({ success: false, message: error.message || 'Gagal mengubah meja.' });
  }
};

export const deleteTable = async (req: Request, res: Response) => {
  try {
    const [result] = await pool.execute('DELETE FROM kedai_tables WHERE id = ?', [req.params.id]);
    if (!(result as any).affectedRows) return res.status(404).json({ success: false, message: 'Meja tidak ditemukan.' });
    res.json({ success: true, message: 'Meja berhasil dihapus.' });
  } catch (error) {
    console.error('[deleteTable]', error);
    res.status(500).json({ success: false, message: 'Gagal menghapus meja.' });
  }
};
