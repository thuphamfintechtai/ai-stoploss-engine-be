import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
}));

// Mock sectorClassification to return a known sector map
vi.mock('../../services/ai/sectorClassification.js', () => ({
  SYMBOLS_BY_SECTOR: {
    BANKING: ['VCB', 'BID', 'CTG', 'TCB'],
    OTHER: ['XYZ'],
  },
  VN_SECTOR_MAP: {
    VCB: 'BANKING', BID: 'BANKING', CTG: 'BANKING', TCB: 'BANKING', XYZ: 'OTHER',
  },
  getSector: (s) => s === 'XYZ' ? 'OTHER' : 'BANKING',
  SECTOR_LABELS: { BANKING: 'Ngân hàng', OTHER: 'Khác' },
}));

import { query } from '../../config/database.js';
import { getSectorMetrics, clearSectorMetricsCache } from '../../services/marketData/sectorMetricsService.js';

describe('sectorMetricsService.getSectorMetrics (PHS-03)', () => {
  beforeEach(() => {
    clearSectorMetricsCache();
    vi.mocked(query).mockReset();
  });

  it('aggregates per-sector metrics from CTE result', async () => {
    vi.mocked(query).mockResolvedValueOnce({
      rows: [
        { symbol: 'VCB', latest_close: 100, close_1w_ago: 95, close_1m_ago: 90, ma50: 92, pct_change_1w: 5.26, pct_change_1m: 11.11, above_ma50: 1 },
        { symbol: 'BID', latest_close: 50, close_1w_ago: 49, close_1m_ago: 48, ma50: 47, pct_change_1w: 2.04, pct_change_1m: 4.17, above_ma50: 1 },
        { symbol: 'CTG', latest_close: 30, close_1w_ago: 31, close_1m_ago: 32, ma50: 32, pct_change_1w: -3.23, pct_change_1m: -6.25, above_ma50: 0 },
      ],
    });
    const result = await getSectorMetrics('BANKING');
    expect(result).not.toBeNull();
    expect(result.sector).toBe('BANKING');
    expect(result.top_symbols.length).toBeGreaterThan(0);
    expect(result.top_symbols[0].symbol).toBe('VCB'); // highest pct_change_1w
    expect(result.breadth_pct_above_ma50).toBeCloseTo(66.7, 0);
    expect(result.avg_pct_change_1w).toBeCloseTo((5.26 + 2.04 - 3.23) / 3, 1);
  });

  it('OTHER sector returns null (skip in prompt)', async () => {
    const result = await getSectorMetrics('OTHER');
    expect(result).toBeNull();
    expect(vi.mocked(query)).not.toHaveBeenCalled();
  });

  it('unknown sector returns null', async () => {
    const result = await getSectorMetrics('PETROLEUM');
    expect(result).toBeNull();
  });

  it('cache hit avoids duplicate query within TTL', async () => {
    vi.mocked(query).mockResolvedValue({
      rows: [{ symbol: 'VCB', latest_close: 100, close_1w_ago: 95, pct_change_1w: 5, pct_change_1m: 10, above_ma50: 1 }],
    });
    await getSectorMetrics('BANKING');
    await getSectorMetrics('BANKING');
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
  });

  it('empty DB result returns null', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    const result = await getSectorMetrics('BANKING');
    expect(result).toBeNull();
  });

  it('DB error returns null (graceful)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(query).mockRejectedValueOnce(new Error('connection lost'));
    const result = await getSectorMetrics('BANKING');
    expect(result).toBeNull();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
