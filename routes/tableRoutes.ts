import express from 'express';
import * as tableController from '../controllers/tableController';

const router = express.Router();
router.get('/', tableController.getTables);
router.post('/', tableController.createTable);
router.patch('/:id', tableController.updateTable);
router.delete('/:id', tableController.deleteTable);
export default router;
