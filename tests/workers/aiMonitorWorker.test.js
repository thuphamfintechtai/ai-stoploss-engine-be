/**
 * Tests for aiMonitorWorker per-type cron schedules + circuit breakers (PHS-11)
 *
 * Verifies:
 *   - Per-type circuit breaker isolation (DAY_TRADE failure does not affect SWING)
 *   - Circuit opens after FAILURE_THRESHOLD consecutive failures
 *   - Circuit resets after success (recordSuccess)
 *   - runMonitorCheck filters portfolios via portfolio_type = $1 parameterized SQL
 *   - getAlertCacheKey includes portfolio_type in dedupe key
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mock node-cron so schedule() does not actually register real timers ─────
vi.mock('node-cron', () => ({
  default: { schedule: vi.fn() },
  schedule: vi.fn(),
}));

// ─── Mock database ────────────────────────────────────────────────────────────
vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
}));

// ─── Mock market price service ───────────────────────────────────────────────
vi.mock('../../services/shared/marketPriceService.js', () => ({
  getMarketData: vi.fn(),
}));

// ─── Mock sector classification ──────────────────────────────────────────────
vi.mock('../../services/ai/sectorClassification.js', () => ({
  getSector: vi.fn(() => 'FINANCE'),
  SECTOR_LABELS: { FINANCE: 'Tài chính' },
}));

// ─── Mock portfolio presets ───────────────────────────────────────────────────
vi.mock('../../services/portfolio/portfolioPresets.js', () => ({
  getPreset: vi.fn((type) => ({ label: type, description: '' })),
  isValidPortfolioType: vi.fn((type) => ['SWING', 'DAY_TRADE', 'LONG_TERM'].includes(type)),
}));

// ─── Import after mocks ───────────────────────────────────────────────────────
import { query } from '../../config/database.js';
import {
  isCircuitOpen,
  recordFailure,
  recordSuccess,
  circuitBreakers,
  resetCircuitBreakers,
  runMonitorCheck,
  getAlertCacheKey,
} from '../../workers/aiMonitorWorker.js';

describe('aiMonitorWorker — PHS-11 per-type schedules + circuit breakers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCircuitBreakers();
  });

  afterEach(() => {
    resetCircuitBreakers();
  });

  // ─── Circuit Breaker — per-type isolation ──────────────────────────────────

  describe('circuit breaker per type', () => {
    it('starts with all circuits closed', () => {
      expect(isCircuitOpen('SWING')).toBe(false);
      expect(isCircuitOpen('DAY_TRADE')).toBe(false);
      expect(isCircuitOpen('LONG_TERM')).toBe(false);
    });

    it('opens circuit after 3 consecutive failures', () => {
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');
      expect(isCircuitOpen('DAY_TRADE')).toBe(false); // not yet
      recordFailure('DAY_TRADE');
      expect(isCircuitOpen('DAY_TRADE')).toBe(true); // now open
    });

    it('DAY_TRADE circuit failure does not affect SWING', () => {
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');

      expect(isCircuitOpen('DAY_TRADE')).toBe(true);
      expect(isCircuitOpen('SWING')).toBe(false); // independent
      expect(isCircuitOpen('LONG_TERM')).toBe(false); // independent
    });

    it('LONG_TERM circuit failure does not affect SWING', () => {
      recordFailure('LONG_TERM');
      recordFailure('LONG_TERM');
      recordFailure('LONG_TERM');

      expect(isCircuitOpen('LONG_TERM')).toBe(true);
      expect(isCircuitOpen('SWING')).toBe(false);
      expect(isCircuitOpen('DAY_TRADE')).toBe(false);
    });

    it('recordSuccess resets failure counter for that type', () => {
      recordFailure('SWING');
      recordFailure('SWING');
      expect(circuitBreakers.SWING.failures).toBe(2);

      recordSuccess('SWING');
      expect(circuitBreakers.SWING.failures).toBe(0);
      expect(isCircuitOpen('SWING')).toBe(false);
    });

    it('success on one type does not reset another type', () => {
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');
      recordSuccess('SWING'); // reset SWING, not DAY_TRADE

      expect(circuitBreakers.DAY_TRADE.failures).toBe(2);
      expect(circuitBreakers.SWING.failures).toBe(0);
    });

    it('returns false for unknown type (no crash)', () => {
      expect(isCircuitOpen('UNKNOWN_TYPE')).toBe(false);
    });

    it('resetCircuitBreakers clears all types', () => {
      recordFailure('SWING');
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');

      resetCircuitBreakers();

      expect(circuitBreakers.SWING.failures).toBe(0);
      expect(circuitBreakers.DAY_TRADE.failures).toBe(0);
      expect(isCircuitOpen('DAY_TRADE')).toBe(false);
    });
  });

  // ─── runMonitorCheck — SQL filter by portfolio_type ────────────────────────

  describe('runMonitorCheck SQL filter', () => {
    it('filters portfolios by DAY_TRADE portfolio_type', async () => {
      // No portfolios due → early return
      query.mockResolvedValueOnce({ rows: [] });

      await runMonitorCheck('DAY_TRADE');

      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('portfolio_type = $1'),
        ['DAY_TRADE']
      );
    });

    it('filters portfolios by LONG_TERM portfolio_type', async () => {
      query.mockResolvedValueOnce({ rows: [] });

      await runMonitorCheck('LONG_TERM');

      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('portfolio_type = $1'),
        ['LONG_TERM']
      );
    });

    it('defaults to SWING when filterType not provided', async () => {
      query.mockResolvedValueOnce({ rows: [] });

      await runMonitorCheck();

      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('portfolio_type = $1'),
        ['SWING']
      );
    });

    it('skips DB query when circuit is open for that type', async () => {
      // Open the DAY_TRADE circuit
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');
      recordFailure('DAY_TRADE');

      await runMonitorCheck('DAY_TRADE');

      // query should NOT have been called (circuit open = skip)
      expect(query).not.toHaveBeenCalled();
    });

    it('records success and resets circuit after successful run', async () => {
      // Pre-seed 2 failures (not yet open)
      recordFailure('SWING');
      recordFailure('SWING');
      expect(circuitBreakers.SWING.failures).toBe(2);

      // Successful run — no portfolios due
      query.mockResolvedValueOnce({ rows: [] });
      await runMonitorCheck('SWING');

      // Failures reset after success
      expect(circuitBreakers.SWING.failures).toBe(0);
    });

    it('records failure on DB error', async () => {
      query.mockRejectedValueOnce(new Error('DB connection error'));

      await runMonitorCheck('SWING');

      expect(circuitBreakers.SWING.failures).toBe(1);
    });
  });

  // ─── Alert cache dedupe key ────────────────────────────────────────────────

  describe('getAlertCacheKey', () => {
    it('includes portfolio_type in the key', () => {
      const key = getAlertCacheKey('pf1', 'VNM gần chạm Stop Loss', 'DAY_TRADE');
      expect(key).toContain('DAY_TRADE');
      expect(key).toBe('pf1:VNM gần chạm Stop Loss:DAY_TRADE');
    });

    it('generates different keys for same alert but different portfolio_type', () => {
      const swingKey = getAlertCacheKey('pf1', 'VNM gần chạm Stop Loss', 'SWING');
      const dayKey  = getAlertCacheKey('pf1', 'VNM gần chạm Stop Loss', 'DAY_TRADE');
      expect(swingKey).not.toBe(dayKey);
    });

    it('generates same key for identical args', () => {
      const k1 = getAlertCacheKey('pf1', 'VNM gần chạm Stop Loss', 'SWING');
      const k2 = getAlertCacheKey('pf1', 'VNM gần chạm Stop Loss', 'SWING');
      expect(k1).toBe(k2);
    });
  });
});
