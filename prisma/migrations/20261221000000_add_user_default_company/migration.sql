-- Strictly additive, zero-data-loss migration to support per-user default company on login

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "defaultCompanyId" INTEGER;

CREATE INDEX IF NOT EXISTS "users_defaultCompanyId_idx" ON "users"("defaultCompanyId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_defaultCompanyId_fkey') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_defaultCompanyId_fkey"
      FOREIGN KEY ("defaultCompanyId") REFERENCES "companies"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
