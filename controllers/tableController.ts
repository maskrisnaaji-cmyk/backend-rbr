import { Request, Response } from 'express';
import pool from '../config/db';
import { normalizeTableNumber, syncTableStatus } from '../models/tableModel';

export const getTables = async (_req: Request, res: Response) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, table_number, capacity, status, updated_at
       FROM kedai_tables ORDER BY CAST(SUBSTRING(table_number, 6) AS UNSIGNED), table_number`,
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error('[getTables]', error);
    res.status(500).json({ success: false, message: 'Gagal mengambil daftar meja.' });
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
      const status = String(req.body.status).toUpperCase();
      if (!['AVAILABLE', 'OCCUPIED'].includes(status)) throw new Error('Status meja tidak valid.');
      fields.push('status = ?'); values.push(status);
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
