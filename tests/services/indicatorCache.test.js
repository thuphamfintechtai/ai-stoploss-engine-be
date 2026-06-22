import { describe, it, expect, beforeEach } from 'vitest';
import { getOrCreateIndicators, feedCandle, clearCache } from '../../services/ai/indicatorCache.js';

describe('indicatorCache refactored (PHS-05)', () => {
  beforeEach(() => {
    clearCache();
  });

  describe('getOrCreateIndicators with indicatorSet', () => {
    it('SWING set creates ATR, BB, SMA50, SMA200 (baseline)', () => {
      const indicators = getOrCreateIndicators('VNM', 'SWING');
      expect(indicators.atr).toBeDefined();
      expect(indicators.bb).toBeDefined();
      expect(indicators.sma50).toBeDefined();
      expect(indicators.sma200).toBeDefined();
    });

    it('DAY set creates EMA9, EMA21, RSI, MACD', () => {
      const indicators = getOrCreateIndicators('VNM', 'DAY');
      expect(indicators.ema9).toBeDefined();
      expect(indicators.ema21).toBeDefined();
      expect(indicators.rsi).toBeDefined();
      expect(indicators.macd).toBeDefined();
      // Should NOT have SWING-specific indicators
      expect(indicators.sma50).toBeUndefined();
      expect(indicators.bb).toBeUndefined();
    });

    it('DAY set has computeVwap=true and computeVolumeZScore=true', () => {
      const indicators = getOrCreateIndicators('VNM', 'DAY');
      expect(indicators.computeVwap).toBe(true);
      expect(indicators.computeVolumeZScore).toBe(true);
    });

    it('LONG set creates SMA200, ADX', () => {
      const indicators = getOrCreateIndicators('VNM', 'LONG');
      expect(indicators.sma200).toBeDefined();
      expect(indicators.adx).toBeDefined();
      // Should NOT have DAY-specific indicators
      expect(indicators.ema9).toBeUndefined();
      expect(indicators.computeVwap).toBe(false);
      expect(indicators.computeWeeklyMacd).toBe(true);
    });

    it('undefined indicatorSet defaults to SWING (backward compat)', () => {
      const indicators = getOrCreateIndicators('VNM');
      expect(indicators.atr).toBeDefined();
      expect(indicators.bb).toBeDefined();
      expect(indicators.sma50).toBeDefined();
    });

    it('caches separately per indicatorSet', () => {
      const swingIndicators = getOrCreateIndicators('VNM', 'SWING');
      const dayIndicators = getOrCreateIndicators('VNM', 'DAY');

      expect(swingIndicators).not.toBe(dayIndicators);
      expect(swingIndicators.atr).toBeDefined();
      expect(dayIndicators.atr).toBeUndefined();
    });

    it('same symbol+set returns same cached object', () => {
      const first = getOrCreateIndicators('VNM', 'SWING');
      const second = getOrCreateIndicators('VNM', 'SWING');
      expect(first).toBe(second);
    });
  });

  describe('feedCandle with indicatorSet', () => {
    it('feeds candle to SWING indicators without throwing', () => {
      expect(() => {
        feedCandle('VNM', { high: 51000, low: 49000, close: 50000 }, 'SWING');
      }).not.toThrow();
    });

    it('feeds candle to DAY indicators without throwing', () => {
      expect(() => {
        feedCandle('VNM', { high: 51000, low: 49000, close: 50000, volume: 10000 }, 'DAY');
      }).not.toThrow();
    });

    it('feeds candle to LONG indicators without throwing', () => {
      expect(() => {
        feedCandle('VNM', { high: 51000, low: 49000, close: 50000 }, 'LONG');
      }).not.toThrow();
    });

    it('feedCandle updates lastUpdate', () => {
      const before = Date.now();
      feedCandle('VNM', { high: 51000, low: 49000, close: 50000 }, 'SWING');
      const indicators = getOrCreateIndicators('VNM', 'SWING');
      expect(indicators.lastUpdate).toBeGreaterThanOrEqual(before);
    });

    it('feedCandle without indicatorSet defaults to SWING (backward compat)', () => {
      expect(() => {
        feedCandle('VNM', { high: 51000, low: 49000, close: 50000 });
      }).not.toThrow();
      const indicators = getOrCreateIndicators('VNM', 'SWING');
      expect(indicators.atr).toBeDefined();
    });
  });
});
