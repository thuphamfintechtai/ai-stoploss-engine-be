/**
 * Tests cho portfolio.controller — Joi schemas + deletePortfolio safety check (Phase 8 Plan 08-02).
 *
 * Coverage:
 *   - createPortfolioSchema MP-08 (portfolioType valid/invalid/default, maxRiskPercent optional)
 *   - updatePortfolioSchema D-22 (portfolioType accepted)
 *   - deletePortfolio MP-06 (D-20 LOCKED): 409 when open positions OR pending orders, 200 when clean, 403 when not owner
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setupDbMock, mockQuery, resetDbMocks } from '../helpers/db.js';

// Setup DB mock before module import (project convention — same as portfolio.test.js)
setupDbMock();

// Portfolio model mock — controller calls findById + delete
vi.mock('../../models/Portfolio.js', () => ({
  default: {
    findById: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
  },
}));

import Portfolio from '../../models/Portfolio.js';
import {
  createPortfolioSchema,
  updatePortfolioSchema,
  deletePortfolio,
} from '../../controllers/portfolio.controller.js';

describe('createPortfolioSchema (MP-08, D-09, D-10)', () => {
  it('accepts portfolioType valid value', () => {
    const { error, value } = createPortfolioSchema.validate({
      totalBalance: 100000000,
      portfolioType: 'LONG_TERM',
      maxRiskPercent: 2.5,
    });
    expect(error).toBeUndefined();
    expect(value.portfolioType).toBe('LONG_TERM');
  });

  it('rejects invalid portfolioType (Joi enum guard)', () => {
    const { error } = createPortfolioSchema.validate({
      totalBalance: 100000000,
      portfolioType: 'BOGUS',
    });
    expect(error).toBeDefined();
    expect(error.details[0].path).toContain('portfolioType');
  });

  it('defaults portfolioType to SWING when missing (backward compat)', () => {
    const { error, value } = createPortfolioSchema.validate({
      totalBalance: 100000000,
    });
    expect(error).toBeUndefined();
    expect(value.portfolioType).toBe('SWING');
  });

  it('maxRiskPercent is now optional (Portfolio.create auto-fills from preset)', () => {
    const { error } = createPortfolioSchema.validate({
      totalBalance: 100000000,
      portfolioType: 'SWING',
    });
    expect(error).toBeUndefined();
  });

  it('still requires totalBalance (existing contract preserved)', () => {
    const { error } = createPortfolioSchema.validate({ portfolioType: 'SWING' });
    expect(error).toBeDefined();
    expect(error.details[0].path).toContain('totalBalance');
  });
});

describe('updatePortfolioSchema (D-22)', () => {
  it('accepts portfolioType change', () => {
    const { error, value } = updatePortfolioSchema.validate({ portfolioType: 'DAY_TRADE' });
    expect(error).toBeUndefined();
    expect(value.portfolioType).toBe('DAY_TRADE');
  });

  it('rejects invalid portfolioType on update', () => {
    const { error } = updatePortfolioSchema.validate({ portfolioType: 'INVALID' });
    expect(error).toBeDefined();
  });

  it('portfolioType undefined when not provided (allows COALESCE preserve)', () => {
    const { error, value } = updatePortfolioSchema.validate({ name: 'New name' });
    expect(error).toBeUndefined();
    expect(value.portfolioType).toBeUndefined();
  });
});

describe('deletePortfolio safety check (MP-06, D-20 LOCKED)', () => {
  const mockReq = (id, userId) => ({ params: { id }, user: { userId } });
  const mockRes = () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    return res;
  };

  beforeEach(() => {
    resetDbMocks();
    Portfolio.findById.mockReset();
    Portfolio.delete.mockReset();
    Portfolio.delete.mockResolvedValue(undefined);
  });

  it('returns 409 PORTFOLIO_HAS_DEPENDENCIES when portfolio has open positions', async () => {
    Portfolio.findById.mockResolvedValue({ id: 'p1', user_id: 'u1' });
    mockQuery.mockResolvedValue({ rows: [{ open_pos_count: 2, pending_order_count: 0 }] });
    const res = mockRes();
    await deletePortfolio(mockReq('p1', 'u1'), res, () => {});
    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe('PORTFOLIO_HAS_DEPENDENCIES');
    expect(body.open_positions).toBe(2);
    expect(body.pending_orders).toBe(0);
    expect(Portfolio.delete).not.toHaveBeenCalled();
  });

  it('returns 409 when portfolio has pending orders', async () => {
    Portfolio.findById.mockResolvedValue({ id: 'p1', user_id: 'u1' });
    mockQuery.mockResolvedValue({ rows: [{ open_pos_count: 0, pending_order_count: 1 }] });
    const res = mockRes();
    await deletePortfolio(mockReq('p1', 'u1'), res, () => {});
    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.code).toBe('PORTFOLIO_HAS_DEPENDENCIES');
    expect(body.pending_orders).toBe(1);
    expect(Portfolio.delete).not.toHaveBeenCalled();
  });

  it('returns 409 when BOTH open positions AND pending orders exist', async () => {
    Portfolio.findById.mockResolvedValue({ id: 'p1', user_id: 'u1' });
    mockQuery.mockResolvedValue({ rows: [{ open_pos_count: 3, pending_order_count: 2 }] });
    const res = mockRes();
    await deletePortfolio(mockReq('p1', 'u1'), res, () => {});
    expect(res.status).toHaveBeenCalledWith(409);
    const body = res.json.mock.calls[0][0];
    expect(body.open_positions).toBe(3);
    expect(body.pending_orders).toBe(2);
  });

  it('succeeds (200) when no dependencies', async () => {
    Portfolio.findById.mockResolvedValue({ id: 'p1', user_id: 'u1' });
    mockQuery.mockResolvedValue({ rows: [{ open_pos_count: 0, pending_order_count: 0 }] });
    const res = mockRes();
    await deletePortfolio(mockReq('p1', 'u1'), res, () => {});
    expect(Portfolio.delete).toHaveBeenCalledWith('p1');
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
  });

  it('returns 403 when user is NOT owner (preserved behavior — T-08-01 mitigation)', async () => {
    Portfolio.findById.mockResolvedValue({ id: 'p1', user_id: 'other-user' });
    const res = mockRes();
    await deletePortfolio(mockReq('p1', 'u1'), res, () => {});
    expect(res.status).toHaveBeenCalledWith(403);
    expect(Portfolio.delete).not.toHaveBeenCalled();
    // Defense-in-depth: dependency query must NOT run before ownership check passes
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 404 when portfolio does not exist', async () => {
    Portfolio.findById.mockResolvedValue(undefined);
    const res = mockRes();
    await deletePortfolio(mockReq('p-missing', 'u1'), res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    expect(Portfolio.delete).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
