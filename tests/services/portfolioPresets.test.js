import { describe, it, expect } from 'vitest';
import {
  PORTFOLIO_PRESETS,
  PRESET_KEYS,
  isValidPortfolioType,
  getPreset,
  DATA_SCOPE,
  getDataScope,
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

// ─────────────────────────────────────────────────────────────────────────────
// Phase 9 PHS-04 — DATA_SCOPE + getDataScope
// ─────────────────────────────────────────────────────────────────────────────

describe('DATA_SCOPE + getDataScope (PHS-04)', () => {
  it('DATA_SCOPE has 3 keys matching PORTFOLIO_PRESETS', () => {
    expect(Object.keys(DATA_SCOPE).sort()).toEqual(['DAY_TRADE', 'LONG_TERM', 'SWING']);
  });

  it('LONG_TERM scope: 1D timeframe, 250 bars, LONG indicators, valuation+sector+macro extras, 2000 token budget', () => {
    const s = getDataScope('LONG_TERM');
    expect(s.timeframe).toBe('1D');
    expect(s.history_bars).toBe(250);
    expect(s.indicator_set).toBe('LONG');
    expect(s.extra_sources).toContain('valuation');
    expect(s.extra_sources).toContain('sector_metrics');
    expect(s.extra_sources).toContain('macro_quarterly');
    expect(s.prompt_token_budget).toBe(2000);
  });

  it('SWING scope: 1D, 60 bars, SWING indicators, sector+news extras, 1200 budget', () => {
    const s = getDataScope('SWING');
    expect(s.timeframe).toBe('1D');
    expect(s.history_bars).toBe(60);
    expect(s.indicator_set).toBe('SWING');
    expect(s.extra_sources).toContain('sector_label');
    expect(s.extra_sources).toContain('news_7d');
    expect(s.prompt_token_budget).toBe(1200);
  });

  it('DAY_TRADE scope: 5m timeframe, 200 bars, DAY indicators, news_24h extras, 600 budget', () => {
    const s = getDataScope('DAY_TRADE');
    expect(s.timeframe).toBe('5m');
    expect(s.history_bars).toBe(200);
    expect(s.indicator_set).toBe('DAY');
    expect(s.extra_sources).toEqual(['news_24h']);
    expect(s.prompt_token_budget).toBe(600);
  });

  it('invalid input falls back to SWING (backward compat)', () => {
    expect(getDataScope('SCALPING')).toBe(getDataScope('SWING'));
    expect(getDataScope(null)).toBe(getDataScope('SWING'));
    expect(getDataScope(undefined)).toBe(getDataScope('SWING'));
    expect(getDataScope('')).toBe(getDataScope('SWING'));
  });

  it('DATA_SCOPE is deeply frozen (mutation throws or no-ops in strict)', () => {
    expect(Object.isFrozen(DATA_SCOPE)).toBe(true);
    expect(Object.isFrozen(DATA_SCOPE.SWING)).toBe(true);
    expect(Object.isFrozen(DATA_SCOPE.SWING.extra_sources)).toBe(true);
  });
});
