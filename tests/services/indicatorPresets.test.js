import { describe, it, expect } from 'vitest';
import {
  INDICATOR_SETS,
  INDICATOR_SET_KEYS,
  isValidIndicatorSet,
  getIndicatorConfig,
  portfolioTypeToIndicatorSet,
} from '../../services/ai/indicatorPresets.js';

describe('indicatorPresets (PHS-05)', () => {
  describe('INDICATOR_SETS constant', () => {
    it('has exactly 3 keys: DAY, SWING, LONG', () => {
      expect(INDICATOR_SET_KEYS).toEqual(['DAY', 'SWING', 'LONG']);
    });

    it('DAY set has correct config', () => {
      const day = INDICATOR_SETS.DAY;
      expect(day.ema).toEqual([9, 21]);
      expect(day.rsi).toBe(7);
      expect(day.macd).toEqual([5, 13, 5]);
      expect(day.vwap).toBe(true);
      expect(day.volumeZScore).toBe(true);
      expect(day.sma).toEqual([]);
      expect(day.atr).toBeNull();
      expect(day.bb).toBeNull();
    });

    it('SWING set has correct config (baseline)', () => {
      const swing = INDICATOR_SETS.SWING;
      expect(swing.sma).toEqual([50, 200]);
      expect(swing.rsi).toBe(14);
      expect(swing.macd).toEqual([12, 26, 9]);
      expect(swing.atr).toBe(14);
      expect(swing.bb).toBe(20);
      expect(swing.vwap).toBe(false);
    });

    it('LONG set has correct config', () => {
      const long = INDICATOR_SETS.LONG;
      expect(long.sma).toEqual([200]);
      expect(long.adx).toBe(14);
      expect(long.weeklyMacd).toBe(true);
      expect(long.atr).toBeNull();
      expect(long.bb).toBeNull();
      expect(long.vwap).toBe(false);
    });

    it('sets are frozen (immutable)', () => {
      expect(Object.isFrozen(INDICATOR_SETS)).toBe(true);
      expect(Object.isFrozen(INDICATOR_SETS.DAY)).toBe(true);
      expect(Object.isFrozen(INDICATOR_SETS.SWING)).toBe(true);
      expect(Object.isFrozen(INDICATOR_SETS.LONG)).toBe(true);
    });
  });

  describe('isValidIndicatorSet', () => {
    it('returns true for valid keys', () => {
      expect(isValidIndicatorSet('DAY')).toBe(true);
      expect(isValidIndicatorSet('SWING')).toBe(true);
      expect(isValidIndicatorSet('LONG')).toBe(true);
    });

    it('returns false for invalid keys', () => {
      expect(isValidIndicatorSet('INVALID')).toBe(false);
      expect(isValidIndicatorSet('')).toBe(false);
      expect(isValidIndicatorSet(null)).toBe(false);
      expect(isValidIndicatorSet(undefined)).toBe(false);
    });
  });

  describe('getIndicatorConfig', () => {
    it('returns correct config for valid key', () => {
      expect(getIndicatorConfig('DAY')).toBe(INDICATOR_SETS.DAY);
      expect(getIndicatorConfig('SWING')).toBe(INDICATOR_SETS.SWING);
      expect(getIndicatorConfig('LONG')).toBe(INDICATOR_SETS.LONG);
    });

    it('defaults to SWING for invalid key', () => {
      expect(getIndicatorConfig('INVALID')).toBe(INDICATOR_SETS.SWING);
      expect(getIndicatorConfig('')).toBe(INDICATOR_SETS.SWING);
    });
  });

  describe('portfolioTypeToIndicatorSet', () => {
    it('maps DAY_TRADE to DAY', () => {
      expect(portfolioTypeToIndicatorSet('DAY_TRADE')).toBe('DAY');
    });

    it('maps LONG_TERM to LONG', () => {
      expect(portfolioTypeToIndicatorSet('LONG_TERM')).toBe('LONG');
    });

    it('maps SWING to SWING', () => {
      expect(portfolioTypeToIndicatorSet('SWING')).toBe('SWING');
    });

    it('defaults to SWING for unknown type', () => {
      expect(portfolioTypeToIndicatorSet('UNKNOWN')).toBe('SWING');
      expect(portfolioTypeToIndicatorSet(null)).toBe('SWING');
    });
  });
});
