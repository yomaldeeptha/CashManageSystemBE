-- Add Reimbursement Account flag on GL Accounts
ALTER TABLE "gl_accounts"
  ADD COLUMN IF NOT EXISTS "isReimbursementAccount" BOOLEAN NOT NULL DEFAULT false;

-- Enable 1030 (Deposit Control Clearing A/C) by default if no GL account is flagged yet
UPDATE "gl_accounts"
SET "isReimbursementAccount" = true, "updatedAt" = NOW()
WHERE "code" = '1030'
  AND NOT EXISTS (
    SELECT 1 FROM "gl_accounts" WHERE "isReimbursementAccount" = true
  );

-- Store selected Reimbursement GL Account directly on Cashier Payout Reimbursements
ALTER TABLE "cashier_payout_reimbursements"
  ADD COLUMN IF NOT EXISTS "glAccountId" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cashier_payout_reimbursements_glAccountId_fkey'
  ) THEN
    ALTER TABLE "cashier_payout_reimbursements"
      ADD CONSTRAINT "cashier_payout_reimbursements_glAccountId_fkey"
      FOREIGN KEY ("glAccountId") REFERENCES "gl_accounts"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "cashier_payout_reimbursements_glAccountId_idx"
  ON "cashier_payout_reimbursements"("glAccountId");
