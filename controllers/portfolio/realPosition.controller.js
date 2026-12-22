/**
 * RealPosition Controller — HTTP handlers cho position close (đóng vị thế thủ công).
 *
 * GET    /api/portfolios/:portfolioId/real-positions                       — Danh sách vị thế đang mở
 * POST   /api/portfolios/:portfolioId/real-positions/:positionId/close     — Đóng vị thế
 *
 * NOTE: CapitalService (pending settlement) sẽ được wire vào đây bởi Plan 06.
 * Controller này CHỈ làm: validate → ownership → service call → response.
 *
 * Phase 2 (VN market rules enforcement):
 * - Schema minimal (sell_price, sell_date, notes) — KHÔNG accept client exchange/reference_price.
 * - Handler body lookup position (DB) → validate tick + band theo position.exchange + DB ref.
 * - Graceful degrade: DB không có reference_price → skip band check + log warning.
 */

import Joi from 'joi';
import Portfolio from '../../models/Portfolio.js';
import Position from '../../models/Position.js';
import RealPositionService from '../../services/portfolio/realPositionService.js';
import {
  isValidTick,
  getTickSize,
  validatePriceInBand,
  isPastTradeDate,
  validateLotSize,
  ERRORS,
} from '../../services/shared/vnMarketRules.js';
import { getMarketData } from '../../services/shared/marketPriceService.js';
// KHONG import CapitalService -- Plan 06 se wire pending settlement vao day

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Lookup reference_price (VND) từ DB/market data cho band validation.
 * F0 graceful degrade: return null nếu không có → caller SKIP band check.
 * @param {string} symbol
 * @returns {Promise<number|null>}
 */
async function lookupReferencePriceVnd(symbol) {
  try {
    const info = await getMarketData(symbol);
    const ref = Number(info?.reference);
    return Number.isFinite(ref) && ref > 0 ? ref : null;
  } catch (e) {
    console.warn('[position] reference_price lookup error for', symbol, '-', e?.message);
    return null;
  }
}

// ─── Validation Schema ────────────────────────────────────────────────────────

export const closePositionSchema = Joi.object({
  sell_price: Joi.number().positive().required(),
  sell_date:  Joi.date().iso().required(),
  notes:      Joi.string().max(500).optional().allow('', null),
  // NOTE: exchange + reference_price KHÔNG accept từ client — server lookup từ position record + DB.
});

// ─── Helper ───────────────────────────────────────────────────────────────────

async function ensurePortfolioOwnership(req, res) {
  const portfolioId = req.params.portfolioId;
  const portfolio = await Portfolio.findById(portfolioId);
  if (!portfolio) {
    res.status(404).json({ success: false, message: 'Portfolio không tồn tại' });
    return null;
  }
  if (portfolio.user_id !== req.user.userId) {
    res.status(403).json({ success: false, message: 'Không có quyền truy cập portfolio này' });
    return null;
  }
  return portfolio;
}

// ─── Controllers ─────────────────────────────────────────────────────────────

/**
 * Lấy danh sách vị thế với filter status + pagination.
 * GET /api/portfolios/:portfolioId/real-positions?status=OPEN&page=1&limit=20
 * Nếu không truyền status → trả tất cả. Backward-compatible: không truyền params = OPEN only.
 */
export const getOpenPositions = async (req, res, next) => {
  try {
    const portfolio = await ensurePortfolioOwnership(req, res);
    if (!portfolio) return;

    const { status, page, limit } = req.query;

    // Nếu có query params → dùng listPositions (pagination + status filter)
    if (status || page || limit) {
      const result = await RealPositionService.listPositions(portfolio.id, {
        status: status || null,
        page: parseInt(page, 10) || 1,
        limit: parseInt(limit, 10) || 20,
      });
      return res.json({
        success: true,
        data: result.data,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages,
        },
      });
    }

    // Default: chỉ OPEN positions (backward-compatible)
    const positions = await RealPositionService.getOpenPositions(portfolio.id);
    return res.json({
      success: true,
      data: positions,
      count: positions.length,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Đóng vị thế thật (manual close) với sell price và P&L calculation.
 * POST /api/portfolios/:portfolioId/real-positions/:positionId/close
 */
export const closePosition = async (req, res, next) => {
  try {
    const portfolio = await ensurePortfolioOwnership(req, res);
    if (!portfolio) return;

    const positionId = req.params.positionId;
    const { sell_price, sell_date, notes } = req.validatedBody;

    // ─── Server-side position lookup (authority cho exchange + symbol) ─────
    const position = await Position.findById(positionId);
    if (!position) {
      return res.status(404).json({
        success: false,
        message: 'Position không tồn tại',
      });
    }
    if (position.portfolio_id !== portfolio.id) {
      return res.status(403).json({
        success: false,
        message: 'Không có quyền truy cập position này',
      });
    }

    // ─── Server-side tick validation (dùng position.exchange — không trust client) ──
    if (!isValidTick(sell_price, position.exchange)) {
      const tick = getTickSize(sell_price, position.exchange);
      return res.status(400).json({
        success: false,
        message: ERRORS.TICK_INVALID(tick, position.exchange),
      });
    }

    // ─── Server-side band validation (reference_price lookup từ DB) ────────
    // F0 graceful degrade: DB không có ref → SKIP band check + log warning.
    const pastTrade = isPastTradeDate(sell_date);
    const referenceVnd = pastTrade ? null : await lookupReferencePriceVnd(position.symbol);
    if (referenceVnd && referenceVnd > 0) {
      const bandCheck = validatePriceInBand(sell_price, position.exchange, referenceVnd);
      if (!bandCheck.ok) {
        return res.status(400).json({
          success: false,
          message: bandCheck.reason,
        });
      }
    } else if (!pastTrade) {
      console.warn('[position] No reference_price for', position.symbol, '— band check skipped');
    }

    // ─── MAP-08 (W2.4): Lot validation defensive — chỉ check khi quantity rõ ràng. ──
    // Lý do: position record được khởi tạo qua flow create-order đã validate lot;
    // check ở đây defensive, không chặn legacy/test rows chưa có quantity.
    const qtyNum = Number(position.quantity);
    if (Number.isFinite(qtyNum) && qtyNum > 0) {
      const lotCheck = validateLotSize(qtyNum, position.exchange);
      if (!lotCheck.ok) {
        return res.status(400).json({
          success: false,
          message: `Khối lượng vị thế (${position.quantity}) không hợp lệ — ${lotCheck.reason}. Liên hệ hỗ trợ.`,
        });
      }
    }

    // NOTE: Pending settlement (CapitalService.addPendingSettlement) sẽ được thêm bởi Plan 06
    const result = await RealPositionService.closePosition(positionId, {
      sellPrice: sell_price,
      sellDate: sell_date,
      portfolioId: portfolio.id,
      notes,
    });

    return res.json({
      success: true,
      data: {
        position: result.position,
        pnl: result.pnl,
        sellOrder: result.sellOrder,
      },
    });
  } catch (error) {
    next(error);
  }
};
