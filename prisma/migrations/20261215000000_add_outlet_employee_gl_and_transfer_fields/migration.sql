-- Strictly additive, zero-data-loss migration for Outlet/Employee GL links & Cash Transfer outlet/cashier fields

-- 1. Add missing nullable columns
ALTER TABLE "outlets" ADD COLUMN IF NOT EXISTS "glAccountId" INTEGER;
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "glAccountId" INTEGER;
ALTER TABLE "cash_deposits" ADD COLUMN IF NOT EXISTS "fromOutletId" INTEGER;
ALTER TABLE "cashier_payments" ADD COLUMN IF NOT EXISTS "toOutletId" INTEGER;
ALTER TABLE "main_cashier_payments" ADD COLUMN IF NOT EXISTS "toOutletId" INTEGER;
ALTER TABLE "main_cashier_payments" ADD COLUMN IF NOT EXISTS "cashierId" INTEGER;
ALTER TABLE "main_cashier_payments" ADD COLUMN IF NOT EXISTS "cashierName" VARCHAR(150);
ALTER TABLE "variance_incidents" ADD COLUMN IF NOT EXISTS "toOutletId" INTEGER;

-- 2. Add supporting indexes
CREATE INDEX IF NOT EXISTS "outlets_glAccountId_idx" ON "outlets"("glAccountId");
CREATE INDEX IF NOT EXISTS "employees_glAccountId_idx" ON "employees"("glAccountId");
CREATE INDEX IF NOT EXISTS "cash_deposits_fromOutletId_idx" ON "cash_deposits"("fromOutletId");
CREATE INDEX IF NOT EXISTS "cashier_payments_toOutletId_idx" ON "cashier_payments"("toOutletId");
CREATE INDEX IF NOT EXISTS "main_cashier_payments_toOutletId_idx" ON "main_cashier_payments"("toOutletId");
CREATE INDEX IF NOT EXISTS "main_cashier_payments_cashierId_idx" ON "main_cashier_payments"("cashierId");

-- 3. Add foreign key constraints safely
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outlets_glAccountId_fkey') THEN
    ALTER TABLE "outlets" ADD CONSTRAINT "outlets_glAccountId_fkey"
      FOREIGN KEY ("glAccountId") REFERENCES "gl_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employees_glAccountId_fkey') THEN
    ALTER TABLE "employees" ADD CONSTRAINT "employees_glAccountId_fkey"
      FOREIGN KEY ("glAccountId") REFERENCES "gl_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cash_deposits_fromOutletId_fkey') THEN
    ALTER TABLE "cash_deposits" ADD CONSTRAINT "cash_deposits_fromOutletId_fkey"
      FOREIGN KEY ("fromOutletId") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cashier_payments_toOutletId_fkey') THEN
    ALTER TABLE "cashier_payments" ADD CONSTRAINT "cashier_payments_toOutletId_fkey"
      FOREIGN KEY ("toOutletId") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'main_cashier_payments_toOutletId_fkey') THEN
    ALTER TABLE "main_cashier_payments" ADD CONSTRAINT "main_cashier_payments_toOutletId_fkey"
      FOREIGN KEY ("toOutletId") REFERENCES "outlets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'main_cashier_payments_cashierId_fkey') THEN
    ALTER TABLE "main_cashier_payments" ADD CONSTRAINT "main_cashier_payments_cashierId_fkey"
      FOREIGN KEY ("cashierId") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
