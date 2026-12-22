import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ clients: [], poolQuery: null, failOn: null }));
vi.mock('pg', () => {
  class Pool {
    on() {}
    query(text) { h.poolQuery(text); return Promise.resolve({ rows: [] }); }
    connect() {
      const client = {
        log: [],
        query: vi.fn(async (text) => {
          client.log.push(text);
          if (h.failOn && text.includes(h.failOn)) throw new Error('boom');
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      h.clients.push(client);
      return Promise.resolve(client);
    }
  }
  return { default: { Pool } };
});

const { query, transaction } = await import('../../config/database.js');

describe('transaction()', () => {
  beforeEach(() => { h.clients.length = 0; h.poolQuery = vi.fn(); h.failOn = null; });

  it('query() và transaction() lồng bên trong dùng chung một giao dịch', async () => {
    await transaction(async () => {
      await transaction(async (c) => c.query('TRU TIEN'));
      await query('TAO LENH');
    });
    expect(h.clients).toHaveLength(1);
    expect(h.clients[0].log).toEqual(['BEGIN', 'TRU TIEN', 'TAO LENH', 'COMMIT']);
    expect(h.poolQuery).not.toHaveBeenCalled();
  });

  it('tạo lệnh lỗi thì tiền đã trừ được hoàn lại (rollback cả cụm)', async () => {
    h.failOn = 'TAO LENH';
    await expect(transaction(async () => {
      await transaction(async (c) => c.query('TRU TIEN'));
      await query('TAO LENH');
    })).rejects.toThrow('boom');
    expect(h.clients[0].log).toEqual(['BEGIN', 'TRU TIEN', 'TAO LENH', 'ROLLBACK']);
    expect(h.clients[0].release).toHaveBeenCalledTimes(1);
  });

  it('hai luồng song song không lẫn giao dịch; query ngoài giao dịch dùng pool', async () => {
    await Promise.all([
      transaction(async () => { await query('A1'); await query('A2'); }),
      transaction(async () => { await query('B1'); await query('B2'); }),
      query('NGOAI'),
    ]);
    const logs = h.clients.map((c) => c.log.join(',')).sort();
    expect(logs).toEqual(['BEGIN,A1,A2,COMMIT', 'BEGIN,B1,B2,COMMIT']);
    expect(h.poolQuery).toHaveBeenCalledWith('NGOAI');
  });
});
