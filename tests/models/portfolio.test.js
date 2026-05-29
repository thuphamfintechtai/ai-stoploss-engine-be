import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setupDbMock, mockQuery, resetDbMocks } from '../helpers/db.js';

// Setup DB mock before module import
setupDbMock();

import Portfolio from '../../models/Portfolio.js';

describe('Portfolio.create with portfolio_type (MP-01, MP-02, MP-08)', () => {
  beforeEach(() => {
    resetDbMocks();
    mockQuery.mockResolvedValue({ rows: [{ id: 'p1' }] });
  });

  it('auto-fills max_risk + expected_return from LONG_TERM preset', async () => {
    await Portfolio.create({
      userId: 'u1',
      name: 'Long',
      totalBalance: 100000000,
      portfolioType: 'LONG_TERM',
    });
    // INSERT params: [userId, name, totalBalance, finalRisk, finalReturn, type]
    const params = mockQuery.mock.calls[0][1];
    expect(params[3]).toBe(2.0); // max_risk from LONG_TERM
    expect(params[4]).toBe(12.0); // expected_return from LONG_TERM
    expect(params[5]).toBe('LONG_TERM');
  });

  it('respects caller override of maxRiskPercent (DAY_TRADE preset fallback for return)', async () => {
    await Portfolio.create({
      userId: 'u1',
      name: 'Day',
      totalBalance: 50000000,
      portfolioType: 'DAY_TRADE',
      maxRiskPercent: 5.5,
    });
    const params = mockQuery.mock.calls[0][1];
    expect(params[3]).toBe(5.5); // caller override
    expect(params[4]).toBe(40.0); // preset fallback (DAY_TRADE expected_return)
    expect(params[5]).toBe('DAY_TRADE');
  });

  it('defaults to SWING when portfolioType missing (D-09)', async () => {
    await Portfolio.create({
      userId: 'u1',
      name: 'Default',
      totalBalance: 100000000,
    });
    const params = mockQuery.mock.calls[0][1];
    expect(params[5]).toBe('SWING');
    expect(params[3]).toBe(2.5); // SWING preset max_risk
    expect(params[4]).toBe(25.0); // SWING preset expected_return
  });

  it('throws 400 on invalid portfolioType', async () => {
    await expect(
      Portfolio.create({ userId: 'u1', name: 'X', totalBalance: 100, portfolioType: 'BOGUS' })
    ).rejects.toThrow(/Invalid portfolio_type/);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('Portfolio.update with portfolio_type (D-22)', () => {
  beforeEach(() => {
    resetDbMocks();
    mockQuery.mockResolvedValue({ rows: [{ id: 'p1' }] });
  });

  it('passes portfolioType param when caller updates', async () => {
    await Portfolio.update('p1', { portfolioType: 'LONG_TERM' });
    // UPDATE params: [id, name, totalBalance, maxRiskPercent, expectedReturnPercent, isActive, portfolioType]
    const params = mockQuery.mock.calls[0][1];
    expect(params[6]).toBe('LONG_TERM');
  });

  it('leaves portfolioType null when caller skips (COALESCE preserves)', async () => {
    await Portfolio.update('p1', { name: 'New' });
    const params = mockQuery.mock.calls[0][1];
    expect(params[6]).toBeNull();
  });

  it('throws on invalid portfolioType', async () => {
    await expect(Portfolio.update('p1', { portfolioType: 'BOGUS' })).rejects.toThrow(
      /Invalid portfolio_type/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
