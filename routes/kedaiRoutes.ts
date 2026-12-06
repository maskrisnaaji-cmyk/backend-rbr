import { Router } from 'express';
import {
  getOrders,
  createOrder,
  updateStatus,
  confirmPayment,
  deleteOrder,
} from '../controllers/kedaiController';

const router = Router();

router.get('/orders', getOrders);
router.post('/orders', createOrder);
router.patch('/orders/:id/status', updateStatus);
router.put('/orders/:id/status', updateStatus);
router.patch('/orders/:id/pay', confirmPayment);
router.delete('/orders/:id', deleteOrder);

export default router;
