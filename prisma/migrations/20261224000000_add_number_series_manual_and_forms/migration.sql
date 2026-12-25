-- AlterTable: Add Manual numbering mode flag to number_series
ALTER TABLE "number_series"
  ADD COLUMN IF NOT EXISTS "isManual" BOOLEAN NOT NULL DEFAULT false;

-- Register missing GL journal Form Masters used by Accounting & GL posting services
INSERT INTO "form_masters" (
  "formId", "formName", "category", "module", "screenId", "routeKey",
  "defaultPrefix", "defaultNumDigits", "isTransactional", "makerCheckerType",
  "description", "isActive", "createdAt", "updatedAt"
)
VALUES
  (
    'FRM-GL-MJE', 'Manual Journal Entry', 'Finance', 'Accounting',
    NULL, 'accounting', 'MJE-2026-', 4, true, 'Dual Control',
    'Manual double-entry accounting journal voucher', true, NOW(), NOW()
  ),
  (
    'FRM-GL-JE', 'General Ledger Journal Entry', 'Finance', 'Accounting',
    NULL, 'accounting', 'GLJ-2026-', 4, true, 'System',
    'Auto-posted General Ledger journal entry', true, NOW(), NOW()
  )
ON CONFLICT ("formId") DO NOTHING;

-- Ensure active default Auto series exist for core forms that had no series yet (never alters existing series)
INSERT INTO "number_series" (
  "seriesId", "seriesName", "formId", "prefix", "suffix",
  "initialNumber", "nextNumber", "lastNumber", "numDigits",
  "periodIndicator", "branchId", "isDefault", "isManual", "isLocked",
  "status", "createdAt", "updatedAt"
)
SELECT
  v.series_id, v.series_name, v.form_id, v.prefix, '',
  1, 1, 99999, 4,
  'FY2026', NULL, true, false, false,
  'Active', NOW(), NOW()
FROM (
  VALUES
    ('SER-MCR-AUTO', 'Primary-MCR-2026', 'FRM-MAIN-COLL', 'MCR-2026-'),
    ('SER-PRB-AUTO', 'Primary-PRB-2026', 'FRM-PAY-REIMB', 'PRB-2026-'),
    ('SER-BREC-AUTO', 'Primary-BREC-2026', 'FRM-CCD-BRECON', 'BREC-2026-'),
    ('SER-MJE-AUTO', 'Primary-MJE-2026', 'FRM-GL-MJE', 'MJE-2026-'),
    ('SER-GLJ-AUTO', 'Primary-GLJ-2026', 'FRM-GL-JE', 'GLJ-2026-')
) AS v(series_id, series_name, form_id, prefix)
WHERE EXISTS (SELECT 1 FROM "form_masters" fm WHERE fm."formId" = v.form_id)
  AND NOT EXISTS (
    SELECT 1 FROM "number_series" ns
    WHERE ns."formId" = v.form_id AND ns."isManual" = false
  )
ON CONFLICT ("seriesId") DO NOTHING;

-- Provision a Manual series for every active transactional Form Master that lacks one
INSERT INTO "number_series" (
  "seriesId", "seriesName", "formId", "prefix", "suffix",
  "initialNumber", "nextNumber", "lastNumber", "numDigits",
  "periodIndicator", "branchId", "isDefault", "isManual", "isLocked",
  "status", "createdAt", "updatedAt"
)
SELECT
  'SER-MAN-' || UPPER(REPLACE(fm."formId", 'FRM-', '')),
  'Manual - ' || fm."formName",
  fm."formId",
  'MANUAL',
  '',
  1, 1, 999999, COALESCE(fm."defaultNumDigits", 4),
  'FY2026', NULL, false, true, false,
  'Active', NOW(), NOW()
FROM "form_masters" fm
WHERE fm."isTransactional" = true
  AND fm."isActive" = true
  AND NOT EXISTS (
    SELECT 1 FROM "number_series" ns
    WHERE ns."formId" = fm."formId" AND ns."isManual" = true
  )
ON CONFLICT ("seriesId") DO NOTHING;
