-- CreateTable: job_roles (Job Role Master)
CREATE TABLE IF NOT EXISTS "public"."job_roles" (
    "id" SERIAL NOT NULL,
    "code" VARCHAR(50) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "departmentId" INTEGER,
    "description" VARCHAR(255),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createUserId" INTEGER,
    "updateUserId" INTEGER,

    CONSTRAINT "job_roles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "job_roles_code_key" ON "public"."job_roles"("code");
CREATE INDEX IF NOT EXISTS "job_roles_departmentId_idx" ON "public"."job_roles"("departmentId");
CREATE INDEX IF NOT EXISTS "job_roles_isActive_idx" ON "public"."job_roles"("isActive");
CREATE INDEX IF NOT EXISTS "job_roles_createUserId_idx" ON "public"."job_roles"("createUserId");
CREATE INDEX IF NOT EXISTS "job_roles_updateUserId_idx" ON "public"."job_roles"("updateUserId");

-- AddForeignKey: job_roles.departmentId -> departments.id
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'job_roles_departmentId_fkey'
    ) THEN
        ALTER TABLE "public"."job_roles"
            ADD CONSTRAINT "job_roles_departmentId_fkey"
            FOREIGN KEY ("departmentId") REFERENCES "public"."departments"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AlterTable: employees add jobRoleId FK -> job_roles.id
ALTER TABLE "public"."employees"
    ADD COLUMN IF NOT EXISTS "jobRoleId" INTEGER;

CREATE INDEX IF NOT EXISTS "employees_jobRoleId_idx" ON "public"."employees"("jobRoleId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'employees_jobRoleId_fkey'
    ) THEN
        ALTER TABLE "public"."employees"
            ADD CONSTRAINT "employees_jobRoleId_fkey"
            FOREIGN KEY ("jobRoleId") REFERENCES "public"."job_roles"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- Ensure least-privilege runtime role has operational DML on job_roles
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cms_app_user') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "public"."job_roles" TO cms_app_user;
        GRANT USAGE, SELECT ON SEQUENCE "public"."job_roles_id_seq" TO cms_app_user;
    END IF;
END $$;
