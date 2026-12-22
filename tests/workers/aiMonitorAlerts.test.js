import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('../../config/database.js', () => ({ query: vi.fn() }));
vi.mock('../../services/shared/marketPriceService.js', () => ({ getMarketData: vi.fn() }));

import cron from 'node-cron';
import { query } from '../../config/database.js';
import { getMarketData } from '../../services/shared/marketPriceService.js';
import { runMonitorCheck, startAiMonitorWorker, resetCircuitBreakers } from '../../workers/aiMonitorWorker.js';

// Giá thật từ API là VND đầy đủ, cùng đơn vị với entry_price và stop_loss.
async function alertsAt(price) {
  const inserted = [];
  query.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM financial.portfolios')) return { rows: [{ id: 'p1', portfolio_type: 'SWING' }] };
    if (sql.includes('FROM financial.positions')) {
      return { rows: [{ id: 'pos1', symbol: 'VCB', entry_price: '50000', stop_loss: '47000', take_profit: null, quantity: '100' }] };
    }
    if (sql.includes('INSERT INTO financial.ai_alerts')) inserted.push({ severity: params[2], title: params[4] });
    return { rows: [] };
  });
  getMarketData.mockResolvedValue({ price });
  await runMonitorCheck('SWING');
  return inserted.map((a) => a.title);
}

describe('cảnh báo stoploss dùng đúng đơn vị giá', () => {
  beforeEach(() => { vi.clearAllMocks(); resetCircuitBreakers(); });

  it('47.500 với SL 47.000: báo gần chạm', async () => {
    expect(await alertsAt(47500)).toContain('VCB gần chạm Stop Loss');
  });
  it('45.000 với SL 47.000: báo đã chạm', async () => {
    const t = await alertsAt(45000);
    expect(t).toContain('VCB đã chạm Stop Loss');
    expect(t).not.toContain('VCB gần chạm Stop Loss');
  });
  it('lỗ 20%: báo lỗ nặng', async () => {
    expect(await alertsAt(40000)).toContain('VCB đang lỗ 20.0%');
  });
  it('60.000: không báo stoploss', async () => {
    expect((await alertsAt(60000)).filter((t) => t.includes('Stop Loss'))).toEqual([]);
  });
  it('lịch chạy theo giờ Việt Nam', async () => {
    query.mockResolvedValue({ rows: [] });
    startAiMonitorWorker();
    expect(cron.schedule).toHaveBeenCalledTimes(3);
    for (const call of cron.schedule.mock.calls) expect(call[2]).toEqual({ timezone: 'Asia/Ho_Chi_Minh' });
  });
});
