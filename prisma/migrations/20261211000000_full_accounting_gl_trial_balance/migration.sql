-- ============================================================================
-- Full General Ledger, Journal Entries, Accounting Periods, Opening Balances
-- & Trial Balance Migration (Additive, Zero-Data-Loss)
-- ============================================================================

-- 1. Extend gl_accounts (Chart of Accounts Hierarchy & Controls)
ALTER TABLE "gl_accounts"
  ADD COLUMN IF NOT EXISTS "companyId" INTEGER,
  ADD COLUMN IF NOT EXISTS "parentAccountId" INTEGER,
  ADD COLUMN IF NOT EXISTS "isHeader" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "accountType" VARCHAR(30) NOT NULL DEFAULT 'Asset',
  ADD COLUMN IF NOT EXISTS "accountSubType" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "isControlAccount" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isBankAccount" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isReconciliationAccount" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "allowManualPosting" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "currencyCode" VARCHAR(10),
  ADD COLUMN IF NOT EXISTS "effectiveFrom" DATE,
  ADD COLUMN IF NOT EXISTS "effectiveTo" DATE,
  ADD COLUMN IF NOT EXISTS "description" VARCHAR(500);

CREATE INDEX IF NOT EXISTS "gl_accounts_companyId_idx" ON "gl_accounts"("companyId");
CREATE INDEX IF NOT EXISTS "gl_accounts_parentAccountId_idx" ON "gl_accounts"("parentAccountId");
CREATE INDEX IF NOT EXISTS "gl_accounts_accountType_isActive_idx" ON "gl_accounts"("accountType", "isActive");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_accounts_companyId_fkey') THEN
    ALTER TABLE "gl_accounts"
      ADD CONSTRAINT "gl_accounts_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_accounts_parentAccountId_fkey') THEN
    ALTER TABLE "gl_accounts"
      ADD CONSTRAINT "gl_accounts_parentAccountId_fkey"
      FOREIGN KEY ("parentAccountId") REFERENCES "gl_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill accountType / accountSubType / flags on existing GL accounts
UPDATE "gl_accounts" SET
  "accountType" = CASE
    WHEN LOWER("category") IN ('expense', 'expenses', 'cost') THEN 'Expense'
    WHEN LOWER("category") IN ('revenue', 'income', 'sales') THEN 'Revenue'
    WHEN LOWER("category") IN ('liability', 'payable', 'payables') THEN 'Liability'
    WHEN LOWER("category") IN ('equity', 'capital') THEN 'Equity'
    WHEN LOWER("category") = 'clearing' AND LOWER("normalBalance") = 'credit' THEN 'Liability'
    ELSE 'Asset'
  END,
  "accountSubType" = CASE
    WHEN LOWER("category") = 'cash' THEN 'Cash'
    WHEN LOWER("category") = 'bank' THEN 'Bank'
    WHEN LOWER("category") = 'clearing' THEN 'Cash Clearing'
    WHEN LOWER("category") = 'expense' THEN 'Expense'
    WHEN LOWER("category") = 'liability' THEN 'Payable'
    WHEN LOWER("category") = 'equity' THEN 'Equity'
    ELSE 'Advance'
  END,
  "isBankAccount" = (LOWER("category") = 'bank' OR LOWER("name") LIKE '%bank%'),
  "isControlAccount" = ("code" IN ('ASAC', 'MCASH', '1005', '1015', '1030', '1210')),
  "isReconciliationAccount" = ("code" IN ('1005', '1015', '1030', '1040', '1210'))
WHERE "accountSubType" IS NULL;

-- 2. Extend gl_account_mappings (Configurable Account Determination Rules)
ALTER TABLE "gl_account_mappings"
  ADD COLUMN IF NOT EXISTS "branchId" INTEGER,
  ADD COLUMN IF NOT EXISTS "sourceDocType" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "eventType" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "debitOrCredit" VARCHAR(10),
  ADD COLUMN IF NOT EXISTS "allowManualOverride" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "effectiveFrom" DATE,
  ADD COLUMN IF NOT EXISTS "effectiveTo" DATE;

CREATE INDEX IF NOT EXISTS "gl_account_mappings_branchId_idx" ON "gl_account_mappings"("branchId");

