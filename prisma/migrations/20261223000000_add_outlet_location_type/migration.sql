-- AlterTable: Add nullable Outlet Type classification (Local / Airport) to outlets
ALTER TABLE "outlets"
  ADD COLUMN IF NOT EXISTS "outletLocationType" VARCHAR(50);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'outlets_outletLocationType_check'
  ) THEN
    ALTER TABLE "outlets"
      ADD CONSTRAINT "outlets_outletLocationType_check"
      CHECK ("outletLocationType" IS NULL OR "outletLocationType" IN ('Local', 'Airport'));
  END IF;
END $$;
