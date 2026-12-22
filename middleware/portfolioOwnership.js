import { query } from '../config/database.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Chặn đọc danh mục của người khác qua các endpoint nhận `portfolio_id` ở query hoặc body.
 * Đặt sau authenticateToken. Thiếu hoặc sai định dạng thì để handler tự trả lỗi 400.
 */
export async function requireOwnedPortfolio(req, res, next) {
  try {
    const portfolioId = req.method === 'POST' ? req.body?.portfolio_id : req.query.portfolio_id;
    if (!portfolioId) return next();
    if (typeof portfolioId !== 'string' || !UUID.test(portfolioId)) {
      return res.status(400).json({ success: false, message: 'portfolio_id không hợp lệ' });
    }
    const { rows } = await query(
      'SELECT 1 FROM financial.portfolios WHERE id = $1 AND user_id = $2',
      [portfolioId, req.user.userId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Portfolio không tồn tại' });
    }
    next();
  } catch (error) {
    next(error);
  }
}

export default requireOwnedPortfolio;
