import { describe, it, expect, vi } from 'vitest';

vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('../../config/database.js', () => ({ query: vi.fn(), transaction: vi.fn(), testConnection: vi.fn() }));

import { query } from '../../config/database.js';
import { recalculateDynamicSLJob } from '../../workers/stopLossMonitor.js';

describe('stoploss động', () => {
  it('chỉ lấy vị thế PAPER, không đụng SL của vị thế thật', async () => {
    query.mockResolvedValue({ rows: [] });
    await recalculateDynamicSLJob();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain("p.context = 'PAPER'");
  });
});
