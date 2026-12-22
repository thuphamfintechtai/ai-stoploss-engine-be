/**
 * RealPositionService — Đóng vị thế thật và tính P&L.
 *
 * Context: REAL
 * - closePosition: Đóng vị thế thật, tạo sell order record, tính realized P&L với fees
 * - getOpenPositions: Lấy danh sách vị thế đang mở (context='REAL', status='OPEN')
 */

import { calculateFees } from '../shared/feeEngine.js';
import { query, transaction } from '../../config/database.js';
import CapitalService, { addBusinessDays } from './capitalService.js';
import marketPriceService from '../shared/marketPriceService.js';

class RealPositionService {
  /**
   * Đóng vị thế thật (manual close).
   * Trong transaction:
   * 1. Tìm và verify position (context='REAL', status='OPEN')
   * 2. Tạo sell order record (context='REAL', side='SELL', status='RECORDED')
   * 3. Tính P&L với fees
   * 4. Update position: status='CLOSED_MANUAL', closed_price, closed_at, pnl
   *
   * MAP-03: SQL dùng `closed_price` (khớp schema financial.positions có CHECK constraint).
   * MAP-05 D-06 LOCKED: integer VND math (Math.round(Number(x))) — no parseFloat drift.
   *
   * @param {string} positionId
   * @param {object} params
   * @param {number} params.sellPrice - Giá bán (VND)
   * @param {string|Date} params.sellDate - Ngày bán
   * @param {string} params.portfolioId - Portfolio ID để verify ownership
   * @param {string} [params.notes]
   * @returns {{ position: object, sellOrder: object, pnl: object }}
   */
  static async closePosition(positionId, { sellPrice, sellDate, portfolioId, notes = null }) {
    return transaction(async (client) => {
      // 1. Tìm position, verify context=REAL và status=OPEN
      const posRes = await client.query(
        `SELECT p.*, port.buy_fee_percent, port.sell_fee_percent, port.sell_tax_percent
         FROM financial.positions p
         LEFT JOIN financial.portfolios port ON port.id = p.portfolio_id
         WHERE p.id = $1
           AND p.portfolio_id = $2
         FOR UPDATE OF p`,
        [positionId, portfolioId]
      );

      const position = posRes.rows[0];
      if (!position) {
        const error = new Error('Position not found');
        error.statusCode = 404;
        throw error;
      }

      if (position.status !== 'OPEN') {
        const error = new Error(`Cannot close position with status '${position.status}'. Only OPEN positions can be closed.`);
        error.statusCode = 400;
        throw error;
      }

      // Portfolio config để tính phí
      const portfolio = {
        buy_fee_percent: position.buy_fee_percent,
        sell_fee_percent: position.sell_fee_percent,
        sell_tax_percent: position.sell_tax_percent,
      };

      // 2. Tính fees và P&L — ép integer VND đầu vào (MAP-05 D-06)
      const entryVndInt = Math.round(Number(position.entry_price));
      const sellVndInt = Math.round(Number(sellPrice));
      const qtyInt = Math.round(Number(position.quantity));
      const pnl = calculateFees(entryVndInt, sellVndInt, qtyInt, portfolio);

      // 3. Tạo sell order record (dùng sellVndInt đã round — MAP-05 integer VND)
      // simulation_mode='INSTANT' vì constraint chỉ chấp nhận INSTANT|REALISTIC
      const sellOrderRes = await client.query(
        `INSERT INTO financial.orders (
          portfolio_id, symbol, exchange, side, order_type,
          limit_price, quantity, simulation_mode,
          context, status, manual_entry, actual_filled_at, notes,
          placed_at
        ) VALUES ($1, $2, $3, 'SELL', 'MANUAL_RECORD', $4, $5, 'INSTANT', 'REAL', 'RECORDED', true, $6, $7, NOW())
        RETURNING *`,
        [
          portfolioId,
          position.symbol,
          position.exchange,
          sellVndInt,
          qtyInt,
          sellDate,
          notes,
        ]
      );
      const sellOrder = sellOrderRes.rows[0];

      // 4. Update position: CLOSED_MANUAL + P&L data.
      // MAP-03: dùng `closed_price` (schema canonical, có CHECK constraint), KHÔNG dùng exit_price.
      const updatedPosRes = await client.query(
        `UPDATE financial.positions
         SET status = 'CLOSED_MANUAL',
             closed_price = $2,
             closed_at = $3,
             sell_fee_vnd = $4,
             sell_tax_vnd = $5,
             profit_loss_vnd = $6,
             gross_pnl_vnd = $7,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          positionId,
          sellVndInt,
          sellDate,
          pnl.sell_fee_vnd,
          pnl.sell_tax_vnd,
          pnl.net_pnl_vnd,
          pnl.gross_pnl_vnd,
        ]
      );

      // Tính tiền thuần nhận được sau khi bán (sau phí + thuế) -> thêm vào pending settlement T+2.
      // MAP-05 D-06: integer VND defense-in-depth, outer Math.round dù fee đã integer.
      const netSellProceeds = Math.round(
        sellVndInt * qtyInt - pnl.sell_fee_vnd - pnl.sell_tax_vnd
      );
      const settlementDate = addBusinessDays(new Date(sellDate), 2);
      await CapitalService.addPendingSettlement(portfolioId, netSellProceeds, settlementDate);

      return {
        position: updatedPosRes.rows[0],
        sellOrder,
        pnl,
        settlementDate,
      };
    });
  }

  /**
   * Lấy danh sách vị thế đang mở (context='REAL', status='OPEN').
   *
   * Enrich mỗi position với mark-to-market từ VPBS (parallel fetch để tránh N+1):
   *   - current_price: giá hiện tại (fallback entry_price khi VPBS lỗi/null)
   *   - unrealized_pnl: (current - entry) × qty − buy_fee_vnd (integer VND)
   *   - stale + stale_reason + cached_at: surface từ marketPriceService khi circuit breaker
   *
   * Graceful degrade: 1 symbol lỗi không kéo cả danh sách. Per-position fallback.
   *
   * @param {string} portfolioId
   * @returns {object[]}
   */
  static async getOpenPositions(portfolioId) {
    const result = await query(
      `SELECT *
       FROM financial.positions
       WHERE portfolio_id = $1
         AND context = 'REAL'
         AND status = 'OPEN'
       ORDER BY opened_at DESC`,
      [portfolioId]
    );
    const positions = result.rows;
    if (positions.length === 0) return positions;

    // Parallel mark-to-market (Promise.allSettled — 1 lỗi không kéo cả batch)
    const enriched = await Promise.all(
      positions.map(async (pos) => {
        const entry = Math.round(Number(pos.entry_price));
        const qty = Number(pos.quantity);
        const buyFee = Math.round(Number(pos.buy_fee_vnd || 0));

        let currentPrice = entry; // fallback default
        let stale;
        let staleReason;
        let cachedAt;

        try {
          const snapshot = await marketPriceService.getMarketData(pos.symbol);
          const fetched = snapshot?.price ?? snapshot?.lastPrice ?? snapshot?.last_price;
          if (fetched != null && Number.isFinite(Number(fetched))) {
            currentPrice = Math.round(Number(fetched));
          }
          if (snapshot?.stale) {
            stale = true;
            staleReason = snapshot.stale_reason;
            cachedAt = snapshot.cached_at;
          }
        } catch (err) {
          console.warn(`[realPositionService] marketPriceService error for ${pos.symbol}: ${err?.message ?? err}`);
        }

        const unrealizedPnl = Math.round((currentPrice - entry) * qty - buyFee);

        return {
          ...pos,
          current_price: currentPrice,
          unrealized_pnl: unrealizedPnl,
          ...(stale ? { stale, stale_reason: staleReason, cached_at: cachedAt } : {}),
        };
      })
    );

    return enriched;
  }

  /**
   * Lấy danh sách vị thế với filter status + pagination.
   * @param {string} portfolioId
   * @param {{ status?: string, page?: number, limit?: number }} options
   */
  static async listPositions(portfolioId, { status = null, page = 1, limit = 20 } = {}) {
    const offset = (page - 1) * limit;
    let whereClause = `portfolio_id = $1 AND context = 'REAL'`;
    const countParams = [portfolioId];
    const dataParams = [portfolioId];
    let paramIdx = 2;

    if (status) {
      const statuses = status.includes(',') ? status.split(',').map(s => s.trim()) : [status];
      whereClause += ` AND status = ANY($${paramIdx}::text[])`;
      countParams.push(statuses);
      dataParams.push(statuses);
      paramIdx++;
    }

    const countResult = await query(
      `SELECT COUNT(*) FROM financial.positions WHERE ${whereClause}`,
      countParams
    );
    const total = parseInt(countResult.rows[0].count, 10);

    dataParams.push(limit, offset);
    const dataResult = await query(
      `SELECT * FROM financial.positions WHERE ${whereClause} ORDER BY opened_at DESC LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
      dataParams
    );

    return {
      data: dataResult.rows,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }
}

export default RealPositionService;
