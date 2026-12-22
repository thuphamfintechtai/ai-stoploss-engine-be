import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config/database.js', () => ({ query: vi.fn() }));
import { query } from '../../config/database.js';
import { requireOwnedPortfolio } from '../../middleware/portfolioOwnership.js';

const ID = '11111111-2222-4333-8444-555555555555';
const run = async (req) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  const next = vi.fn();
  await requireOwnedPortfolio({ user: { userId: 'u1' }, query: {}, body: {}, ...req }, res, next);
  return { res, next };
};

describe('requireOwnedPortfolio', () => {
  beforeEach(() => vi.clearAllMocks());

  it('danh mục của mình: cho qua', async () => {
    query.mockResolvedValue({ rows: [{}] });
    const { next } = await run({ method: 'GET', query: { portfolio_id: ID } });
    expect(next).toHaveBeenCalledWith();
    expect(query.mock.calls[0][1]).toEqual([ID, 'u1']);
  });
  it('danh mục của người khác: 404', async () => {
    query.mockResolvedValue({ rows: [] });
    for (const req of [{ method: 'GET', query: { portfolio_id: ID } }, { method: 'POST', body: { portfolio_id: ID } }]) {
      const { res, next } = await run(req);
      expect(res.code).toBe(404);
      expect(next).not.toHaveBeenCalled();
    }
  });
  it('POST không thể qua mặt bằng query string', async () => {
    query.mockResolvedValue({ rows: [] });
    const { res } = await run({ method: 'POST', query: { portfolio_id: 'cua-minh' }, body: { portfolio_id: ID } });
    expect(res.code).toBe(404);
    expect(query.mock.calls[0][1][0]).toBe(ID);
  });
  it('mã sai định dạng: 400', async () => {
    const { res } = await run({ method: 'GET', query: { portfolio_id: 'abc' } });
    expect(res.code).toBe(400);
  });
});
