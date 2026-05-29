/**
 * Tests cho portfolioOverview controller — GET /api/portfolios/overview (Phase 8 Plan 08-02, MP-05).
 *
 * Coverage:
 *   - Empty state (no portfolios) → shape consistent với 3 allocation entries value=0
 *   - 2 portfolios + 0 positions → allocation_by_type pct math correct
 *   - 1 portfolio + 1 OPEN position + market service throws → graceful degrade (200, unrealized=0)
 *   - SQL ownership scope — `WHERE po.user_id = $1` (T-08-01 mitigation, MAP-07)
 *   - Divide-by-zero safe (total_balance=0 → pnl_pct=0)
 *   - Single CTE query — no N+1 (T-08-03 mitigation)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
  default: {},
}));
vi.mock('../../services/shared/marketPriceService.js', () => ({
  getMarketData: vi.fn(),
  default: {},
}));

import { query } from '../../config/database.js';
import { getMarketData } from '../../services/shared/marketPriceService.js';
import { getOverview } from '../../controllers/portfolio/portfolioOverview.controller.js';

const mockReq = (userId) => ({ user: { userId } });
const mockRes = () => {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  return res;
};

describe('getOverview — empty state (MP-05)', () => {
  beforeEach(() => {
    query.mockReset();
    getMarketData.mockReset();
  });

  it('returns empty shape with 3 allocation entries when user has no portfolios', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.portfolios).toEqual([]);
    expect(body.data.totals.total_nav_vnd).toBe(0);
    expect(body.data.totals.total_pnl_vnd).toBe(0);
    expect(body.data.totals.total_pnl_pct).toBe(0);
    expect(body.data.totals.total_open_positions).toBe(0);
    expect(body.data.totals.allocation_by_type).toHaveLength(3);
    expect(body.data.totals.allocation_by_type.map((a) => a.type).sort())
      .toEqual(['DAY_TRADE', 'LONG_TERM', 'SWING']);
    // All 3 entries value=0, pct=0
    body.data.totals.allocation_by_type.forEach((a) => {
      expect(a.value_vnd).toBe(0);
      expect(a.pct).toBe(0);
    });
  });
});

describe('getOverview — aggregation (D-23 NAV formula)', () => {
  beforeEach(() => {
    query.mockReset();
    getMarketData.mockReset();
  });

  it('aggregates 2 portfolios with 0 positions — allocation by type', async () => {
    // 1st query: CTE aggregate
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'Long',
          portfolio_type: 'LONG_TERM',
          total_balance: '100000000',
          available_cash: '100000000',
          pending_settlement_cash: '0',
          max_risk_percent: '2',
          open_positions: 0,
          invested_value: '0',
          realized_pnl: '0',
          current_risk_vnd: '0',
        },
        {
          id: 'pB',
          name: 'Swing',
          portfolio_type: 'SWING',
          total_balance: '50000000',
          available_cash: '50000000',
          pending_settlement_cash: '0',
          max_risk_percent: '2.5',
          open_positions: 0,
          invested_value: '0',
          realized_pnl: '0',
          current_risk_vnd: '0',
        },
      ],
    });
    // 2nd query: positions list (empty — no open positions)
    query.mockResolvedValueOnce({ rows: [] });

    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.data.totals.total_nav_vnd).toBe(150_000_000);
    expect(body.data.totals.total_open_positions).toBe(0);
    expect(body.data.portfolios).toHaveLength(2);

    const longAlloc = body.data.totals.allocation_by_type.find((a) => a.type === 'LONG_TERM');
    const swingAlloc = body.data.totals.allocation_by_type.find((a) => a.type === 'SWING');
    const dayAlloc = body.data.totals.allocation_by_type.find((a) => a.type === 'DAY_TRADE');
    expect(longAlloc.value_vnd).toBe(100_000_000);
    expect(swingAlloc.value_vnd).toBe(50_000_000);
    expect(dayAlloc.value_vnd).toBe(0);
    expect(longAlloc.pct).toBeCloseTo(66.67, 1);
    expect(swingAlloc.pct).toBeCloseTo(33.33, 1);
    expect(dayAlloc.pct).toBe(0);
  });

  it('includes unrealized P/L when market service returns price', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'X',
          portfolio_type: 'SWING',
          total_balance: '100000000',
          available_cash: '50000000',
          pending_settlement_cash: '0',
          max_risk_percent: '2.5',
          open_positions: 1,
          invested_value: '50000000',
          realized_pnl: '0',
          current_risk_vnd: '1000000',
        },
      ],
    });
    query.mockResolvedValueOnce({
      rows: [
        { portfolio_id: 'pA', symbol: 'VNM', exchange: 'HOSE', entry_price: '50000', quantity: '1000' },
      ],
    });
    // Price went up 50000 → 55000 → unrealized = (55000-50000) * 1000 = 5,000,000
    getMarketData.mockResolvedValue({ price: 55000, reference: 50000 });

    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.data.portfolios[0].pnl_vnd).toBe(5_000_000);
    // nav = cash 50M + pending 0 + invested 50M + unrealized 5M = 105M
    expect(body.data.portfolios[0].nav_vnd).toBe(105_000_000);
    expect(body.data.portfolios[0].pnl_pct).toBeCloseTo(5.0, 1);
  });
});

describe('getOverview — graceful degrade (T-08-03, error handling)', () => {
  beforeEach(() => {
    query.mockReset();
    getMarketData.mockReset();
  });

  it('endpoint still 200 when market service throws — unrealized contribution = 0', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'X',
          portfolio_type: 'SWING',
          total_balance: '100000000',
          available_cash: '50000000',
          pending_settlement_cash: '0',
          max_risk_percent: '2',
          open_positions: 1,
          invested_value: '50000000',
          realized_pnl: '0',
          current_risk_vnd: '0',
        },
      ],
    });
    query.mockResolvedValueOnce({
      rows: [
        { portfolio_id: 'pA', symbol: 'VNM', exchange: 'HOSE', entry_price: '50000', quantity: '1000' },
      ],
    });
    getMarketData.mockRejectedValue(new Error('VPBS down'));

    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    // Should NOT have called res.status(500) — endpoint stays 200
    expect(res.status).not.toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    // nav = cash 50M + invested 50M + 0 unrealized
    expect(body.data.portfolios[0].nav_vnd).toBe(100_000_000);
    expect(body.data.portfolios[0].pnl_vnd).toBe(0);
  });

  it('endpoint still 200 when market service returns no usable price', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'X',
          portfolio_type: 'SWING',
          total_balance: '100000000',
          available_cash: '50000000',
          pending_settlement_cash: '0',
          max_risk_percent: '2',
          open_positions: 1,
          invested_value: '50000000',
          realized_pnl: '0',
          current_risk_vnd: '0',
        },
      ],
    });
    query.mockResolvedValueOnce({
      rows: [
        { portfolio_id: 'pA', symbol: 'VNM', exchange: 'HOSE', entry_price: '50000', quantity: '1000' },
      ],
    });
    // Resolved but no price (breaker open with no cache scenario)
    getMarketData.mockResolvedValue({ price: null, reference: null, error: 'circuit open' });

    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.data.portfolios[0].pnl_vnd).toBe(0);
  });
});

describe('getOverview — security & invariants (T-08-01, T-08-03)', () => {
  beforeEach(() => {
    query.mockReset();
    getMarketData.mockReset();
  });

  it('SQL filters by user_id (ownership scope — T-08-01)', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await getOverview(mockReq('user-XYZ'), res, () => {});
    const firstSql = query.mock.calls[0][0];
    expect(firstSql).toMatch(/WHERE po\.user_id = \$1/);
    expect(query.mock.calls[0][1]).toEqual(['user-XYZ']);
  });

  it('uses single CTE query for aggregates — no N+1 (T-08-03)', async () => {
    // Make 5 portfolios — count of SQL roundtrips should still be 2 (CTE + positions list)
    query.mockResolvedValueOnce({
      rows: Array.from({ length: 5 }, (_, i) => ({
        id: `p${i}`,
        name: `P${i}`,
        portfolio_type: 'SWING',
        total_balance: '10000000',
        available_cash: '10000000',
        pending_settlement_cash: '0',
        max_risk_percent: '2',
        open_positions: 0,
        invested_value: '0',
        realized_pnl: '0',
        current_risk_vnd: '0',
      })),
    });
    query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('pnl_pct divides safe when total_balance=0', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'Zero',
          portfolio_type: 'SWING',
          total_balance: '0',
          available_cash: '0',
          pending_settlement_cash: '0',
          max_risk_percent: '2.5',
          open_positions: 0,
          invested_value: '0',
          realized_pnl: '1000000',
          current_risk_vnd: '0',
        },
      ],
    });
    query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.data.portfolios[0].pnl_pct).toBe(0);
    expect(body.data.totals.total_pnl_pct).toBe(0);
  });

  it('risk_usage_pct divides safe when max_risk_percent=0', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA',
          name: 'NoRisk',
          portfolio_type: 'SWING',
          total_balance: '100000000',
          available_cash: '100000000',
          pending_settlement_cash: '0',
          max_risk_percent: '0',
          open_positions: 0,
          invested_value: '0',
          realized_pnl: '0',
          current_risk_vnd: '0',
        },
      ],
    });
    query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    const body = res.json.mock.calls[0][0];
    expect(body.data.portfolios[0].risk_usage_pct).toBe(0);
  });

  it('dedupes symbols across portfolios for market data fetch', async () => {
    // 2 portfolios each holding VNM — getMarketData should be called only ONCE for VNM
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 'pA', name: 'A', portfolio_type: 'SWING',
          total_balance: '100000000', available_cash: '50000000', pending_settlement_cash: '0',
          max_risk_percent: '2', open_positions: 1,
          invested_value: '50000000', realized_pnl: '0', current_risk_vnd: '0',
        },
        {
          id: 'pB', name: 'B', portfolio_type: 'DAY_TRADE',
          total_balance: '100000000', available_cash: '50000000', pending_settlement_cash: '0',
          max_risk_percent: '4', open_positions: 1,
          invested_value: '50000000', realized_pnl: '0', current_risk_vnd: '0',
        },
      ],
    });
    query.mockResolvedValueOnce({
      rows: [
        { portfolio_id: 'pA', symbol: 'VNM', exchange: 'HOSE', entry_price: '50000', quantity: '1000' },
        { portfolio_id: 'pB', symbol: 'VNM', exchange: 'HOSE', entry_price: '50000', quantity: '500' },
      ],
    });
    getMarketData.mockResolvedValue({ price: 50000 });

    const res = mockRes();
    await getOverview(mockReq('u1'), res, () => {});
    expect(getMarketData).toHaveBeenCalledTimes(1);
    expect(getMarketData).toHaveBeenCalledWith('VNM');
  });
});
