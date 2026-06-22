import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../config/database.js', () => ({
  query: vi.fn(),
}));

import { query } from '../../config/database.js';
import { getDaily, clearDailyCache } from '../../services/marketData/dailyOHLCVService.js';

describe('dailyOHLCVService.getDaily (PHS-03)', () => {
  beforeEach(() => {
    clearDailyCache();
    vi.mocked(query).mockReset();
  });

  it('returns rows with numeric coercion', async () => {
    vi.mocked(query).mockResolvedValueOnce({
      rows: [
        { timestamp: new Date('2026-06-20'), open: '50', high: '52', low: '49', close: '51', volume: '1000' },
      ],
    });
    const rows = await getDaily('VNM', 1);
    expect(rows[0].close).toBe(51);
    expect(typeof rows[0].timestamp).toBe('string');
  });

  it('cache hit avoids duplicate query', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [] });
    await getDaily('VNM', 60);
    await getDaily('VNM', 60);
    expect(vi.mocked(query)).toHaveBeenCalledTimes(1);
  });

  it('empty rows return [] + warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    const rows = await getDaily('UNKNOWN');
    expect(rows).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('DB error returns [] (graceful)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(query).mockRejectedValueOnce(new Error('connection refused'));
    const rows = await getDaily('VNM');
    expect(rows).toEqual([]);
    errSpy.mockRestore();
  });

  it('days clamped to MAX_DAYS=500', async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [] });
    await getDaily('VNM', 99999);
    const params = vi.mocked(query).mock.calls[0][1];
    expect(params[params.length - 1]).toBeLessThanOrEqual(500);
  });

  it('falls back to no-exchange query when column missing', async () => {
    vi.mocked(query)
      .mockRejectedValueOnce(new Error('column "exchange" does not exist'))
      .mockResolvedValueOnce({ rows: [{ timestamp: new Date(), open: 1, high: 1, low: 1, close: 1, volume: 0 }] });
    const rows = await getDaily('VNM');
    expect(rows).toHaveLength(1);
    expect(vi.mocked(query)).toHaveBeenCalledTimes(2);
  });
});
