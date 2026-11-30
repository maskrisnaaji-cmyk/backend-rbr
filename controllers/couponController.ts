import { Request, Response } from 'express';
import {
  getAllCoupons as getAllCouponsModel,
  createCoupon as createCouponModel,
  getCouponById,
  deleteCoupon as deleteCouponModel,
  updateCoupon as updateCouponModel,
} from '../models/couponModel';

export async function getAllCoupons(req: Request, res: Response) {
  try {
    const rows = await getAllCouponsModel();
    const rawCategory = String(req.query.category || req.query.type || '').trim().toLowerCase();

    if (rawCategory === 'agenda' || rawCategory === 'maroon') {
      const filtered = (rows as any[]).filter((row) => {
        const isActive = row.is_active === 1 || row.is_active === true || row.status === 'Aktif';
        const theme = String(row.theme || 'maroon').toLowerCase();
        return isActive && (theme === 'maroon' || theme === 'agenda');
      });
      return res.json(filtered);
    }

    if (rawCategory === 'kedai' || rawCategory === 'amber') {
      const filtered = (rows as any[]).filter((row) => {
        const isActive = row.is_active === 1 || row.is_active === true || row.status === 'Aktif';
        const theme = String(row.theme || 'maroon').toLowerCase();
        return isActive && (theme === 'amber' || theme === 'kedai');
      });
      return res.json(filtered);
    }

    res.json(rows);
  } catch (err) {
    console.error('[getAllCoupons]', err);
    res.status(500).json({ message: 'Gagal mengambil data kupon.' });
  }
}

export async function updateCoupon(req: Request, res: Response) {
  try {
    const { code, desc, description: rawDesc, discount_type, discount_value, target_member, applicable_to, theme } = req.body;
    const normalizedCode = String(code || '').trim().toUpperCase();
    const finalDesc = String(desc || rawDesc || '').trim();
    const applicableTo = String(applicable_to || '').trim().toUpperCase();
    if (!normalizedCode || !finalDesc || !['ALL', 'KEDAI', 'AGENDA'].includes(applicableTo)) {
      return res.status(400).json({ message: 'Kode, deskripsi, dan peruntukan kupon wajib diisi.' });
    }
    const active = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : 1;
    const result = await updateCouponModel(req.params.id, {
      code: normalizedCode,
      desc: finalDesc,
      discountType: String(discount_type || 'percent').toLowerCase(),
      discountValue: Number(discount_value) || 0,
      targetMember: target_member === 'verified' ? 'verified' : 'all',
      applicableTo,
      isActive: active,
      status: active ? 'Aktif' : 'Nonaktif',
      theme: theme || 'maroon',
    });
    if (!result.affectedRows) return res.status(404).json({ message: 'Kupon tidak ditemukan.' });
    const rows = await getCouponById(req.params.id);
    res.json(rows[0]);
  } catch (err: any) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Kode kupon sudah digunakan.' });
    console.error('[updateCoupon]', err);
    res.status(500).json({ message: 'Gagal mengubah kupon.' });
  }
}

export async function createCoupon(req: Request, res: Response) {
  try {
    const {
      code,
      desc,
      description: rawDesc,
      discount_type,
      discount_value,
      target_member,
      applicable_to,
      is_active,
      status,
      theme,
    } = req.body;

    const normalizedCode = String(code || '').trim().toUpperCase();
    const finalDesc = String(desc || rawDesc || '').trim();

    if (!normalizedCode || !finalDesc) {
      return res.status(400).json({ message: 'Kode dan deskripsi kupon wajib diisi.' });
    }

    // Ekstraksi otomatis discount_type & discount_value jika form tidak mengirimnya secara eksplisit
    let dType = discount_type ? String(discount_type).toLowerCase() : '';
    let dVal = Number(discount_value) || 0;

    if (!dType || !dVal) {
      const percentMatch = finalDesc.match(/(\d+)\s*%/);
      const fixedMatch = finalDesc.match(/Rp\s*([\d.]+)/i);
      if (percentMatch) {
        dType = 'percent';
        dVal = parseInt(percentMatch[1], 10);
      } else if (fixedMatch) {
        dType = 'fixed';
        dVal = parseInt(fixedMatch[1].replace(/\./g, ''), 10);
      } else {
        dType = dType || 'percent';
        dVal = dVal || 10;
      }
    }

    const target = target_member === 'verified' ? 'verified' : 'all';
    const requestedApplicableTo = String(applicable_to || '').trim().toUpperCase();
    const applicableTo = ['ALL', 'KEDAI', 'AGENDA'].includes(requestedApplicableTo)
      ? requestedApplicableTo
      : 'ALL';
    const active = is_active !== undefined ? (is_active ? 1 : 0) : (status === 'Nonaktif' ? 0 : 1);
    const statusVal = active ? 'Aktif' : 'Nonaktif';
    const themeVal = theme || (dType === 'fixed' ? 'amber' : 'maroon');

    const result = await createCouponModel(
      normalizedCode,
      finalDesc,
      dType,
      dVal,
      target,
      applicableTo,
      active,
      statusVal,
      themeVal
    );

    const rows = await getCouponById(result.insertId);
    res.status(201).json(rows[0]);
  } catch (err: any) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Kode kupon sudah digunakan.' });
    }
    console.error('[createCoupon]', err);
    res.status(500).json({ message: 'Gagal menambahkan kupon.' });
  }
}

export async function deleteCoupon(req: Request, res: Response) {
  try {
    const result = await deleteCouponModel(req.params.id);
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Kupon tidak ditemukan.' });
    }
    res.json({ message: 'Kupon berhasil dihapus.' });
  } catch (err) {
    console.error('[deleteCoupon]', err);
    res.status(500).json({ message: 'Gagal menghapus kupon.' });
  }
}

module.exports = { getAllCoupons, createCoupon, updateCoupon, deleteCoupon };
