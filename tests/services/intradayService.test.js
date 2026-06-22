import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock pg query export from config/database.js
vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
}));

import { query } from '../../config/database.js';
import { getIntradayOHLCV, clearIntradayCache } from '../../services/marketData/intradayService.js';

describe('intradayService.getIntradayOHLCV (PHS-01)', () => {
  beforeEach(() => {
    clearIntradayCache();
    vi.mocked(query).mockReset();
  });

  it('returns rows latest-first with numeric coercion', async () => {
    vi.mocked(query).mockResolvedValueOnce({
      rows: [
        { timestamp: new Date('2026-06-22T09:05:00Z'), open: '50000', high: '50500', low: '49800', close: '50200', volume: '1000' },
        { timestamp: new Date('2026-06-22T09:00:00Z'), open: '49900', high: '50100', low: '49700', close: '50000', volume: '800' },
      ],
    });
    const rows = await getIntradayOHLCV('VNM', '5m', 2);
    expect(rows).toHaveLength(2);
    expect(rows[0].open).toBe(50000);
    expect(typeof rows[0].timestamp).toBe('string');
    // FROM financial.ohlcv_5m verified via mock call args
    expect(vi.mocked(query).mock.calls[0][0]).toMatch(/FROM financial\.ohlcv_5m/);
  });

  it('cache hit avoids duplicate query within TTL', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [{ timestamp: new Date(), open: 1, high: 1, low: 1, close: 1, volume: 0 }] });
    await getIntradayOHLCV('VNM', '5m', 10);
    await getIntradayOHLCV('VNM', '5m', 10);
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
  });

  it('invalid timeframe returns empty + warn, no query', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = await getIntradayOHLCV('VNM', '2h', 10);
    expect(rows).toEqual([]);
    expect(vi.mocked(query)).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('empty rows return [] + warn, no throw', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    const rows = await getIntradayOHLCV('UNKNOWN', '5m', 10);
    expect(rows).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('DB error returns [] (graceful, no throw)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(query).mockRejectedValueOnce(new Error('relation does not exist'));
    const rows = await getIntradayOHLCV('VNM', '5m', 10);
    expect(rows).toEqual([]);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('bars clamped to MAX_BARS=500', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    await getIntradayOHLCV('VNM', '5m', 10000);
    const [, params] = vi.mocked(query).mock.calls[0];
    expect(params[2]).toBeLessThanOrEqual(500);
  });

  it('1m timeframe queries ohlcv_1m raw table', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    await getIntradayOHLCV('VNM', '1m', 10);
    expect(vi.mocked(query).mock.calls[0][0]).toMatch(/FROM financial\.ohlcv_1m/);
  });
});
