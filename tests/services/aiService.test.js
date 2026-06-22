/**
 * aiService portfolioType threading tests (Phase 9 PHS-07)
 *
 * Verifies:
 *   - analyzeTrend accepts portfolioType arg with SWING default
 *   - evaluateTradeRisk accepts portfolioType arg with SWING default
 *   - Both functions call buildStrategyPrompt with the correct type
 *   - Invalid portfolioType falls back to SWING
 *   - generateSignal is still callable (function exists), marked @deprecated
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock strategyPromptBuilder BEFORE importing aiService ──────────────────
vi.mock('../../services/ai/strategyPromptBuilder.js', () => ({
  buildStrategyPrompt: vi.fn((type, ctx) => `Mock strategy prompt [${type}]: ${ctx?.symbol || 'N/A'}`),
  buildPortfolioHeader: vi.fn(() => ''),
  TOKEN_BUDGETS: { DAY_TRADE: 600, SWING: 1200, LONG_TERM: 2000 },
}));

// ─── Mock portfolioPresets to spy on getDataScope ───────────────────────────
vi.mock('../../services/portfolio/portfolioPresets.js', async () => {
  const actual = await vi.importActual('../../services/portfolio/portfolioPresets.js');
  return {
    ...actual,
    getDataScope: vi.fn((type) => {
      const scopes = {
        DAY_TRADE: { timeframe: '5m', history_bars: 200, indicator_set: 'DAY', extra_sources: ['news_24h'], prompt_token_budget: 600 },
        SWING: { timeframe: '1D', history_bars: 60, indicator_set: 'SWING', extra_sources: ['sector_label', 'news_7d'], prompt_token_budget: 1200 },
        LONG_TERM: { timeframe: '1D', history_bars: 250, indicator_set: 'LONG', extra_sources: ['valuation', 'sector_metrics', 'macro_quarterly'], prompt_token_budget: 2000 },
      };
      return scopes[type] || scopes.SWING;
    }),
  };
});

// ─── Mock @google/generative-ai (Gemini) ────────────────────────────────────
// Queue-based approach: each test pushes a payload before calling the function.
const __geminiQueue = [];
vi.mock('@google/generative-ai', () => {
  class FakeModel {
    async generateContent(_prompt) {
      const payload = __geminiQueue.shift();
      if (payload === undefined) {
        // Return a generic fallback if no payload queued — triggers catch path
        throw new Error('[test] no queued Gemini payload — triggers fallback');
      }
      return {
        response: {
          text: () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
        },
      };
    }
  }
  class GoogleGenerativeAI {
    constructor() {}
    getGenerativeModel() { return new FakeModel(); }
  }
  return { GoogleGenerativeAI };
});

// ─── Mock promptContextEnricher to avoid HTTP calls ─────────────────────────
vi.mock('../../services/ai/promptContextEnricher.js', () => ({
  enrichSymbolContext: vi.fn(async () => ({ header: '' })),
  buildPortfolioHeader: vi.fn(() => ''),
}));

// ─── Mock auditLogger (fire-and-forget) ─────────────────────────────────────
vi.mock('../../services/ai/auditLogger.js', () => ({
  logAiCall: vi.fn(async () => {}),
}));

// Ensure GEMINI_API_KEY is set (passes guard in getModel())
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key-phs07';

// ─── Import after mocks ──────────────────────────────────────────────────────
const { analyzeTrend, evaluateTradeRisk, generateSignal } = await import('../../services/aiService.js');
const { buildStrategyPrompt } = await import('../../services/ai/strategyPromptBuilder.js');

// ─── Test data helpers ───────────────────────────────────────────────────────
const makeCandles = (n = 10) =>
  Array.from({ length: n }, (_, i) => ({
    open: 85000 + i * 100,
    high: 86000 + i * 100,
    low: 84000 + i * 100,
    close: 85500 + i * 100,
    volume: 100000,
    timestamp: Date.now() - (n - i) * 86400000,
  }));

// Valid trend response for Gemini queue
const validTrendPayload = {
  trend: 'BULLISH',
  strength: 65,
  timeframe: 'medium',
  analysis: 'Xu hướng tăng trung hạn',
  signals: [],
  key_levels: { support: [84000], resistance: [87000] },
  volume_analysis: 'KL bình thường',
  recommendation: 'BUY',
  summary: 'Xu hướng tích cực',
};

// Valid evaluateRisk response
const validRiskPayload = {
  risk_level: 'MEDIUM',
  risk_score: 55,
  verdict: 'CAUTION',
  factors: [{ name: 'R:R', level: 'MEDIUM', description: 'R:R 1:2' }],
  strengths: ['Stop loss hợp lý'],
  weaknesses: ['Thị trường biến động'],
  recommendations: ['Giảm size'],
  position_sizing: { current_quantity: 100, suggested_max_quantity: 80, reasoning: 'Giảm để kiểm soát rủi ro' },
  summary: 'Rủi ro trung bình',
};

// ============================================================================
// TESTS
// ============================================================================

describe('aiService portfolioType threading (PHS-07)', () => {
  beforeEach(() => {
    __geminiQueue.length = 0;
    vi.clearAllMocks();
  });

  // ─── analyzeTrend ──────────────────────────────────────────────────────────

  describe('analyzeTrend', () => {
    it('calls buildStrategyPrompt with DAY_TRADE when portfolioType=DAY_TRADE', async () => {
      __geminiQueue.push(validTrendPayload);

      await analyzeTrend({
        symbol: 'VNM',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        indicators: {},
        portfolioType: 'DAY_TRADE',
      }).catch(() => null); // May still fail on schema validation; we only care about mock calls

      expect(buildStrategyPrompt).toHaveBeenCalledWith('DAY_TRADE', expect.objectContaining({ symbol: 'VNM' }));
    });

    it('calls buildStrategyPrompt with SWING when portfolioType=SWING', async () => {
      __geminiQueue.push(validTrendPayload);

      await analyzeTrend({
        symbol: 'HPG',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        indicators: {},
        portfolioType: 'SWING',
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('SWING', expect.objectContaining({ symbol: 'HPG' }));
    });

    it('calls buildStrategyPrompt with LONG_TERM when portfolioType=LONG_TERM', async () => {
      __geminiQueue.push(validTrendPayload);

      await analyzeTrend({
        symbol: 'FPT',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        indicators: {},
        portfolioType: 'LONG_TERM',
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('LONG_TERM', expect.objectContaining({ symbol: 'FPT' }));
    });

    it('defaults to SWING when portfolioType is undefined', async () => {
      __geminiQueue.push(validTrendPayload);

      await analyzeTrend({
        symbol: 'VNM',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        indicators: {},
        // portfolioType not provided — defaults to 'SWING'
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('SWING', expect.any(Object));
    });

    it('defaults to SWING for invalid portfolioType (security: invalid enum)', async () => {
      __geminiQueue.push(validTrendPayload);

      await analyzeTrend({
        symbol: 'VNM',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        indicators: {},
        portfolioType: 'INVALID_TYPE',
      }).catch(() => null);

      // isValidPortfolioType('INVALID_TYPE') returns false → safeType = 'SWING'
      expect(buildStrategyPrompt).toHaveBeenCalledWith('SWING', expect.any(Object));
    });

    it('returns UNKNOWN with meta when ohlcvData < 5 candles (early return)', async () => {
      const result = await analyzeTrend({
        symbol: 'VNM',
        exchange: 'HOSE',
        ohlcvData: makeCandles(3),
        portfolioType: 'DAY_TRADE',
      });

      expect(result.trend).toBe('UNKNOWN');
      // buildStrategyPrompt should NOT be called (early return before it is reached)
      expect(buildStrategyPrompt).not.toHaveBeenCalled();
    });

    it('returns meta.portfolioType in fallback result (Gemini error path)', async () => {
      // No payload queued → Gemini throws → fallback path
      const result = await analyzeTrend({
        symbol: 'VNM',
        exchange: 'HOSE',
        ohlcvData: makeCandles(10),
        portfolioType: 'DAY_TRADE',
      });

      expect(result.ai_source).toBe('rule-based');
      expect(result.meta).toBeDefined();
      expect(result.meta.portfolioType).toBe('DAY_TRADE');
    });
  });

  // ─── evaluateTradeRisk ────────────────────────────────────────────────────

  describe('evaluateTradeRisk', () => {
    it('calls buildStrategyPrompt with LONG_TERM when portfolioType=LONG_TERM', async () => {
      __geminiQueue.push(validRiskPayload);

      await evaluateTradeRisk({
        symbol: 'VNM',
        exchange: 'HOSE',
        entryPrice: 85000,
        stopLoss: 82000,
        takeProfit: 92000,
        quantity: 100,
        portfolioType: 'LONG_TERM',
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('LONG_TERM', expect.objectContaining({ symbol: 'VNM' }));
    });

    it('calls buildStrategyPrompt with DAY_TRADE when portfolioType=DAY_TRADE', async () => {
      __geminiQueue.push(validRiskPayload);

      await evaluateTradeRisk({
        symbol: 'HPG',
        exchange: 'HOSE',
        entryPrice: 25000,
        stopLoss: 24000,
        takeProfit: 27000,
        quantity: 500,
        portfolioType: 'DAY_TRADE',
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('DAY_TRADE', expect.objectContaining({ symbol: 'HPG' }));
    });

    it('defaults to SWING when portfolioType is undefined', async () => {
      __geminiQueue.push(validRiskPayload);

      await evaluateTradeRisk({
        symbol: 'VNM',
        exchange: 'HOSE',
        entryPrice: 85000,
        stopLoss: 82000,
        takeProfit: 92000,
        quantity: 100,
        // portfolioType not provided
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('SWING', expect.any(Object));
    });

    it('defaults to SWING for invalid portfolioType', async () => {
      __geminiQueue.push(validRiskPayload);

      await evaluateTradeRisk({
        symbol: 'VNM',
        exchange: 'HOSE',
        entryPrice: 85000,
        stopLoss: 82000,
        takeProfit: 92000,
        quantity: 100,
        portfolioType: 'INVALID',
      }).catch(() => null);

      expect(buildStrategyPrompt).toHaveBeenCalledWith('SWING', expect.any(Object));
    });

    it('returns meta.portfolioType in fallback result (Gemini error path)', async () => {
      // No payload queued → Gemini throws → fallback path
      const result = await evaluateTradeRisk({
        symbol: 'VNM',
        exchange: 'HOSE',
        entryPrice: 85000,
        stopLoss: 82000,
        takeProfit: 92000,
        quantity: 100,
        portfolioType: 'LONG_TERM',
      });

      expect(result.ai_source).toBe('rule-based');
      expect(result.meta).toBeDefined();
      expect(result.meta.portfolioType).toBe('LONG_TERM');
    });
  });

  // ─── generateSignal deprecation ───────────────────────────────────────────

  describe('generateSignal deprecation', () => {
    it('is still a callable function (marked @deprecated but not removed)', () => {
      expect(typeof generateSignal).toBe('function');
    });

    it('function name is generateSignal (identity check)', () => {
      expect(generateSignal.name).toBe('generateSignal');
    });
  });
});
