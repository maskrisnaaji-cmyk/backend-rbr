import express from 'express';
import {
  getAllBooks,
  getBookById,
  createBook,
  updateBook,
  deleteBook,
  uploadEfaksimiliBook,
} from '../controllers/bookController';
import {
  uploadEfaksimiliPdf,
  uploadEfaksimiliOptional,
} from '../middleware/uploadMiddleware';

const router = express.Router();

// REST API Pustaka / Books
router.get('/', getAllBooks);
router.post('/upload-efaksimili', uploadEfaksimiliPdf, uploadEfaksimiliBook);
router.get('/:id', getBookById);
router.post('/', uploadEfaksimiliOptional, createBook);
router.put('/:id', uploadEfaksimiliOptional, updateBook);
router.delete('/:id', deleteBook);

export default router;
module.exports = router;