-- 3. Create accounting_periods
CREATE TABLE IF NOT EXISTS "accounting_periods" (
  "id" SERIAL NOT NULL,
  "companyId" INTEGER NOT NULL,
  "fiscalYear" INTEGER NOT NULL,
  "periodCode" VARCHAR(30) NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'Open',
  "closedById" INTEGER,
  "closedByName" VARCHAR(150),
  "closedAt" TIMESTAMP(3),
  "closeReason" VARCHAR(500),
  "reopenedById" INTEGER,
  "reopenedByName" VARCHAR(150),
  "reopenedAt" TIMESTAMP(3),
  "reopenReason" VARCHAR(500),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createUserId" INTEGER,
  "updateUserId" INTEGER,
  CONSTRAINT "accounting_periods_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "accounting_periods_companyId_periodCode_key"
  ON "accounting_periods"("companyId", "periodCode");
CREATE INDEX IF NOT EXISTS "accounting_periods_companyId_startDate_endDate_idx"
  ON "accounting_periods"("companyId", "startDate", "endDate");
CREATE INDEX IF NOT EXISTS "accounting_periods_companyId_status_idx"
  ON "accounting_periods"("companyId", "status");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_periods_companyId_fkey') THEN
    ALTER TABLE "accounting_periods"
      ADD CONSTRAINT "accounting_periods_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- 4. Extend gl_journal_entries
ALTER TABLE "gl_journal_entries"
  ADD COLUMN IF NOT EXISTS "documentDate" DATE,
  ADD COLUMN IF NOT EXISTS "periodId" INTEGER,
  ADD COLUMN IF NOT EXISTS "sourceEventKey" VARCHAR(140),
  ADD COLUMN IF NOT EXISTS "externalRef" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "isManual" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isOpeningBalance" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isYearEndClosing" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "reversesEntryId" INTEGER,
  ADD COLUMN IF NOT EXISTS "postedById" INTEGER,
  ADD COLUMN IF NOT EXISTS "postedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "approvedById" INTEGER,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectionReason" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS "gl_journal_entries_sourceEventKey_key"
  ON "gl_journal_entries"("sourceEventKey");
CREATE INDEX IF NOT EXISTS "gl_journal_entries_companyId_postingDate_status_idx"
  ON "gl_journal_entries"("companyId", "postingDate", "status");
CREATE INDEX IF NOT EXISTS "gl_journal_entries_periodId_idx"
  ON "gl_journal_entries"("periodId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_journal_entries_periodId_fkey') THEN
    ALTER TABLE "gl_journal_entries"
      ADD CONSTRAINT "gl_journal_entries_periodId_fkey"
      FOREIGN KEY ("periodId") REFERENCES "accounting_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill documentDate & postedAt on existing posted journals
UPDATE "gl_journal_entries"
SET
  "documentDate" = COALESCE("documentDate", "postingDate"),
  "postedAt" = COALESCE("postedAt", "createdAt"),
  "postedById" = COALESCE("postedById", "createdById")
WHERE "status" IN ('Posted', 'Reversed');

-- 5. Extend gl_journal_lines + DB integrity CHECK constraints
ALTER TABLE "gl_journal_lines"
  ADD COLUMN IF NOT EXISTS "rateDate" DATE,
  ADD COLUMN IF NOT EXISTS "branchId" INTEGER,
  ADD COLUMN IF NOT EXISTS "outletId" INTEGER,
  ADD COLUMN IF NOT EXISTS "departmentId" INTEGER,
  ADD COLUMN IF NOT EXISTS "costCenter" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "sourceLineRef" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "reconcileRef" VARCHAR(80);

CREATE INDEX IF NOT EXISTS "gl_journal_lines_glAccountId_journalEntryId_idx"
  ON "gl_journal_lines"("glAccountId", "journalEntryId");
CREATE INDEX IF NOT EXISTS "gl_journal_lines_branchId_outletId_idx"
  ON "gl_journal_lines"("branchId", "outletId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gl_journal_lines_non_negative') THEN
    ALTER TABLE "gl_journal_lines"
      ADD CONSTRAINT "chk_gl_journal_lines_non_negative"
      CHECK ("debitAmount" >= 0 AND "creditAmount" >= 0 AND "debitBase" >= 0 AND "creditBase" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gl_journal_lines_exclusive_dc') THEN
    ALTER TABLE "gl_journal_lines"
      ADD CONSTRAINT "chk_gl_journal_lines_exclusive_dc"
      CHECK (NOT ("debitAmount" > 0 AND "creditAmount" > 0));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gl_journal_lines_exclusive_base_dc') THEN
    ALTER TABLE "gl_journal_lines"
      ADD CONSTRAINT "chk_gl_journal_lines_exclusive_base_dc"
      CHECK (NOT ("debitBase" > 0 AND "creditBase" > 0));
  END IF;
END $$;

-- 6. Create accounting_posting_events (Idempotency & Failed Posting Queue)
CREATE TABLE IF NOT EXISTS "accounting_posting_events" (
  "id" SERIAL NOT NULL,
  "eventKey" VARCHAR(140) NOT NULL,
  "companyId" INTEGER NOT NULL,
  "sourceEntityType" VARCHAR(60) NOT NULL,
  "sourceEntityId" INTEGER NOT NULL,
  "sourceDocNo" VARCHAR(80) NOT NULL,
  "eventType" VARCHAR(40) NOT NULL DEFAULT 'POST',
  "status" VARCHAR(30) NOT NULL DEFAULT 'Posted',
  "journalEntryId" INTEGER,
  "errorMessage" TEXT,
  "attemptCount" INTEGER NOT NULL DEFAULT 1,
  "lastAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdById" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "accounting_posting_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "accounting_posting_events_eventKey_key"
  ON "accounting_posting_events"("eventKey");
CREATE INDEX IF NOT EXISTS "accounting_posting_events_companyId_status_idx"
  ON "accounting_posting_events"("companyId", "status");
CREATE INDEX IF NOT EXISTS "accounting_posting_events_sourceEntityType_sourceEntityId_idx"
  ON "accounting_posting_events"("sourceEntityType", "sourceEntityId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_posting_events_companyId_fkey') THEN
    ALTER TABLE "accounting_posting_events"
      ADD CONSTRAINT "accounting_posting_events_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounting_posting_events_journalEntryId_fkey') THEN
    ALTER TABLE "accounting_posting_events"
      ADD CONSTRAINT "accounting_posting_events_journalEntryId_fkey"
      FOREIGN KEY ("journalEntryId") REFERENCES "gl_journal_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 7. Create opening_balance_batches & opening_balance_lines
CREATE TABLE IF NOT EXISTS "opening_balance_batches" (
  "id" SERIAL NOT NULL,
  "batchCode" VARCHAR(60) NOT NULL,
  "companyId" INTEGER NOT NULL,
  "branchId" INTEGER,
  "asOfDate" DATE NOT NULL,
  "baseCurrencyCode" VARCHAR(10) NOT NULL DEFAULT 'MVR',
  "description" VARCHAR(500),
  "sourceFileName" VARCHAR(255),
  "status" VARCHAR(30) NOT NULL DEFAULT 'Draft',
  "totalDebitBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "totalCreditBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "isBalanced" BOOLEAN NOT NULL DEFAULT false,
  "validationSummary" JSONB,
  "journalEntryId" INTEGER,
  "approvedById" INTEGER,
  "approvedByName" VARCHAR(150),
  "approvedAt" TIMESTAMP(3),
  "postedById" INTEGER,
  "postedAt" TIMESTAMP(3),
  "createdById" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createUserId" INTEGER,
  "updateUserId" INTEGER,
  CONSTRAINT "opening_balance_batches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "opening_balance_batches_batchCode_key"
  ON "opening_balance_batches"("batchCode");
CREATE INDEX IF NOT EXISTS "opening_balance_batches_companyId_status_idx"
  ON "opening_balance_batches"("companyId", "status");
CREATE INDEX IF NOT EXISTS "opening_balance_batches_asOfDate_idx"
  ON "opening_balance_batches"("asOfDate");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opening_balance_batches_companyId_fkey') THEN
    ALTER TABLE "opening_balance_batches"
      ADD CONSTRAINT "opening_balance_batches_companyId_fkey"
      FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opening_balance_batches_journalEntryId_fkey') THEN
    ALTER TABLE "opening_balance_batches"
      ADD CONSTRAINT "opening_balance_batches_journalEntryId_fkey"
      FOREIGN KEY ("journalEntryId") REFERENCES "gl_journal_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "opening_balance_lines" (
  "id" SERIAL NOT NULL,
  "batchId" INTEGER NOT NULL,
  "rowNo" INTEGER NOT NULL DEFAULT 1,
  "glAccountId" INTEGER,
  "accountCode" VARCHAR(50) NOT NULL,
  "accountName" VARCHAR(150),
  "currencyCode" VARCHAR(10) NOT NULL DEFAULT 'MVR',
  "exRate" DECIMAL(18, 6) NOT NULL DEFAULT 1,
  "debitAmount" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "creditAmount" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "debitBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "creditBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  "branchId" INTEGER,
  "outletId" INTEGER,
  "departmentId" INTEGER,
  "narration" VARCHAR(255),
  "validationError" VARCHAR(500),
  CONSTRAINT "opening_balance_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "opening_balance_lines_batchId_idx" ON "opening_balance_lines"("batchId");
CREATE INDEX IF NOT EXISTS "opening_balance_lines_glAccountId_idx" ON "opening_balance_lines"("glAccountId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opening_balance_lines_batchId_fkey') THEN
    ALTER TABLE "opening_balance_lines"
      ADD CONSTRAINT "opening_balance_lines_batchId_fkey"
      FOREIGN KEY ("batchId") REFERENCES "opening_balance_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'opening_balance_lines_glAccountId_fkey') THEN
    ALTER TABLE "opening_balance_lines"
      ADD CONSTRAINT "opening_balance_lines_glAccountId_fkey"
      FOREIGN KEY ("glAccountId") REFERENCES "gl_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 8. Seed additional starter Petty Cash / Payable / Equity / Expense COA accounts (idempotent)
INSERT INTO "gl_accounts" (
  "code", "name", "category", "accountType", "accountSubType", "normalBalance",
  "isControlAccount", "isCashBank", "isBankAccount", "isReconciliationAccount",
  "allowManualPosting", "allowNegativeBalance", "description", "isActive", "updatedAt"
) VALUES
  ('1020', 'Petty Cash Float A/C', 'Cash', 'Asset', 'Cash', 'Debit', true, true, false, true, true, false, 'Imprest petty cash float control account', true, NOW()),
  ('1220', 'Employee Petty Cash Advance A/C', 'Asset', 'Asset', 'Advance', 'Debit', true, false, false, true, true, true, 'Employee petty cash IOU / advance receivable clearing account', true, NOW()),
  ('2110', 'Employee / Expense Payable Clearing A/C', 'Liability', 'Liability', 'Payable', 'Credit', true, false, false, true, true, true, 'Unpaid approved employee expense / direct bill payable account', true, NOW()),
  ('3090', 'Opening Balance Equity A/C', 'Equity', 'Equity', 'Equity', 'Credit', false, false, false, false, true, true, 'Offsetting equity account for controlled GL opening balance migrations', true, NOW()),
  ('5210', 'General Petty Cash Expenses A/C', 'Expense', 'Expense', 'Expense', 'Debit', false, false, false, false, true, true, 'Default expense account for settled petty cash bills when category GL is unmapped', true, NOW()),
  ('5290', 'Bank Charges Expense A/C', 'Expense', 'Expense', 'Expense', 'Debit', false, false, false, false, true, true, 'Confirmed bank fees and transaction charges', true, NOW()),
  ('5990', 'FX Gain / Loss & Rounding Difference A/C', 'Expense', 'Expense', 'Variance', 'Debit', false, false, false, false, true, true, 'Approved currency conversion and rounding difference account', true, NOW())
ON CONFLICT ("code") DO NOTHING;

-- Seed default Account Determination rules for the new keys (idempotent)
INSERT INTO "gl_account_mappings" ("companyId", "mappingKey", "sourceDocType", "eventType", "debitOrCredit", "glAccountId", "description", "isActive", "updatedAt")
SELECT NULL, v."mappingKey", v."sourceDocType", v."eventType", v."debitOrCredit", ga."id", v."description", true, NOW()
FROM (VALUES
  ('PETTY_CASH_FLOAT', 'petty_cash_advance_payment', 'POST', 'Credit', '1020', 'Petty Cash imprest float cash account'),
  ('EMPLOYEE_PETTY_CASH_ADVANCE', 'petty_cash_advance_payment', 'POST', 'Debit', '1220', 'Employee petty cash advance receivable account'),
  ('PETTY_CASH_EXPENSE_DEFAULT', 'petty_cash_bill', 'SETTLE', 'Debit', '5210', 'Fallback expense account for petty cash bill settlement'),
  ('EMPLOYEE_PAYABLE_CLEARING', 'petty_cash_bill', 'SETTLE', 'Credit', '2110', 'Payable clearing account for approved unpaid direct bills'),
  ('BANK_CHARGES_EXPENSE', 'bank_reconciliation', 'POST', 'Debit', '5290', 'Confirmed bank charges expense account'),
  ('ROUNDING_DIFFERENCE', 'manual_journal', 'POST', 'Both', '5990', 'Approved rounding and FX gain/loss difference account'),
  ('OPENING_BALANCE_EQUITY', 'opening_balance', 'POST', 'Credit', '3090', 'Opening balance migration offsetting equity account')
) AS v("mappingKey", "sourceDocType", "eventType", "debitOrCredit", "code", "description")
JOIN "gl_accounts" ga ON ga."code" = v."code"
WHERE NOT EXISTS (
  SELECT 1 FROM "gl_account_mappings" m
  WHERE m."companyId" IS NULL AND m."mappingKey" = v."mappingKey"
);

-- Annotate existing mappings with sourceDocType / eventType metadata
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cash_deposit', "eventType" = 'POST', "debitOrCredit" = 'Credit'
  WHERE "mappingKey" = 'OUTLET_CASH_CLEARING' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cash_deposit', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'ASSISTANT_CASHIER_CASH' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cashier_settlement', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'CASH_IN_TRANSIT' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cash_collection_receipt', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'MAIN_CASHIER_CASH' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cashier_payment', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'CASHIER_ADVANCE_CLEARING' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'cashier_payout_reimbursement', "eventType" = 'POST', "debitOrCredit" = 'Both'
  WHERE "mappingKey" = 'DEPOSIT_CONTROL_CLEARING' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'outlet_bank_deposit', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'BANK_MAIN_ACCOUNT' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'main_cashier_settlement', "eventType" = 'POST', "debitOrCredit" = 'Debit'
  WHERE "mappingKey" = 'NEXT_DAY_VAULT_FLOAT' AND "sourceDocType" IS NULL;
UPDATE "gl_account_mappings" SET "sourceDocType" = 'sales_reconciliation', "eventType" = 'VARIANCE', "debitOrCredit" = 'Both'
  WHERE "mappingKey" = 'CASH_OVER_SHORT_VARIANCE' AND "sourceDocType" IS NULL;

-- 9. Seed Open monthly Accounting Periods for FY 2026 for all existing companies (idempotent)
INSERT INTO "accounting_periods" ("companyId", "fiscalYear", "periodCode", "name", "startDate", "endDate", "status", "updatedAt")
SELECT
  c."id",
  2026,
  '2026-' || LPAD(m::text, 2, '0'),
  TO_CHAR(MAKE_DATE(2026, m, 1), 'FMMonth YYYY'),
  MAKE_DATE(2026, m, 1),
  (MAKE_DATE(2026, m, 1) + INTERVAL '1 month - 1 day')::date,
  'Open',
  NOW()
FROM "companies" c
CROSS JOIN generate_series(1, 12) AS m
ON CONFLICT ("companyId", "periodCode") DO NOTHING;

-- Link existing posted journals to their matching 2026 accounting period
UPDATE "gl_journal_entries" je
SET "periodId" = ap."id"
FROM "accounting_periods" ap
WHERE je."periodId" IS NULL
  AND ap."companyId" = je."companyId"
  AND je."postingDate" BETWEEN ap."startDate" AND ap."endDate";

-- Backfill accounting_posting_events for existing posted journals so reconciliation starts 100% clean
INSERT INTO "accounting_posting_events" (
  "eventKey", "companyId", "sourceEntityType", "sourceEntityId", "sourceDocNo",
  "eventType", "status", "journalEntryId", "attemptCount", "lastAttemptAt", "createdById", "updatedAt"
)
SELECT
  je."sourceEntityType" || ':' || je."sourceEntityId" || ':JE:' || je."id",
  je."companyId",
  je."sourceEntityType",
  je."sourceEntityId",
  je."sourceDocNo",
  CASE WHEN je."sourceEntityType" LIKE '%_reversal' THEN 'REVERSE' ELSE 'POST' END,
  'Posted',
  je."id",
  1,
  COALESCE(je."postedAt", je."createdAt"),
  je."createdById",
  NOW()
FROM "gl_journal_entries" je
WHERE je."status" IN ('Posted', 'Reversed')
ON CONFLICT ("eventKey") DO NOTHING;
