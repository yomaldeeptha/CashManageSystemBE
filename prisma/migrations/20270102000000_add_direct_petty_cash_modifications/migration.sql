-- Forward additive migration for Direct Petty Cash Process modifications (MOD-01 through MOD-05)
-- Preserves all existing rows and supports safe rollback/re-run.

-- MOD-01: Petty Cash Request -> Request Type ('Direct' | 'Direct Petty Cash')
ALTER TABLE "petty_cash_requests"
  ADD COLUMN IF NOT EXISTS "requestType" VARCHAR(40);

CREATE INDEX IF NOT EXISTS "petty_cash_requests_requestType_idx"
  ON "petty_cash_requests" ("requestType");

-- MOD-02: Main Cashier Payment -> conditional Petty Cash Request reference + amount
ALTER TABLE "main_cashier_payments"
  ADD COLUMN IF NOT EXISTS "pettyCashRequestId" INTEGER,
  ADD COLUMN IF NOT EXISTS "pettyCashRequestNo" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "pettyCashRequestAmount" DECIMAL(18, 4);

DO $$
BEGIN
  ALTER TABLE "main_cashier_payments"
    ADD CONSTRAINT "main_cashier_payments_pettyCashRequestId_fkey"
    FOREIGN KEY ("pettyCashRequestId") REFERENCES "petty_cash_requests"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "main_cashier_payments_pettyCashRequestId_idx"
  ON "main_cashier_payments" ("pettyCashRequestId");

-- MOD-03: Bill Submission – Direct -> Direct Sub Type ("Directors' Expenses" | 'Direct Petty Cash')
ALTER TABLE "petty_cash_bill_submissions"
  ADD COLUMN IF NOT EXISTS "directSubmissionType" VARCHAR(50);

CREATE INDEX IF NOT EXISTS "petty_cash_bill_submissions_submissionType_directSubmission_idx"
  ON "petty_cash_bill_submissions" ("submissionType", "directSubmissionType");

-- MOD-04: Float Account Reimbursement -> Reimbursement Type, Main Bank Account option, and Payout Reimbursement tracking
ALTER TABLE "float_reimbursements"
  ADD COLUMN IF NOT EXISTS "reimbursementType" VARCHAR(40) NOT NULL DEFAULT 'Petty Cash Advance',
  ADD COLUMN IF NOT EXISTS "bankAccountId" INTEGER,
  ADD COLUMN IF NOT EXISTS "reimbursedAmount" DECIMAL(18, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "isPayoutReimbursed" BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  ALTER TABLE "float_reimbursements"
    ADD CONSTRAINT "float_reimbursements_bankAccountId_fkey"
    FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "float_reimbursements_reimbursementType_idx"
  ON "float_reimbursements" ("reimbursementType");
CREATE INDEX IF NOT EXISTS "float_reimbursements_bankAccountId_idx"
  ON "float_reimbursements" ("bankAccountId");
CREATE INDEX IF NOT EXISTS "float_reimbursements_isPayoutReimbursed_idx"
  ON "float_reimbursements" ("isPayoutReimbursed");

-- MOD-05: Cashier Payout Reimbursement -> Reimbursement Type ('Direct' | 'Petty Cash Reimbursement')
ALTER TABLE "cashier_payout_reimbursements"
  ADD COLUMN IF NOT EXISTS "reimbursementType" VARCHAR(40) NOT NULL DEFAULT 'Direct';

CREATE INDEX IF NOT EXISTS "cashier_payout_reimbursements_reimbursementType_idx"
  ON "cashier_payout_reimbursements" ("reimbursementType");
