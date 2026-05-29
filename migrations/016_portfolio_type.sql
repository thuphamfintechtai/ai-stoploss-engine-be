-- ============================================================
-- Migration 016: Portfolio Type (Phase 8 — MP-01, MP-02, MP-08)
-- Them column portfolio_type de phan loai risk profile cua moi portfolio:
--   LONG_TERM   = Dau tu dai han (SL rong, holding > 30d)
--   SWING       = Swing trade (default, behavior hien tai)
--   DAY_TRADE   = Luot song / Day trade (SL hep, holding < 3d)
-- Rows cu auto-backfill = 'SWING' qua DEFAULT (D-09 backward compat).
-- AI services (08-02) doc cot nay de adapt SL/TP behavior.
-- ============================================================

-- 1. ADD COLUMN idempotent (IF NOT EXISTS)
ALTER TABLE financial.portfolios
  ADD COLUMN IF NOT EXISTS portfolio_type VARCHAR(20) NOT NULL DEFAULT 'SWING';

COMMENT ON COLUMN financial.portfolios.portfolio_type IS
  'Phase 8 (MP-01). Risk profile preset: LONG_TERM | SWING | DAY_TRADE. AI services use this to adapt SL/TP/horizon recommendations.';

-- 2. CHECK constraint idempotent
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_portfolio_type'
      AND conrelid = 'financial.portfolios'::regclass
  ) THEN
    ALTER TABLE financial.portfolios
      ADD CONSTRAINT chk_portfolio_type
      CHECK (portfolio_type IN ('LONG_TERM', 'SWING', 'DAY_TRADE'));
  END IF;
END $$;

-- 3. Backfill audit (D-09): dem so rows DEFAULT-filled cho visibility staging vs prod
DO $$
DECLARE
  backfilled_count INT;
BEGIN
  SELECT COUNT(*) INTO backfilled_count
  FROM financial.portfolios
  WHERE portfolio_type = 'SWING';
  RAISE NOTICE 'Migration 016: % portfolios duoc backfill = SWING (default backward compat)', backfilled_count;
END $$;

-- 4. Defense-in-depth: raise exception neu co row vi pham domain (du CHECK da chan)
DO $$
DECLARE
  bad_count INT;
BEGIN
  SELECT COUNT(*) INTO bad_count
  FROM financial.portfolios
  WHERE portfolio_type NOT IN ('LONG_TERM', 'SWING', 'DAY_TRADE');
  IF bad_count > 0 THEN
    RAISE EXCEPTION 'Migration 016 FAILED: % rows co portfolio_type khong hop le', bad_count;
  END IF;
END $$;

SELECT 'Migration 016 completed successfully' AS result;
