/**
 * PortfolioOverview Controller — Cross-portfolio aggregate cho user dashboard (Phase 8 D-08, MP-05).
 *
 * GET /api/portfolios/overview
 *
 * Aggregates ALL portfolios owned by req.user.userId — total NAV, total P&L,
 * allocation by portfolio_type, summary per portfolio.
 *
 * Response shape (CONTEXT.md <specifics> LOCKED):
 *   {
 *     success: true,
 *     data: {
 *       portfolios: [
 *         { id, name, portfolio_type, nav_vnd, pnl_vnd, pnl_pct,
 *           open_positions, risk_usage_pct }
 *       ],
 *       totals: {
 *         total_nav_vnd, total_pnl_vnd, total_pnl_pct, total_open_positions,
 *         allocation_by_type: [ { type, value_vnd, pct } x 3 (LONG_TERM/SWING/DAY_TRADE always) ]
 *       }
 *     }
 *   }
 *
 * Policy:
 *   - T-08-01 mitigation: SQL `WHERE po.user_id = $1` — NO portfolioId param, no loop ownership check.
 *   - T-08-03 mitigation: single CTE query for portfolio aggregates — no N+1. Total = 2 SQL roundtrips
 *     regardless of portfolio count (1 CTE + 1 positions fetch for unrealized calc).
 *   - D-23 LOCKED NAV formula: nav_vnd = available_cash + pending_settlement_cash + invested_value + unrealized_pnl
 *   - Graceful degrade: market service fail per-symbol → that symbol's unrealized contribution = 0
 *     (endpoint still returns 200, NOT 500).
 *   - MAP-05 integer VND math (Math.round(Number(x))) on all returned money values.
 *   - D-19 pitfall: route MUST be registered BEFORE /:id (Express matches first-defined).
 */

import { query } from '../../config/database.js';
import { getMarketData } from '../../services/shared/marketPriceService.js';
import { PRESET_KEYS } from '../../services/portfolio/portfolioPresets.js';

