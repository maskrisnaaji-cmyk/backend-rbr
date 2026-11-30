import express from 'express';
import {
  getAllCoupons,
  createCoupon,
  updateCoupon,
  deleteCoupon,
} from '../controllers/couponController';

const router = express.Router();

router.get('/', getAllCoupons);
router.post('/', createCoupon);
router.patch('/:id', updateCoupon);
router.put('/:id', updateCoupon);
router.delete('/:id', deleteCoupon);

export default router;
module.exports = router;
