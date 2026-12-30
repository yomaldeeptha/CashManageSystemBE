-- Add To Company, Reference No., and Reference Date header fields to Cashier Payout Reimbursements
ALTER TABLE "cashier_payout_reimbursements"
  ADD COLUMN IF NOT EXISTS "toCompanyId" INTEGER,
  ADD COLUMN IF NOT EXISTS "referenceNo" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "referenceDate" DATE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cashier_payout_reimbursements_toCompanyId_fkey'
  ) THEN
    ALTER TABLE "cashier_payout_reimbursements"
      ADD CONSTRAINT "cashier_payout_reimbursements_toCompanyId_fkey"
      FOREIGN KEY ("toCompanyId") REFERENCES "companies"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "cashier_payout_reimbursements_toCompanyId_idx"
  ON "cashier_payout_reimbursements"("toCompanyId");
