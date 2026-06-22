/**
 * valuationService.test.js — PHS-02 (Phase 9)
 *
 * Tests for getValuation(symbol) BE read adapter.
 * Coverage:
 *   - Happy path: parse VPBank JSONB fixture into flat shape
 *   - Missing symbol row → null
 *   - is_stale=true when updated_at > 30 days ago
 *   - is_stale=false when updated_at recent
 *   - Wonky/null JSONB fields → partial nulls, no crash
 *   - Cache hit avoids duplicate DB query within 24h TTL
 *   - DB error → null (graceful, no throw)
 *   - Invalid symbol input (empty, null, number) → null without querying DB
 *   - Non-numeric JSONB field → null (NaN guard)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const require = createRequire(import.meta.url);
const fixture = require('../fixtures/vpbank-valuation-sample.json');

vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
}));

const { query } = await import('../../config/database.js');
const { getValuation, clearValuationCache } = await import('../../services/marketData/valuationService.js');

describe('valuationService.getValuation (PHS-02)', () => {
  beforeEach(() => {
    clearValuationCache();
    vi.mocked(query).mockReset();
  });

  it('parses fixture VPBank shape into flat object', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [fixture] });
    const result = await getValuation('VNM');
    expect(result).not.toBeNull();
    expect(result.pe_ratio).toBe(18.5);
    expect(result.eps_ttm).toBe(5200);
    expect(result.revenue_growth_yoy).toBe(12.3);
    expect(result.dividend_yield).toBe(4.8);
    expect(result.market_cap).toBe(245000000000000);
    expect(typeof result.last_updated).toBe('string');
  });

  it('returns null for missing symbol row', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    const result = await getValuation('UNKNOWN');
    expect(result).toBeNull();
  });

  it('is_stale=true when updated_at > 30 days ago', async () => {
    const stale = { ...fixture, updated_at: new Date(Date.now() - 60 * 86400000).toISOString() };
    vi.mocked(query).mockResolvedValueOnce({ rows: [stale] });
    const result = await getValuation('STALE');
    expect(result.is_stale).toBe(true);
  });

  it('is_stale=false when updated_at recent', async () => {
    const fresh = { ...fixture, updated_at: new Date().toISOString() };
    vi.mocked(query).mockResolvedValueOnce({ rows: [fresh] });
    const result = await getValuation('FRESH');
    expect(result.is_stale).toBe(false);
  });

  it('returns null fields gracefully when JSONB shape differs (no crash)', async () => {
    const wonky = {
      advanced_info: { weird_key: 'value' },
      profit_data: null,
      dividend_data: {},
      updated_at: new Date().toISOString(),
    };
    vi.mocked(query).mockResolvedValueOnce({ rows: [wonky] });
    const result = await getValuation('WONKY');
    expect(result).not.toBeNull();
    expect(result.pe_ratio).toBeNull();
    expect(result.eps_ttm).toBeNull();
    expect(result.is_stale).toBe(false);
  });

  it('cache hit avoids duplicate query within 24h TTL', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [fixture] });
    await getValuation('VNM');
    await getValuation('VNM');
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
  });

  it('DB error returns null (graceful, no throw)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(query).mockRejectedValueOnce(new Error('relation does not exist'));
    const result = await getValuation('VNM');
    expect(result).toBeNull();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('invalid symbol input → null without query', async () => {
    const result1 = await getValuation('');
    const result2 = await getValuation(null);
    const result3 = await getValuation(123);
    expect(result1).toBeNull();
    expect(result2).toBeNull();
    expect(result3).toBeNull();
    expect(vi.mocked(query)).not.toHaveBeenCalled();
  });

  it('non-numeric JSONB field returns null (NaN guard)', async () => {
    const garbage = {
      advanced_info: { pe: 'not a number' },
      profit_data: {},
      dividend_data: {},
      updated_at: new Date().toISOString(),
    };
    vi.mocked(query).mockResolvedValueOnce({ rows: [garbage] });
    const result = await getValuation('GARBAGE');
    expect(result.pe_ratio).toBeNull();
  });
});
