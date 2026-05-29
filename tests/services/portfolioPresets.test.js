import { describe, it, expect } from 'vitest';
import {
  PORTFOLIO_PRESETS,
  PRESET_KEYS,
  isValidPortfolioType,
  getPreset,
} from '../../services/portfolio/portfolioPresets.js';

describe('PORTFOLIO_PRESETS (MP-02)', () => {
  it('exposes exactly 3 keys', () => {
    expect([...PRESET_KEYS]).toEqual(['LONG_TERM', 'SWING', 'DAY_TRADE']);
  });

  it('each preset has all 7 required fields', () => {
    for (const key of PRESET_KEYS) {
      const p = PORTFOLIO_PRESETS[key];
      expect(p).toHaveProperty('label');
      expect(p).toHaveProperty('description');
      expect(p).toHaveProperty('max_risk_percent');
      expect(p).toHaveProperty('expected_return_percent');
      expect(p).toHaveProperty('sl_atr_multiplier');
      expect(p).toHaveProperty('holding_horizon_days');
      expect(p).toHaveProperty('ai_strategy_hint');
    }
  });

  it('numeric values match CONTEXT.md LOCKED specs', () => {
    expect(PORTFOLIO_PRESETS.LONG_TERM.sl_atr_multiplier).toBe(2.75);
    expect(PORTFOLIO_PRESETS.SWING.sl_atr_multiplier).toBe(1.75);
    expect(PORTFOLIO_PRESETS.DAY_TRADE.sl_atr_multiplier).toBe(1.0);
    expect(PORTFOLIO_PRESETS.LONG_TERM.holding_horizon_days).toBe(90);
    expect(PORTFOLIO_PRESETS.DAY_TRADE.holding_horizon_days).toBe(3);
    expect(PORTFOLIO_PRESETS.LONG_TERM.max_risk_percent).toBe(2.0);
    expect(PORTFOLIO_PRESETS.SWING.max_risk_percent).toBe(2.5);
    expect(PORTFOLIO_PRESETS.DAY_TRADE.max_risk_percent).toBe(4.0);
    expect(PORTFOLIO_PRESETS.LONG_TERM.expected_return_percent).toBe(12.0);
    expect(PORTFOLIO_PRESETS.SWING.expected_return_percent).toBe(25.0);
    expect(PORTFOLIO_PRESETS.DAY_TRADE.expected_return_percent).toBe(40.0);
  });

  it('Vietnamese labels per CONTEXT.md <specifics>', () => {
    expect(PORTFOLIO_PRESETS.LONG_TERM.label).toBe('Đầu tư dài hạn');
    expect(PORTFOLIO_PRESETS.SWING.label).toBe('Swing trade');
    expect(PORTFOLIO_PRESETS.DAY_TRADE.label).toBe('Lướt sóng / Day trade');
  });
});

describe('isValidPortfolioType', () => {
  it('returns true for valid keys', () => {
    expect(isValidPortfolioType('SWING')).toBe(true);
    expect(isValidPortfolioType('LONG_TERM')).toBe(true);
    expect(isValidPortfolioType('DAY_TRADE')).toBe(true);
  });
  it('returns false for invalid / nullish', () => {
    expect(isValidPortfolioType('FOO')).toBe(false);
    expect(isValidPortfolioType('')).toBe(false);
    expect(isValidPortfolioType(null)).toBe(false);
    expect(isValidPortfolioType(undefined)).toBe(false);
    expect(isValidPortfolioType(123)).toBe(false);
  });
});

describe('getPreset', () => {
  it('returns frozen preset object', () => {
    const p = getPreset('SWING');
    expect(p.label).toBe('Swing trade');
    expect(Object.isFrozen(p)).toBe(true);
  });
  it('throws statusCode 400 Error on invalid type', () => {
    expect(() => getPreset('BOGUS')).toThrowError(/Invalid portfolio_type/);
    try {
      getPreset('BOGUS');
    } catch (e) {
      expect(e.statusCode).toBe(400);
    }
  });
});

describe('Object.freeze guard', () => {
  it('top-level immutable in strict mode', () => {
    'use strict';
    expect(() => {
      PORTFOLIO_PRESETS.SWING = {};
    }).toThrow(TypeError);
  });
});