export const getOverview = async (req, res, next) => {
  try {
    const userId = req.user.userId;

    // 1. Per-portfolio CTE aggregate (RESEARCH §4 — single query, no N+1).
    //    Joins financial.positions (FILTER status=OPEN for invested+risk; status LIKE 'CLOSED%' for realized).
    const aggRes = await query(
      `WITH pos_agg AS (
        SELECT
          p.portfolio_id,
          COUNT(*) FILTER (WHERE p.status = 'OPEN') AS open_count,
          COALESCE(SUM(p.entry_price * p.quantity) FILTER (WHERE p.status = 'OPEN'), 0) AS invested_value,
          COALESCE(SUM(p.profit_loss_vnd) FILTER (WHERE p.status LIKE 'CLOSED%'), 0) AS realized_pnl,
          COALESCE(SUM(p.risk_value_vnd) FILTER (WHERE p.status = 'OPEN'), 0) AS current_risk_vnd
        FROM financial.positions p
        WHERE p.context = 'REAL'
        GROUP BY p.portfolio_id
      )
      SELECT
        po.id, po.name, po.portfolio_type, po.total_balance,
        po.available_cash, COALESCE(po.pending_settlement_cash, 0) AS pending_settlement_cash,
        po.max_risk_percent,
        COALESCE(pa.open_count, 0)        AS open_positions,
        COALESCE(pa.invested_value, 0)    AS invested_value,
        COALESCE(pa.realized_pnl, 0)      AS realized_pnl,
        COALESCE(pa.current_risk_vnd, 0)  AS current_risk_vnd
      FROM financial.portfolios po
      LEFT JOIN pos_agg pa ON pa.portfolio_id = po.id
      WHERE po.user_id = $1
      ORDER BY po.created_at DESC`,
      [userId]
    );

    const portfolios = aggRes.rows;

    // Empty state — return consistent shape (3 allocation types với value=0) cho UI render pie chart nhất quán.
    if (portfolios.length === 0) {
      return res.json({
        success: true,
        data: {
          portfolios: [],
          totals: {
            total_nav_vnd: 0,
            total_pnl_vnd: 0,
            total_pnl_pct: 0,
            total_open_positions: 0,
            allocation_by_type: PRESET_KEYS.map((t) => ({ type: t, value_vnd: 0, pct: 0 })),
          },
        },
      });
    }

    // 2. Fetch OPEN real positions for ALL user portfolios — used cho unrealized P/L mark-to-market.
    //    Subquery scopes by user_id (defense-in-depth — same ownership boundary).
    const posRes = await query(
      `SELECT portfolio_id, symbol, exchange, entry_price, quantity
       FROM financial.positions
       WHERE status = 'OPEN' AND context = 'REAL'
         AND portfolio_id IN (SELECT id FROM financial.portfolios WHERE user_id = $1)`,
      [userId]
    );
    const openPositions = posRes.rows;

    // 3. Dedup symbols → parallel market data fetch with graceful degrade.
    //    Promise.allSettled means one symbol failing won't fail the whole response.
    const symbols = [...new Set(openPositions.map((p) => p.symbol))];
    const priceMap = {};
    await Promise.allSettled(
      symbols.map(async (sym) => {
        try {
          const data = await getMarketData(sym);
          // marketPriceService trả giá VND raw (e.g. 50000). Fields: price, reference. Fallback chain.
          const raw = data?.price ?? data?.lastPrice ?? data?.reference;
          if (raw != null && Number(raw) > 0) {
            priceMap[sym] = Number(raw);
          }
        } catch (e) {
          console.warn(`[portfolioOverview] getMarketData ${sym} failed:`, e?.message || e);
        }
      })
    );

    // 4. Compute unrealized P/L per portfolio.
    //    Symbol không có price → skip → unrealized contribution = 0 (graceful degrade).
    const unrealizedByPortfolio = {};
    for (const pos of openPositions) {
      const cur = priceMap[pos.symbol];
      if (cur == null) continue;
      const pnl = (cur - Number(pos.entry_price)) * Number(pos.quantity);
      unrealizedByPortfolio[pos.portfolio_id] = (unrealizedByPortfolio[pos.portfolio_id] || 0) + pnl;
    }

    // 5. Compose per-portfolio items + roll up totals.
    let totalNav = 0;
    let totalPnl = 0;
    let totalBalanceSum = 0;
    let totalOpenPositions = 0;
    const allocationMap = Object.fromEntries(PRESET_KEYS.map((t) => [t, 0]));

    const portfolioItems = portfolios.map((p) => {
      const totalBalance = Math.round(Number(p.total_balance) || 0);
      const availableCash = Math.round(Number(p.available_cash) || 0);
      const pendingSettlement = Math.round(Number(p.pending_settlement_cash) || 0);
      const investedValue = Math.round(Number(p.invested_value) || 0);
      const realizedPnl = Math.round(Number(p.realized_pnl) || 0);
      const currentRiskVnd = Math.round(Number(p.current_risk_vnd) || 0);
      const maxRiskPct = Number(p.max_risk_percent) || 0;
      const unrealizedPnl = Math.round(unrealizedByPortfolio[p.id] || 0);

      // D-23 LOCKED NAV formula
      const navVnd = availableCash + pendingSettlement + investedValue + unrealizedPnl;
      const pnlVnd = realizedPnl + unrealizedPnl;
      const pnlPct = totalBalance > 0 ? (pnlVnd / totalBalance) * 100 : 0;
      const riskBudgetVnd = maxRiskPct > 0 ? totalBalance * (maxRiskPct / 100) : 0;
      const riskUsagePct = riskBudgetVnd > 0 ? (currentRiskVnd / riskBudgetVnd) * 100 : 0;

      totalNav += navVnd;
      totalPnl += pnlVnd;
      totalBalanceSum += totalBalance;
      totalOpenPositions += Number(p.open_positions) || 0;
      if (allocationMap[p.portfolio_type] !== undefined) {
        allocationMap[p.portfolio_type] += navVnd;
      }

      return {
        id: p.id,
        name: p.name,
        portfolio_type: p.portfolio_type,
        nav_vnd: navVnd,
        pnl_vnd: pnlVnd,
        pnl_pct: Number(pnlPct.toFixed(2)),
        open_positions: Number(p.open_positions) || 0,
        risk_usage_pct: Number(riskUsagePct.toFixed(2)),
      };
    });

    const totalPnlPct =
      totalBalanceSum > 0 ? Number(((totalPnl / totalBalanceSum) * 100).toFixed(2)) : 0;
    const allocationByType = PRESET_KEYS.map((t) => ({
      type: t,
      value_vnd: allocationMap[t] || 0,
      pct: totalNav > 0 ? Number(((allocationMap[t] / totalNav) * 100).toFixed(2)) : 0,
    }));

    return res.json({
      success: true,
      data: {
        portfolios: portfolioItems,
        totals: {
          total_nav_vnd: totalNav,
          total_pnl_vnd: totalPnl,
          total_pnl_pct: totalPnlPct,
          total_open_positions: totalOpenPositions,
          allocation_by_type: allocationByType,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export default { getOverview };
