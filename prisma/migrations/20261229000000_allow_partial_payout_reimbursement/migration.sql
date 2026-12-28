-- Allow multiple partial payout reimbursement items per source payment or settlement
DROP INDEX IF EXISTS "cashier_payout_reimbursement_items_sourceTable_sourcePaymentId_key";

CREATE INDEX IF NOT EXISTS "cashier_payout_reimbursement_items_sourceTable_sourcePaymentId_idx"
  ON "cashier_payout_reimbursement_items"("sourceTable", "sourcePaymentId");
