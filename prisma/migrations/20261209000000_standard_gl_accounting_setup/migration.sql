-- Standard Accounting Setup: GL Account attributes, Float/Bank GL links, GL Determination Mappings & Double-Entry Journal Ledger

-- 1. Extend gl_accounts with normalBalance and allowNegativeBalance controls
ALTER TABLE "public"."gl_accounts"
    ADD COLUMN IF NOT EXISTS "normalBalance" VARCHAR(10) NOT NULL DEFAULT 'Debit',
    ADD COLUMN IF NOT EXISTS "allowNegativeBalance" BOOLEAN NOT NULL DEFAULT false;

-- 2. Extend float_accounts and bank_accounts with glAccountId FK
ALTER TABLE "public"."float_accounts"
    ADD COLUMN IF NOT EXISTS "glAccountId" INTEGER;

CREATE INDEX IF NOT EXISTS "float_accounts_glAccountId_idx" ON "public"."float_accounts"("glAccountId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'float_accounts_glAccountId_fkey') THEN
        ALTER TABLE "public"."float_accounts"
            ADD CONSTRAINT "float_accounts_glAccountId_fkey"
            FOREIGN KEY ("glAccountId") REFERENCES "public"."gl_accounts"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

ALTER TABLE "public"."bank_accounts"
    ADD COLUMN IF NOT EXISTS "glAccountId" INTEGER;

CREATE INDEX IF NOT EXISTS "bank_accounts_glAccountId_idx" ON "public"."bank_accounts"("glAccountId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_accounts_glAccountId_fkey') THEN
        ALTER TABLE "public"."bank_accounts"
            ADD CONSTRAINT "bank_accounts_glAccountId_fkey"
            FOREIGN KEY ("glAccountId") REFERENCES "public"."gl_accounts"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- 3. Create gl_account_mappings (Standard GL Account Determination)
CREATE TABLE IF NOT EXISTS "public"."gl_account_mappings" (
    "id" SERIAL NOT NULL,
    "companyId" INTEGER,
    "mappingKey" VARCHAR(80) NOT NULL,
    "glAccountId" INTEGER NOT NULL,
    "description" VARCHAR(255),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createUserId" INTEGER,
    "updateUserId" INTEGER,

    CONSTRAINT "gl_account_mappings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "gl_account_mappings_companyId_mappingKey_key"
    ON "public"."gl_account_mappings"("companyId", "mappingKey");
CREATE INDEX IF NOT EXISTS "gl_account_mappings_mappingKey_idx"
    ON "public"."gl_account_mappings"("mappingKey");
CREATE INDEX IF NOT EXISTS "gl_account_mappings_glAccountId_idx"
    ON "public"."gl_account_mappings"("glAccountId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_account_mappings_companyId_fkey') THEN
        ALTER TABLE "public"."gl_account_mappings"
            ADD CONSTRAINT "gl_account_mappings_companyId_fkey"
            FOREIGN KEY ("companyId") REFERENCES "public"."companies"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_account_mappings_glAccountId_fkey') THEN
        ALTER TABLE "public"."gl_account_mappings"
            ADD CONSTRAINT "gl_account_mappings_glAccountId_fkey"
            FOREIGN KEY ("glAccountId") REFERENCES "public"."gl_accounts"("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- 4. Create gl_journal_entries (Double-Entry Journal Header)
CREATE TABLE IF NOT EXISTS "public"."gl_journal_entries" (
    "id" SERIAL NOT NULL,
    "entryNo" VARCHAR(60) NOT NULL,
    "postingDate" DATE NOT NULL,
    "companyId" INTEGER NOT NULL,
    "branchId" INTEGER,
    "outletId" INTEGER,
    "sourceEntityType" VARCHAR(60) NOT NULL,
    "sourceEntityId" INTEGER NOT NULL,
    "sourceDocNo" VARCHAR(80) NOT NULL,
    "memo" TEXT,
    "baseCurrencyCode" VARCHAR(10) NOT NULL DEFAULT 'MVR',
    "totalDebitBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "totalCreditBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "status" VARCHAR(30) NOT NULL DEFAULT 'Posted',
    "reversedByEntryId" INTEGER,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createUserId" INTEGER,
    "updateUserId" INTEGER,

    CONSTRAINT "gl_journal_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "gl_journal_entries_entryNo_key"
    ON "public"."gl_journal_entries"("entryNo");
CREATE INDEX IF NOT EXISTS "gl_journal_entries_companyId_postingDate_idx"
    ON "public"."gl_journal_entries"("companyId", "postingDate");
CREATE INDEX IF NOT EXISTS "gl_journal_entries_sourceEntityType_sourceEntityId_idx"
    ON "public"."gl_journal_entries"("sourceEntityType", "sourceEntityId");
CREATE INDEX IF NOT EXISTS "gl_journal_entries_status_idx"
    ON "public"."gl_journal_entries"("status");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_journal_entries_companyId_fkey') THEN
        ALTER TABLE "public"."gl_journal_entries"
            ADD CONSTRAINT "gl_journal_entries_companyId_fkey"
            FOREIGN KEY ("companyId") REFERENCES "public"."companies"("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- 5. Create gl_journal_lines (Double-Entry Journal Lines)
CREATE TABLE IF NOT EXISTS "public"."gl_journal_lines" (
    "id" SERIAL NOT NULL,
    "journalEntryId" INTEGER NOT NULL,
    "lineNo" INTEGER NOT NULL DEFAULT 1,
    "glAccountId" INTEGER NOT NULL,
    "currencyCode" VARCHAR(10) NOT NULL,
    "exRate" DECIMAL(18, 6) NOT NULL DEFAULT 1,
    "debitAmount" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "creditAmount" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "debitBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "creditBase" DECIMAL(18, 4) NOT NULL DEFAULT 0,
    "cashierId" INTEGER,
    "floatAccountId" INTEGER,
    "bankAccountId" INTEGER,
    "description" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gl_journal_lines_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "gl_journal_lines_journalEntryId_idx"
    ON "public"."gl_journal_lines"("journalEntryId");
CREATE INDEX IF NOT EXISTS "gl_journal_lines_glAccountId_currencyCode_idx"
    ON "public"."gl_journal_lines"("glAccountId", "currencyCode");
CREATE INDEX IF NOT EXISTS "gl_journal_lines_cashierId_idx"
    ON "public"."gl_journal_lines"("cashierId");
CREATE INDEX IF NOT EXISTS "gl_journal_lines_floatAccountId_idx"
    ON "public"."gl_journal_lines"("floatAccountId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_journal_lines_journalEntryId_fkey') THEN
        ALTER TABLE "public"."gl_journal_lines"
            ADD CONSTRAINT "gl_journal_lines_journalEntryId_fkey"
            FOREIGN KEY ("journalEntryId") REFERENCES "public"."gl_journal_entries"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'gl_journal_lines_glAccountId_fkey') THEN
        ALTER TABLE "public"."gl_journal_lines"
            ADD CONSTRAINT "gl_journal_lines_glAccountId_fkey"
            FOREIGN KEY ("glAccountId") REFERENCES "public"."gl_accounts"("id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- 6. Ensure least-privilege runtime role has operational DML on new GL accounting tables
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cms_app_user') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."gl_account_mappings" TO cms_app_user;
        GRANT USAGE, SELECT ON SEQUENCE "public"."gl_account_mappings_id_seq" TO cms_app_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."gl_journal_entries" TO cms_app_user;
        GRANT USAGE, SELECT ON SEQUENCE "public"."gl_journal_entries_id_seq" TO cms_app_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."gl_journal_lines" TO cms_app_user;
        GRANT USAGE, SELECT ON SEQUENCE "public"."gl_journal_lines_id_seq" TO cms_app_user;
    END IF;
END $$;

-- 7. Seed Standard Cash Collection Chart of Accounts (non-destructive; keeps existing ASAC & MCASH)
UPDATE "public"."gl_accounts"
SET "isCashBank" = true, "normalBalance" = 'Debit', "allowNegativeBalance" = false
WHERE "code" IN ('ASAC', 'MCASH');

INSERT INTO "public"."gl_accounts" ("code", "name", "category", "normalBalance", "isCashBank", "allowNegativeBalance", "isActive", "updatedAt")
VALUES
    ('1005', 'Outlet Cash Sales Clearing A/C', 'Clearing', 'Credit', false, true, true, CURRENT_TIMESTAMP),
    ('1015', 'Cash in Transit - Cashier Handover A/C', 'Clearing', 'Debit', true, false, true, CURRENT_TIMESTAMP),
    ('1018', 'Carried Forward Vault Float A/C', 'Cash', 'Debit', true, false, true, CURRENT_TIMESTAMP),
    ('1030', 'Deposit Control Clearing A/C', 'Clearing', 'Debit', true, true, true, CURRENT_TIMESTAMP),
    ('1040', 'Corporate Main Bank A/C', 'Bank', 'Debit', true, false, true, CURRENT_TIMESTAMP),
    ('1210', 'Cashier Payout & Advance Clearing A/C', 'Asset', 'Debit', false, true, true, CURRENT_TIMESTAMP),
    ('5190', 'Cash Over / Short (Variance) A/C', 'Expense', 'Debit', false, true, true, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

-- Link existing Float Accounts to their matching Cash GL accounts when unlinked
UPDATE "public"."float_accounts" fa
SET "glAccountId" = (SELECT id FROM "public"."gl_accounts" WHERE code = 'ASAC' LIMIT 1)
WHERE fa."glAccountId" IS NULL AND (UPPER(fa."code") LIKE '%ASST%' OR LOWER(fa."name") LIKE '%asst%' OR LOWER(fa."name") LIKE '%assistant%');

UPDATE "public"."float_accounts" fa
SET "glAccountId" = (SELECT id FROM "public"."gl_accounts" WHERE code = 'MCASH' LIMIT 1)
WHERE fa."glAccountId" IS NULL AND (UPPER(fa."code") LIKE '%MAI%' OR LOWER(fa."name") LIKE '%main%');

-- Seed default Standard GL Account Determination mappings (system-wide defaults where companyId IS NULL)
DO $$
DECLARE
    v_id INTEGER;
BEGIN
    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1005' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'OUTLET_CASH_CLEARING') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'OUTLET_CASH_CLEARING', v_id, 'Clearing account credited when outlet cash is collected', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = 'ASAC' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'ASSISTANT_CASHIER_CASH') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'ASSISTANT_CASHIER_CASH', v_id, 'Assistant Cashier physical cash-on-hand control account', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1015' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'CASH_IN_TRANSIT') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'CASH_IN_TRANSIT', v_id, 'Clearing bridge between Assistant Cashier Settlement and Main Cash Collection Receipt', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = 'MCASH' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'MAIN_CASHIER_CASH') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'MAIN_CASHIER_CASH', v_id, 'Main Cashier central vault cash-on-hand control account', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1210' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'CASHIER_ADVANCE_CLEARING') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'CASHIER_ADVANCE_CLEARING', v_id, 'Cashier vendor/employee cash payout and advance clearing account', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1030' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'DEPOSIT_CONTROL_CLEARING') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'DEPOSIT_CONTROL_CLEARING', v_id, 'SAP B1 Deposit Control clearing account for bank settlements and reimbursements', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1040' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'BANK_MAIN_ACCOUNT') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'BANK_MAIN_ACCOUNT', v_id, 'Default Corporate Bank GL account for bank settlements', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '1018' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'NEXT_DAY_VAULT_FLOAT') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'NEXT_DAY_VAULT_FLOAT', v_id, 'Carried-forward opening vault cash account', CURRENT_TIMESTAMP);
    END IF;

    SELECT id INTO v_id FROM "public"."gl_accounts" WHERE code = '5190' LIMIT 1;
    IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "public"."gl_account_mappings" WHERE "companyId" IS NULL AND "mappingKey" = 'CASH_OVER_SHORT_VARIANCE') THEN
        INSERT INTO "public"."gl_account_mappings" ("companyId", "mappingKey", "glAccountId", "description", "updatedAt")
        VALUES (NULL, 'CASH_OVER_SHORT_VARIANCE', v_id, 'Cash count overage / shortage variance account', CURRENT_TIMESTAMP);
    END IF;
END $$;
