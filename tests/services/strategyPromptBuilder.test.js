import { describe, it, expect } from 'vitest';
import {
  buildStrategyPrompt,
  buildPortfolioHeader,
  TOKEN_BUDGETS,
} from '../../services/ai/strategyPromptBuilder.js';

describe('strategyPromptBuilder (PHS-06)', () => {
  const baseCtx = {
    symbol: 'VNM',
    exchange: 'HOSE',
    currentPrice: 85000,
    indicators: {
      sma50: 82000,
      sma200: 78000,
      rsi14: 55,
      rsi7: 62,
      atr: 1500,
    },
    sector: 'Food & Beverage',
  };

  describe('buildStrategyPrompt', () => {
    it('DAY_TRADE prompt is under 700 chars', () => {
      const prompt = buildStrategyPrompt('DAY_TRADE', baseCtx);
      expect(prompt.length).toBeLessThan(700);
      expect(prompt).toContain('Lướt sóng');
      expect(prompt).toContain('T+2.5');
    });

    it('SWING prompt is under 1300 chars', () => {
      const prompt = buildStrategyPrompt('SWING', baseCtx);
      expect(prompt.length).toBeLessThan(1300);
      expect(prompt).toContain('Swing trade');
      expect(prompt).toContain('SMA50');
    });

    it('LONG_TERM prompt includes valuation section when provided', () => {
      const ctxWithValuation = {
        ...baseCtx,
        valuation: {
          pe_ratio: 15.2,
          eps_ttm: 4500,
          revenue_growth_yoy: 12.5,
          dividend_yield: 4.2,
          market_cap: 250_000_000_000_000,
          last_updated: '2026-06-01',
          is_stale: false,
        },
      };
      const prompt = buildStrategyPrompt('LONG_TERM', ctxWithValuation);
      expect(prompt).toContain('P/E TTM: 15.2');
      expect(prompt).toContain('Dividend yield: 4.20%');
      expect(prompt).toContain('Fundamentals');
    });

    it('LONG_TERM prompt skips valuation section when null', () => {
      const prompt = buildStrategyPrompt('LONG_TERM', baseCtx);
      expect(prompt).not.toContain('P/E TTM');
      expect(prompt).not.toContain('Fundamentals');
    });

    it('LONG_TERM prompt includes stale warning when is_stale=true', () => {
      const ctxStale = {
        ...baseCtx,
        valuation: { pe_ratio: 15, is_stale: true, last_updated: '2026-01-01' },
      };
      const prompt = buildStrategyPrompt('LONG_TERM', ctxStale);
      expect(prompt).toContain('⚠ Dữ liệu cơ bản có thể đã cũ');
    });

    it('LONG_TERM prompt includes sector metrics when provided', () => {
      const ctxWithSector = {
        ...baseCtx,
        sectorMetrics: {
          sector: 'Banking',
          avg_pct_change_1w: 2.5,
          breadth_pct_above_ma50: 65,
          top_symbols: [{ symbol: 'VCB' }, { symbol: 'BID' }, { symbol: 'CTG' }],
        },
      };
      const prompt = buildStrategyPrompt('LONG_TERM', ctxWithSector);
      expect(prompt).toContain('Sector trend');
      expect(prompt).toContain('Avg 1w: 2.50%');
      expect(prompt).toContain('VCB, BID, CTG');
    });

    it('LONG_TERM prompt includes macro when provided', () => {
      const ctxWithMacro = {
        ...baseCtx,
        macro: { vnindexVs60dMA: 3.5, vnindexRsiWeekly: 58 },
      };
      const prompt = buildStrategyPrompt('LONG_TERM', ctxWithMacro);
      expect(prompt).toContain('Macro');
      expect(prompt).toContain('VN-Index trên MA60 3.5%');
    });

    it('LONG_TERM macro shows "dưới" when vnindexVs60dMA is negative', () => {
      const ctxWithNegativeMacro = {
        ...baseCtx,
        macro: { vnindexVs60dMA: -2.3 },
      };
      const prompt = buildStrategyPrompt('LONG_TERM', ctxWithNegativeMacro);
      expect(prompt).toContain('VN-Index dưới MA60 2.3%');
    });

    it('invalid portfolioType defaults to SWING', () => {
      const prompt = buildStrategyPrompt('INVALID', baseCtx);
      expect(prompt).toContain('Swing trade');
    });

    it('each prompt includes few-shot example', () => {
      expect(buildStrategyPrompt('DAY_TRADE', baseCtx)).toContain('Ví dụ:');
      expect(buildStrategyPrompt('SWING', baseCtx)).toContain('Ví dụ:');
      expect(buildStrategyPrompt('LONG_TERM', baseCtx)).toContain('Ví dụ:');
    });

    it('truncates long prompts with marker', () => {
      const longCtx = {
        ...baseCtx,
        header: 'A'.repeat(2000), // Force truncation
      };
      const prompt = buildStrategyPrompt('DAY_TRADE', longCtx);
      expect(prompt).toContain('(truncated)');
      expect(prompt.length).toBeLessThanOrEqual(TOKEN_BUDGETS.DAY_TRADE + 20);
    });

    it('DAY_TRADE prompt includes RSI indicator when provided', () => {
      const ctxWithRsi = {
        ...baseCtx,
        indicators: { ...baseCtx.indicators, rsi7: 72 },
      };
      const prompt = buildStrategyPrompt('DAY_TRADE', ctxWithRsi);
      expect(prompt).toContain('RSI(7): 72.0');
    });

    it('SWING prompt includes ATR when provided', () => {
      const prompt = buildStrategyPrompt('SWING', baseCtx);
      expect(prompt).toContain('ATR(14)');
    });

    it('LONG_TERM prompt includes SMA200 in technical section', () => {
      const prompt = buildStrategyPrompt('LONG_TERM', baseCtx);
      expect(prompt).toContain('SMA200');
      expect(prompt).toContain('Technical');
    });
  });

  describe('buildPortfolioHeader (backward compat)', () => {
    it('returns header for SWING type', () => {
      const header = buildPortfolioHeader('SWING');
      expect(header).toContain('Danh mục [Swing trade]');
      expect(header).toContain('swing trading');
    });

    it('returns empty string for invalid type', () => {
      expect(buildPortfolioHeader('INVALID')).toBe('');
      expect(buildPortfolioHeader(null)).toBe('');
      expect(buildPortfolioHeader(undefined)).toBe('');
    });

    it('returns correct header for DAY_TRADE', () => {
      expect(buildPortfolioHeader('DAY_TRADE')).toContain('Lướt sóng');
    });

    it('returns correct header for LONG_TERM', () => {
      expect(buildPortfolioHeader('LONG_TERM')).toContain('Đầu tư dài hạn');
    });
  });

  describe('TOKEN_BUDGETS', () => {
    it('exports correct token budget values', () => {
      expect(TOKEN_BUDGETS.DAY_TRADE).toBe(600);
      expect(TOKEN_BUDGETS.SWING).toBe(1200);
      expect(TOKEN_BUDGETS.LONG_TERM).toBe(2000);
    });
  });
});
