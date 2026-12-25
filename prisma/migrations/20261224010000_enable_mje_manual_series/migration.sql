-- Ensure Manual Journal Entry Form Master is marked transactional and has a Manual number series
UPDATE "form_masters"
SET "isTransactional" = true, "updatedAt" = NOW()
WHERE "formId" = 'FRM-GL-MJE' AND "isTransactional" = false;

INSERT INTO "number_series" (
  "seriesId", "seriesName", "formId", "prefix", "suffix",
  "initialNumber", "nextNumber", "lastNumber", "numDigits",
  "periodIndicator", "branchId", "isDefault", "isManual", "isLocked",
  "status", "createdAt", "updatedAt"
)
SELECT
  'SER-MAN-GL-MJE',
  'Manual - ' || fm."formName",
  fm."formId",
  'MANUAL',
  '',
  1, 1, 999999, COALESCE(fm."defaultNumDigits", 4),
  'FY2026', NULL, false, true, false,
  'Active', NOW(), NOW()
FROM "form_masters" fm
WHERE fm."formId" = 'FRM-GL-MJE'
  AND NOT EXISTS (
    SELECT 1 FROM "number_series" ns
    WHERE ns."formId" = 'FRM-GL-MJE' AND ns."isManual" = true
  )
ON CONFLICT ("seriesId") DO NOTHING;
