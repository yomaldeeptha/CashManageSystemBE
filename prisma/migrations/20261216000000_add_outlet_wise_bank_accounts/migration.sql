-- Strictly additive, zero-data-loss migration for outlet-wise bank accounts & Outlet Bank Deposit transfer fields

ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "outletId" INTEGER;

ALTER TABLE "outlet_bank_deposits" ADD COLUMN IF NOT EXISTS "fromBankAccountId" INTEGER;
ALTER TABLE "outlet_bank_deposits" ADD COLUMN IF NOT EXISTS "fromBankAccountName" VARCHAR(200);
ALTER TABLE "outlet_bank_deposits" ADD COLUMN IF NOT EXISTS "useOutletWiseBank" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "bank_accounts_outletId_idx" ON "bank_accounts"("outletId");
CREATE INDEX IF NOT EXISTS "outlet_bank_deposits_fromBankAccountId_idx" ON "outlet_bank_deposits"("fromBankAccountId");
CREATE INDEX IF NOT EXISTS "outlet_bank_deposits_bankAccountId_idx" ON "outlet_bank_deposits"("bankAccountId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_accounts_outletId_fkey') THEN
    ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_outletId_fkey"
      FOREIGN KEY ("outletId") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outlet_bank_deposits_fromBankAccountId_fkey') THEN
    ALTER TABLE "outlet_bank_deposits" ADD CONSTRAINT "outlet_bank_deposits_fromBankAccountId_fkey"
      FOREIGN KEY ("fromBankAccountId") REFERENCES "bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
