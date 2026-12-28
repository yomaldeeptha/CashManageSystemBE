import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { ExchangeRateResolverService } from '../common/services/exchange-rate-resolver.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { getEffectiveScope, invalidateAdminScopeCache } from '../common/utils/scope.util';
import {
  invalidateFxCache,
  invalidateMasterBundleCache,
  invalidateUserAuthCache,
  masterBundleCache,
} from '../common/utils/app-cache.util';
import {
  formatIsoDate,
  parseDateOnly,
  toNumber,
  toPrismaDecimal,
  toPrismaRate,
} from '../common/utils/decimal.util';

type RawPayload = Record<string, unknown>;

interface CrudDelegate {
  findUnique: (args: { where: { id: number } }) => Promise<Record<string, unknown> | null>;
  update: (args: { where: { id: number }; data: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  delete: (args: { where: { id: number } }) => Promise<Record<string, unknown>>;
}

const CATALOG_TABLE_NAMES: Record<string, string> = {
  company: 'Company',
  branch: 'Branch',
  outlet: 'Outlet',
  department: 'Department',
  segment: 'Segment',
  location: 'Location',
  jobRole: 'JobRole',
  employee: 'Employee',
  shift: 'Shift',
  currency: 'Currency',
  exchangeRate: 'ExchangeRate',
  denomination: 'Denomination',
  bank: 'Bank',
  bankAccount: 'BankAccount',
  floatAccount: 'FloatAccount',
  glAccounts: 'GlAccount',
  vendor: 'Vendor',
  expenseCategory: 'ExpenseCategory',
  expenseType: 'ExpenseType',
  budget: 'Budget',
  cashAdvanceType: 'CashAdvanceType',
  paymentType: 'PaymentType',
  paymentSubType: 'PaymentSubType',
  paymentTerminal: 'PaymentTerminal',
  approvalWorkflow: 'ApprovalWorkflowMaster',
  formMaster: 'FormMaster',
  screenMaster: 'Screen',
};

@Injectable()
export class MasterDataService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly fxResolver: ExchangeRateResolverService,
    @Optional() private readonly changeLogService?: ChangeLogService,
    @Optional() private readonly approvalsService?: ApprovalsService,
  ) { }

  private getCatalogDelegate(tx: Prisma.TransactionClient, catalog: string): CrudDelegate | null {
    const map: Record<string, unknown> = {
      company: tx.company,
      branch: tx.branch,
      outlet: tx.outlet,
      department: tx.department,
      segment: tx.segment,
      location: tx.location,
      jobRole: tx.jobRole,
      employee: tx.employee,
      shift: tx.shift,
      currency: tx.currency,
      exchangeRate: tx.exchangeRate,
      denomination: tx.denomination,
      bank: tx.bank,
      bankAccount: tx.bankAccount,
      floatAccount: tx.floatAccount,
      glAccounts: tx.glAccount,
      vendor: tx.vendor,
      expenseCategory: tx.expenseCategory,
      expenseType: tx.expenseType,
      budget: tx.budget,
      cashAdvanceType: tx.cashAdvanceType,
      paymentType: tx.paymentType,
      paymentSubType: tx.paymentSubType,
      paymentTerminal: tx.paymentTerminal,
      approvalWorkflow: tx.approvalWorkflowMaster,
      formMaster: tx.formMaster,
      screenMaster: tx.screen,
    };
    return (map[catalog] as CrudDelegate) || null;
  }

  private str(v: unknown, fallback = ''): string {
    return v === undefined || v === null ? fallback : String(v).trim();
  }

  private num(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  private bool(v: unknown, fallback = false): boolean {
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return fallback;
  }

  private isActiveFromStatus(payload: RawPayload, fallback = true): boolean {
    if (payload.isActive !== undefined) return this.bool(payload.isActive, fallback);
    if (payload.status !== undefined) return String(payload.status) !== 'Inactive';
    return fallback;
  }

  async resolveCurrencyId(value: unknown): Promise<number> {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    const raw = String(value || 'USD').trim();
    if (/^\d+$/.test(raw)) return Number(raw);
    const cur = await this.prisma.currency.findUnique({
      where: { code: raw.toUpperCase() },
    });
    if (!cur) throw new BadRequestException(`Currency "${raw}" not found.`);
    return cur.id;
  }

  private invalidateCachesForCatalog(catalog: string): void {
    invalidateMasterBundleCache();
    if (catalog === 'company' || catalog === 'branch' || catalog === 'outlet') {
      invalidateAdminScopeCache();
    }
    if (catalog === 'currency' || catalog === 'exchangeRate') {
      invalidateFxCache();
    }
    if (catalog === 'screenMaster') {
      invalidateUserAuthCache();
    }
  }

  async listCatalog(
    catalog: string,
    user: AuthenticatedUser,
    query?: { search?: string; companyId?: number; branchId?: number; departmentId?: number },
    precomputedScope?: {
      unrestricted: boolean;
      companyIds: number[];
      branchIds: number[];
      outletIds: number[];
    },
  ): Promise<Record<string, unknown>[]> {
    const scope = precomputedScope || (await getEffectiveScope(this.prisma, user));
    const search = query?.search?.trim().toLowerCase();

    let rows: Record<string, unknown>[];

    switch (catalog) {
      case 'company':
      case 'companies': {
        const list = await this.prisma.company.findMany({
          where: scope.unrestricted ? undefined : { id: { in: scope.companyIds } },
          orderBy: { id: 'asc' },
        });
        rows = list.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          registrationNo: c.registrationNo || '',
          taxId: c.taxId || '',
          country: c.country,
          baseCurrency: c.baseCurrencyCode,
          status: c.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'branch':
      case 'branches': {
        const list = await this.prisma.branch.findMany({
          where: {
            ...(scope.unrestricted ? {} : { id: { in: scope.branchIds } }),
            ...(query?.companyId ? { companyId: Number(query.companyId) } : {}),
          },
          orderBy: { id: 'asc' },
        });
        rows = list.map((b) => ({
          id: b.id,
          companyId: b.companyId,
          code: b.code,
          name: b.name,
          city: b.city,
          manager: b.managerName || '',
          contact: b.contactNo || '',
          status: b.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'outlet':
      case 'outlets': {
        const list = await this.prisma.outlet.findMany({
          where: {
            ...(scope.unrestricted ? {} : { id: { in: scope.outletIds } }),
            ...(query?.branchId ? { branchId: Number(query.branchId) } : {}),
            ...(query?.companyId ? { branch: { companyId: Number(query.companyId) } } : {}),
          },
          include: { branch: true, glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((o) => ({
          id: o.id,
          branchId: o.branchId,
          companyId: o.branch.companyId,
          glAccountId: o.glAccountId,
          glAccountCode: o.glAccount ? `${o.glAccount.code} - ${o.glAccount.name}` : '',
          code: o.code,
          name: o.name,
          branch: o.branch.name,
          type: o.outletType,
          outletType: o.outletLocationType || '',
          posTerminals: o.posTerminals,
          cashiersCount: o.cashiersCount,
          status: o.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'department':
      case 'departments': {
        const list = await this.prisma.department.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((d) => ({
          id: d.id,
          code: d.code,
          name: d.name,
          head: d.headOfDepartment || '',
          hod: d.headOfDepartment || '',
          budgetCode: d.budgetCode || '',
          status: d.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'segment':
      case 'segments': {
        const list = await this.prisma.segment.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((s) => ({
          id: s.id,
          code: s.code,
          name: s.name,
          brandGroup: s.brandGroup || '',
          description: s.description || '',
          status: s.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'location':
      case 'locations': {
        const list = await this.prisma.location.findMany({
          where: scope.unrestricted ? undefined : { branchId: { in: scope.branchIds } },
          orderBy: { id: 'asc' },
        });
        rows = list.map((l) => ({
          id: l.id,
          branchId: l.branchId,
          code: l.code,
          name: l.name,
          address: l.address || '',
          status: l.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'jobRole':
      case 'jobRoles': {
        const list = await this.prisma.jobRole.findMany({
          where: query?.departmentId ? { departmentId: Number(query.departmentId) } : undefined,
          include: { department: true, _count: { select: { employees: true } } },
          orderBy: { id: 'asc' },
        });
        rows = list.map((jr) => ({
          id: jr.id,
          code: jr.code,
          name: jr.name,
          departmentId: jr.departmentId,
          department: jr.department?.name || '',
          description: jr.description || '',
          employeeCount: jr._count?.employees ?? 0,
          status: jr.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'employee':
      case 'employees': {
        const list = await this.prisma.employee.findMany({
          where: query?.departmentId ? { departmentId: Number(query.departmentId) } : undefined,
          include: { department: true, outlet: true, jobRole: true, glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((e) => ({
          id: e.id,
          jobRoleId: e.jobRoleId,
          departmentId: e.departmentId,
          outletId: e.outletId,
          glAccountId: e.glAccountId,
          glAccountCode: e.glAccount ? `${e.glAccount.code} - ${e.glAccount.name}` : '',
          empNo: e.empNo,
          name: e.name,
          jobRole: e.jobRole?.name || '',
          jobRoleCode: e.jobRole?.code || '',
          department: e.department.name,
          outlet: e.outlet?.name || '',
          designation: e.designation,
          email: e.email || '',
          phone: e.phone || '',
          contact: e.email || e.phone || '',
          status: e.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'shift':
      case 'shifts': {
        const list = await this.prisma.shift.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((s) => ({
          id: s.id,
          code: s.code,
          name: s.name,
          startTime: s.startTime,
          endTime: s.endTime,
          hours: s.durationHours,
          durationHours: s.durationHours,
          status: s.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'currency':
      case 'currencies': {
        const list = await this.prisma.currency.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          symbol: c.symbol,
          rateToBase: toNumber(c.rateToBase, 6),
          localRate: c.localRate ? toNumber(c.localRate, 6) : null,
          decimalPlaces: c.decimalPlaces,
          isBase: c.isBase,
          status: c.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'exchangeRate':
      case 'exchangeRates': {
        const list = await this.prisma.exchangeRate.findMany({
          include: { fromCurrency: true, toCurrency: true },
          orderBy: [{ effectiveDate: 'desc' }, { id: 'asc' }],
        });
        rows = list.map((r) => ({
          id: r.id,
          fromCurrency: r.fromCurrency.code,
          toCurrency: r.toCurrency.code,
          rate: toNumber(r.rate, 6),
          effectiveDate: formatIsoDate(r.effectiveDate),
          source: r.source || '',
          status: r.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'denomination':
      case 'denominations': {
        const list = await this.prisma.denomination.findMany({
          include: { currency: true },
          orderBy: [{ currencyId: 'asc' }, { value: 'desc' }],
        });
        rows = list.map((d) => ({
          id: d.id,
          currencyId: d.currencyId,
          currency: d.currency.code,
          value: toNumber(d.value, 2),
          label: d.label,
          type: d.denomType,
          status: d.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'bank':
      case 'banks': {
        const list = await this.prisma.bank.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((b) => ({
          id: b.id,
          code: b.code,
          name: b.name,
          swiftCode: b.swiftCode || '',
          country: b.country,
          contact: b.contactInfo || '',
          status: b.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'bankAccount':
      case 'bankAccounts': {
        const list = await this.prisma.bankAccount.findMany({
          include: { bank: true, currency: true, outlet: true, glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((a) => ({
          id: a.id,
          bankId: a.bankId,
          bankName: a.bank?.name || '',
          currencyId: a.currencyId,
          outletId: a.outletId,
          outlet: a.outlet?.name || '',
          glAccountId: a.glAccountId,
          glAccountCode: a.glAccount ? `${a.glAccount.code} - ${a.glAccount.name}` : '',
          accountNo: a.accountNo,
          name: a.name,
          currency: a.currency.code,
          branch: a.branchLocation || '',
          type: a.accountType,
          status: a.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'floatAccount':
      case 'floatAccounts': {
        const list = await this.prisma.floatAccount.findMany({
          include: { currency: true, assignedEmployee: true, glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((f) => ({
          id: f.id,
          cashierId: f.assignedEmployeeId,
          outletId: f.outletId,
          currencyId: f.currencyId,
          glAccountId: f.glAccountId,
          glAccountCode: f.glAccount ? `${f.glAccount.code} - ${f.glAccount.name}` : '',
          code: f.code,
          name: f.name,
          accountName: f.name,
          currency: f.currency.code,
          assignedCashier: f.assignedEmployee?.name || '',
          baseLimit: toNumber(f.baseLimit),
          currentBalance: toNumber(f.currentBalance),
          status: f.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'glAccounts':
      case 'glAccount': {
        const list = await this.prisma.glAccount.findMany({ orderBy: { code: 'asc' } });
        const balanceMap = new Map<number, { dr: number; cr: number }>();
        if (this.prisma.glJournalLine?.groupBy) {
          const grouped = await this.prisma.glJournalLine.groupBy({
            by: ['glAccountId'],
            where: {
              journalEntry: { status: { in: ['Posted', 'Reversed'] } },
            },
            _sum: { debitBase: true, creditBase: true },
          });
          for (const g of grouped) {
            balanceMap.set(g.glAccountId, {
              dr: toNumber(g._sum?.debitBase ?? 0),
              cr: toNumber(g._sum?.creditBase ?? 0),
            });
          }
        }
        rows = list.map((g) => {
          const sums = balanceMap.get(g.id) || { dr: 0, cr: 0 };
          const isCredit = String(g.normalBalance || 'Debit').toLowerCase() === 'credit';
          const netBalance = Number((isCredit ? sums.cr - sums.dr : sums.dr - sums.cr).toFixed(2));
          return {
            id: g.id,
            companyId: g.companyId,
            parentAccountId: g.parentAccountId,
            code: g.code,
            name: g.name,
            category: g.category,
            accountType: g.accountType || g.category,
            accountSubType: g.accountSubType || '',
            normalBalance: g.normalBalance || 'Debit',
            isHeader: Boolean(g.isHeader),
            isControlAccount: Boolean(g.isControlAccount),
            isCashBank: g.isCashBank,
            isBankAccount: Boolean(g.isBankAccount),
            isReimbursementAccount: Boolean(g.isReimbursementAccount),
            allowManualPosting: Boolean(g.allowManualPosting),
            allowNegativeBalance: Boolean(g.allowNegativeBalance),
            currencyCode: g.currencyCode || '',
            debitBalance: sums.dr,
            creditBalance: sums.cr,
            currentBalance: netBalance,
            status: g.isActive ? 'Active' : 'Inactive',
          };
        });
        break;
      }

      case 'vendor':
      case 'vendors': {
        const list = await this.prisma.vendor.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((v) => ({
          id: v.id,
          code: v.code,
          name: v.name,
          category: v.category,
          taxId: v.taxId || '',
          gstNo: v.taxId || '',
          contact: v.contactInfo || '',
          status: v.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'expenseCategory':
      case 'expenseCategories': {
        const list = await this.prisma.expenseCategory.findMany({
          where: query?.departmentId ? { departmentId: Number(query.departmentId) } : undefined,
          include: { department: true, glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((ec) => ({
          id: ec.id,
          departmentId: ec.departmentId,
          glAccountId: ec.glAccountId,
          code: ec.code,
          name: ec.name,
          glAccountCode: ec.glAccount.code,
          department: ec.department.name,
          status: ec.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'expenseType':
      case 'expenseTypes': {
        const list = await this.prisma.expenseType.findMany({
          include: { category: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((et) => ({
          id: et.id,
          categoryId: et.categoryId,
          code: et.code,
          name: et.name,
          taxApplicable: et.taxApplicable,
          requiresQuoteOver: toNumber(et.requiresQuoteOver),
          status: et.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'budget':
      case 'budgets': {
        const list = await this.prisma.budget.findMany({
          include: { department: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((b) => ({
          id: b.id,
          departmentId: b.departmentId,
          department: b.department.name,
          fiscalYear: b.fiscalYear,
          allocatedUSD: toNumber(b.allocatedAmount),
          monthlyLimitUSD: toNumber(b.monthlyLimit),
          consumedUSD: toNumber(b.consumedAmount),
          availableUSD: toNumber(b.availableAmount),
          status: b.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'cashAdvanceType':
      case 'cashAdvanceTypes': {
        const list = await this.prisma.cashAdvanceType.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((t) => ({
          id: t.id,
          code: t.code,
          name: t.name,
          description: t.description || '',
          defaultMaxLimitUSD: toNumber(t.defaultMaxLimit),
          status: t.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'paymentType':
      case 'paymentTypes': {
        const list = await this.prisma.paymentType.findMany({
          include: { glAccount: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((p) => ({
          id: p.id,
          glAccountId: p.glAccountId,
          code: p.code,
          name: p.name,
          autoFillFromProcess01: p.autoFillFromProcess01,
          glAccountCode: p.glAccount.code,
          status: p.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'paymentSubType':
      case 'paymentSubTypes': {
        const list = await this.prisma.paymentSubType.findMany({
          include: { currency: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((ps) => ({
          id: ps.id,
          paymentTypeId: ps.paymentTypeId,
          currencyId: ps.currencyId,
          code: ps.code,
          name: ps.name,
          currency: ps.currency.code,
          surchargePct: toNumber(ps.surchargePct, 2),
          terminalRequired: ps.terminalRequired,
          status: ps.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'paymentTerminal':
      case 'paymentTerminals': {
        const list = await this.prisma.paymentTerminal.findMany({
          where: scope.unrestricted ? undefined : { outletId: { in: scope.outletIds } },
          include: { outlet: true, bank: true },
          orderBy: { id: 'asc' },
        });
        rows = list.map((pt) => ({
          id: pt.id,
          outletId: pt.outletId,
          bankId: pt.bankId,
          code: pt.code,
          terminalName: pt.terminalName,
          serialNo: pt.serialNo,
          outlet: pt.outlet.name,
          bank: pt.bank.name,
          status: pt.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'approvalWorkflow':
      case 'approvalWorkflows': {
        const list = await this.prisma.approvalWorkflowMaster.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((w) => ({
          id: w.id,
          code: w.code,
          name: w.name,
          stages: w.stagesCount,
          appliesTo: w.appliesTo,
          threshold: w.thresholdLabel,
          status: w.isActive ? 'Active' : 'Inactive',
        }));
        break;
      }

      case 'userScreenAccess': {
        const [roles, totalScreens, userScreenAuths] = await Promise.all([
          this.prisma.role.findMany({
            include: { permissions: true, users: { select: { id: true } } },
            orderBy: { id: 'asc' },
          }),
          this.prisma.screen.count({ where: { isActive: true } }),
          this.prisma.userScreenAuthorization.findMany({
            where: { canAccess: true },
            select: { userId: true, screenId: true },
          }),
        ]);
        rows = roles.map((r) => {
          const roleUserIds = new Set(r.users.map((u) => u.id));
          const distinctScreens = new Set(
            userScreenAuths
              .filter((sa) => roleUserIds.has(sa.userId))
              .map((sa) => sa.screenId),
          );
          return {
            id: r.id,
            roleId: r.id,
            roleName: r.name,
            accessibleScreens: r.code === 'ADM' ? totalScreens : distinctScreens.size,
            hasApprovalRights: r.code === 'ADM' || r.permissions.some((p) => p.canApprove),
            canExportAudit: r.code === 'ADM' || r.permissions.some((p) => p.moduleKey === 'auditExport' && p.canUnblock),
            status: r.isActive ? 'Active' : 'Inactive',
          };
        });
        break;
      }

      case 'formMaster':
      case 'formMasters': {
        const list = await this.prisma.formMaster.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((f) => ({
          id: f.id,
          formId: f.formId,
          formName: f.formName,
          category: f.category,
          module: f.module,
          screenId: f.screenId || '',
          defaultPrefix: f.defaultPrefix,
          defaultNumDigits: f.defaultNumDigits,
          isTransactional: f.isTransactional,
          makerCheckerType: f.makerCheckerType,
          status: f.isActive ? 'Active' : 'Inactive',
          description: f.description || '',
        }));
        break;
      }

      case 'screenMaster':
      case 'screens': {
        const list = await this.prisma.screen.findMany({ orderBy: { id: 'asc' } });
        rows = list.map((s) => ({
          id: s.id,
          screenId: s.screenId,
          screenName: s.screenName,
          formId: s.formId,
          category: s.category,
          routeKey: s.routeKey,
          makerCheckerType: s.makerCheckerType,
          status: s.isActive ? 'Active' : 'Inactive',
          description: s.description || '',
        }));
        break;
      }

      default:
        throw new BadRequestException(`Unknown master data catalog "${catalog}".`);
    }

    if (search) {
      rows = rows.filter((item) =>
        Object.values(item).some((v) => String(v ?? '').toLowerCase().includes(search)),
      );
    }

    return rows;
  }

  async getMasterBundle(user: AuthenticatedUser) {
    const scope = await getEffectiveScope(this.prisma, user);
    const cacheKey = scope.unrestricted
      ? 'bundle:unrestricted'
      : `bundle:c:${[...scope.companyIds].sort((a, b) => a - b).join(',')}:b:${[...scope.branchIds].sort((a, b) => a - b).join(',')}:o:${[...scope.outletIds].sort((a, b) => a - b).join(',')}`;

    return (await masterBundleCache.getOrSet(cacheKey, 60_000, async () => {
      const catalogs = [
        'company',
        'branch',
        'outlet',
        'department',
        'segment',
        'location',
        'jobRole',
        'employee',
        'shift',
        'currency',
        'exchangeRate',
        'denomination',
        'bank',
        'bankAccount',
        'floatAccount',
        'glAccounts',
        'vendor',
        'expenseCategory',
        'expenseType',
        'budget',
        'cashAdvanceType',
        'paymentType',
        'paymentSubType',
        'paymentTerminal',
        'approvalWorkflow',
        'userScreenAccess',
        'formMaster',
        'screenMaster',
      ];

      // Batch catalog queries in safe chunks of 5 (prevents remote Neon Free Tier P1017 resets) reusing precomputed scope
      const entries: Array<readonly [string, Record<string, unknown>[]]> = [];
      const CHUNK_SIZE = 5;
      for (let i = 0; i < catalogs.length; i += CHUNK_SIZE) {
        const slice = catalogs.slice(i, i + CHUNK_SIZE);
        const chunkResults = await Promise.all(
          slice.map(async (key) => [key, await this.listCatalog(key, user, undefined, scope)] as const),
        );
        entries.push(...chunkResults);
      }
      return Object.fromEntries(entries);
    })) as Record<string, Record<string, unknown>[]>;
  }

  async createRecord(catalog: string, actor: AuthenticatedUser, payload: RawPayload) {
    const isActive = this.isActiveFromStatus(payload, true);
    const tableName = CATALOG_TABLE_NAMES[catalog];
    if (!tableName) {
      throw new BadRequestException(`Create not supported for catalog "${catalog}".`);
    }

    const auditStamp = { createUserId: actor.id, updateUserId: actor.id };

    const createdRecord = await this.prisma.$transaction(async (tx) => {
      let created: Record<string, unknown>;

      switch (catalog) {
        case 'company':
          created = await tx.company.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              registrationNo: this.str(payload.registrationNo) || null,
              taxId: this.str(payload.taxId) || null,
              country: this.str(payload.country, 'Maldives'),
              baseCurrencyCode: this.str(payload.baseCurrency, 'USD').toUpperCase(),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'branch':
          created = await tx.branch.create({
            data: {
              companyId: this.num(payload.companyId, 1),
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              city: this.str(payload.city, 'Male'),
              managerName: this.str(payload.manager) || null,
              contactNo: this.str(payload.contact) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'outlet': {
          const parsedOutletGlId =
            payload.glAccountId !== undefined && payload.glAccountId !== '' && payload.glAccountId !== null
              ? this.num(payload.glAccountId)
              : null;
          if (parsedOutletGlId) {
            const glRec = await tx.glAccount.findUnique({ where: { id: parsedOutletGlId } });
            if (!glRec) {
              throw new BadRequestException(`GL Account #${parsedOutletGlId} does not exist.`);
            }
            if (glRec.isHeader) {
              throw new BadRequestException(`GL Account "${glRec.code} - ${glRec.name}" is a header account. Please link a posting-level account.`);
            }
          }
          const rawOutletLocationType = this.str(payload.outletType);
          if (rawOutletLocationType && !['Local', 'Airport'].includes(rawOutletLocationType)) {
            throw new BadRequestException('Outlet Type must be either "Local" or "Airport".');
          }
          created = await tx.outlet.create({
            data: {
              branchId: this.num(payload.branchId, 1),
              glAccountId: parsedOutletGlId,
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              outletType: this.str(payload.type, 'Dine-in & GrabGo'),
              outletLocationType: rawOutletLocationType || null,
              posTerminals: this.num(payload.posTerminals, 1),
              cashiersCount: this.num(payload.cashiersCount, 2),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'department':
          created = await tx.department.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              headOfDepartment: this.str(payload.hod ?? payload.head) || null,
              budgetCode: this.str(payload.budgetCode) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'segment':
          created = await tx.segment.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              brandGroup: this.str(payload.brandGroup) || null,
              description: this.str(payload.description) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'location':
          created = await tx.location.create({
            data: {
              branchId: this.num(payload.branchId, 1),
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              address: this.str(payload.address) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'jobRole': {
          const code = this.str(payload.code).toUpperCase();
          const name = this.str(payload.name);
          if (!code || !name) {
            throw new BadRequestException('Job Role code and name are required.');
          }
          created = await tx.jobRole.create({
            data: {
              code,
              name,
              departmentId: payload.departmentId ? this.num(payload.departmentId) : null,
              description: this.str(payload.description) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'employee': {
          const parsedJobRoleId =
            payload.jobRoleId !== undefined && payload.jobRoleId !== '' && payload.jobRoleId !== null
              ? this.num(payload.jobRoleId)
              : null;
          let linkedJobRole: { id: number; name: string } | null = null;
          if (parsedJobRoleId) {
            linkedJobRole = await tx.jobRole.findUnique({ where: { id: parsedJobRoleId } });
            if (!linkedJobRole) {
              throw new BadRequestException(`Job Role #${parsedJobRoleId} does not exist.`);
            }
          }
          const parsedEmpGlId =
            payload.glAccountId !== undefined && payload.glAccountId !== '' && payload.glAccountId !== null
              ? this.num(payload.glAccountId)
              : null;
          if (parsedEmpGlId) {
            const glRec = await tx.glAccount.findUnique({ where: { id: parsedEmpGlId } });
            if (!glRec) {
              throw new BadRequestException(`GL Account #${parsedEmpGlId} does not exist.`);
            }
            if (glRec.isHeader) {
              throw new BadRequestException(`GL Account "${glRec.code} - ${glRec.name}" is a header account. Please link a posting-level account.`);
            }
          }
          const rawDesignation = this.str(payload.designation);
          created = await tx.employee.create({
            data: {
              empNo: this.str(payload.empNo).toUpperCase(),
              name: this.str(payload.name),
              jobRoleId: parsedJobRoleId,
              departmentId: this.num(payload.departmentId, 1),
              outletId: payload.outletId ? this.num(payload.outletId) : null,
              glAccountId: parsedEmpGlId,
              designation: rawDesignation || linkedJobRole?.name || 'Staff',
              email: this.str(payload.email ?? payload.contact) || null,
              phone: this.str(payload.phone) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'shift':
          created = await tx.shift.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              startTime: this.str(payload.startTime, '06:00 AM'),
              endTime: this.str(payload.endTime, '02:00 PM'),
              durationHours: this.num(payload.durationHours ?? payload.hours, 8),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'currency': {
          const isBaseFlag = this.bool(payload.isBase, false);
          if (isBaseFlag) {
            await tx.currency.updateMany({ data: { isBase: false, updateUserId: actor.id } });
          }
          created = await tx.currency.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              symbol: this.str(payload.symbol, '$'),
              rateToBase: toPrismaRate(isBaseFlag ? 1 : this.num(payload.rateToBase, 1)),
              localRate:
                payload.localRate !== undefined && payload.localRate !== '' && payload.localRate !== null
                  ? toPrismaRate(this.num(payload.localRate))
                  : null,
              decimalPlaces: this.num(payload.decimalPlaces, 2),
              isBase: isBaseFlag,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'exchangeRate': {
          const fromId = await this.resolveCurrencyId(payload.fromCurrency);
          const toId = await this.resolveCurrencyId(payload.toCurrency);
          created = await tx.exchangeRate.create({
            data: {
              fromCurrencyId: fromId,
              toCurrencyId: toId,
              rate: toPrismaRate(this.num(payload.rate, 1)),
              effectiveDate: parseDateOnly(this.str(payload.effectiveDate) || undefined),
              source: this.str(payload.source) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'denomination': {
          const currencyId = await this.resolveCurrencyId(payload.currencyId || payload.currency);
          created = await tx.denomination.create({
            data: {
              currencyId,
              value: toPrismaDecimal(this.num(payload.value, 1)),
              label: this.str(payload.label),
              denomType: this.str(payload.type, 'Bill'),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'bank':
          created = await tx.bank.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              swiftCode: this.str(payload.swiftCode) || null,
              country: this.str(payload.country, 'Maldives'),
              contactInfo: this.str(payload.contact) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'bankAccount': {
          const currencyId = await this.resolveCurrencyId(payload.currencyId || payload.currency);
          const parsedBankOutletId =
            payload.outletId !== undefined && payload.outletId !== '' && payload.outletId !== null
              ? this.num(payload.outletId)
              : null;
          created = await tx.bankAccount.create({
            data: {
              bankId: this.num(payload.bankId, 1),
              currencyId,
              outletId: parsedBankOutletId,
              glAccountId: payload.glAccountId ? this.num(payload.glAccountId) : null,
              accountNo: this.str(payload.accountNo),
              name: this.str(payload.name),
              branchLocation: this.str(payload.branch) || null,
              accountType: this.str(payload.type, 'Current'),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'floatAccount': {
          const currencyId = await this.resolveCurrencyId(payload.currencyId || payload.currency);
          created = await tx.floatAccount.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              currencyId,
              assignedEmployeeId: payload.cashierId ? this.num(payload.cashierId) : null,
              outletId: payload.outletId ? this.num(payload.outletId) : null,
              glAccountId: payload.glAccountId ? this.num(payload.glAccountId) : null,
              baseLimit: toPrismaDecimal(this.num(payload.baseLimit, 0)),
              currentBalance: toPrismaDecimal(this.num(payload.currentBalance, 0)),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'glAccounts':
          created = await tx.glAccount.create({
            data: {
              code: this.str(payload.code),
              name: this.str(payload.name),
              category: this.str(payload.category, 'Asset'),
              normalBalance: this.str(payload.normalBalance, 'Debit'),
              isCashBank: this.bool(payload.isCashBank, false),
              isReimbursementAccount: this.bool(payload.isReimbursementAccount, false),
              allowNegativeBalance: this.bool(payload.allowNegativeBalance, false),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'vendor':
          created = await tx.vendor.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              category: this.str(payload.category, 'General'),
              taxId: this.str(payload.gstNo ?? payload.taxId) || null,
              contactInfo: this.str(payload.contact) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'expenseCategory': {
          const gl = payload.glAccountId
            ? { id: this.num(payload.glAccountId) }
            : await tx.glAccount.findFirst({ where: { code: this.str(payload.glAccountCode) } });
          created = await tx.expenseCategory.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              departmentId: this.num(payload.departmentId, 1),
              glAccountId: gl?.id || 1,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'expenseType':
          created = await tx.expenseType.create({
            data: {
              categoryId: this.num(payload.categoryId, 1),
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              taxApplicable: this.bool(payload.taxApplicable, true),
              requiresQuoteOver: toPrismaDecimal(this.num(payload.requiresQuoteOver, 100)),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'budget': {
          let deptId = payload.departmentId ? this.num(payload.departmentId) : 0;
          if (!deptId && payload.department) {
            const dept = await tx.department.findFirst({
              where: { name: { equals: this.str(payload.department), mode: 'insensitive' } },
            });
            deptId = dept?.id || 1;
          }
          const allocated = this.num(payload.allocatedUSD, 0);
          const consumed = this.num(payload.consumedUSD, 0);
          const monthlyLimit = this.num(payload.monthlyLimitUSD, allocated / 12);
          const available =
            payload.availableUSD !== undefined
              ? this.num(payload.availableUSD)
              : Math.max(0, monthlyLimit - consumed);
          created = await tx.budget.create({
            data: {
              departmentId: deptId || 1,
              fiscalYear: this.str(payload.fiscalYear, '2026'),
              allocatedAmount: toPrismaDecimal(allocated),
              monthlyLimit: toPrismaDecimal(monthlyLimit),
              consumedAmount: toPrismaDecimal(consumed),
              availableAmount: toPrismaDecimal(available),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'cashAdvanceType':
          created = await tx.cashAdvanceType.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              description: this.str(payload.description) || null,
              defaultMaxLimit: toPrismaDecimal(this.num(payload.defaultMaxLimitUSD, 500)),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'paymentType': {
          const gl = payload.glAccountId
            ? { id: this.num(payload.glAccountId) }
            : await tx.glAccount.findFirst({ where: { code: this.str(payload.glAccountCode) } });
          created = await tx.paymentType.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              autoFillFromProcess01: this.bool(payload.autoFillFromProcess01, false),
              glAccountId: gl?.id || 1,
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'paymentSubType': {
          const currencyId = await this.resolveCurrencyId(payload.currencyId || payload.currency);
          created = await tx.paymentSubType.create({
            data: {
              paymentTypeId: this.num(payload.paymentTypeId, 1),
              currencyId,
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              surchargePct: toPrismaDecimal(this.num(payload.surchargePct, 0), 2),
              terminalRequired: this.bool(payload.terminalRequired, false),
              isActive,
              ...auditStamp,
            },
          });
          break;
        }
        case 'paymentTerminal':
          created = await tx.paymentTerminal.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              terminalName: this.str(payload.terminalName),
              serialNo: this.str(payload.serialNo),
              outletId: this.num(payload.outletId, 1),
              bankId: this.num(payload.bankId, 1),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'approvalWorkflow':
          created = await tx.approvalWorkflowMaster.create({
            data: {
              code: this.str(payload.code).toUpperCase(),
              name: this.str(payload.name),
              stagesCount: this.num(payload.stages, 3),
              appliesTo: this.str(payload.appliesTo),
              thresholdLabel: this.str(payload.threshold, '$0.00'),
              thresholdValue: toPrismaDecimal(
                Number(String(payload.threshold || '0').replace(/[^0-9.]/g, '')) || 0,
              ),
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'formMaster':
          created = await tx.formMaster.create({
            data: {
              formId: this.str(payload.formId).toUpperCase(),
              formName: this.str(payload.formName),
              category: this.str(payload.category, 'Operations'),
              module: this.str(payload.module, 'General'),
              screenId: this.str(payload.screenId) || null,
              defaultPrefix: this.str(payload.defaultPrefix, 'DOC-').toUpperCase(),
              defaultNumDigits: this.num(payload.defaultNumDigits, 4),
              isTransactional: this.bool(payload.isTransactional, true),
              makerCheckerType: this.str(payload.makerCheckerType, 'Standard'),
              description: this.str(payload.description) || null,
              isActive,
              ...auditStamp,
            },
          });
          break;
        case 'screenMaster': {
          const screenId = this.str(payload.screenId).toUpperCase();
          const screenName = this.str(payload.screenName);
          if (!screenId || !screenName) {
            throw new BadRequestException('Screen ID and Screen Name are required.');
          }
          const formId = (this.str(payload.formId) || screenId.replace(/^SCR-/, 'FRM-')).toUpperCase();
          const existingForm = await tx.formMaster.findUnique({ where: { formId } });
          if (!existingForm) {
            await tx.formMaster.create({
              data: {
                formId,
                formName: screenName,
                category: this.str(payload.category, 'Operations'),
                module: this.str(payload.category, 'Operations'),
                screenId,
                routeKey: this.str(payload.routeKey, 'dashboard'),
                defaultPrefix: `${formId.replace(/^FRM-/, '').slice(0, 6)}-`,
                defaultNumDigits: 4,
                isTransactional: true,
                makerCheckerType: this.str(payload.makerCheckerType, 'Standard'),
                description: this.str(payload.description) || null,
                isActive,
                ...auditStamp,
              },
            });
          }
          created = await tx.screen.create({
            data: {
              screenId,
              screenName,
              formId,
              category: this.str(payload.category, 'Operations'),
              routeKey: this.str(payload.routeKey, 'dashboard'),
              makerCheckerType: this.str(payload.makerCheckerType, 'Standard'),
              description: this.str(payload.description) || null,
              isActive,
              ...auditStamp,
            },
          });
          // Automatically seed fail-closed authorization rows for all existing users (ADM = Full Access, non-ADM = No Access)
          if (
            typeof tx.user?.findMany === 'function' &&
            typeof tx.userScreenAuthorization?.createMany === 'function'
          ) {
            const allUsers = await tx.user.findMany({
              select: { id: true, role: { select: { code: true } } },
            });
            if (allUsers.length > 0) {
              await tx.userScreenAuthorization.createMany({
                data: allUsers.map((u) => {
                  const isAdmin = u.role?.code === 'ADM';
                  return {
                    userId: u.id,
                    screenId: Number(created.id),
                    authLevel: isAdmin ? 0 : 6,
                    canAccess: isAdmin,
                    canCreate: isAdmin,
                    canEdit: isAdmin,
                    canApprove: isAdmin,
                    canExport: isAdmin,
                    ...auditStamp,
                  };
                }),
                skipDuplicates: true,
              });
            }
          }
          break;
        }
        default:
          throw new BadRequestException(`Create not supported for catalog "${catalog}".`);
      }

      const createdId = Number(created.id);
      if (this.changeLogService) {
        await this.changeLogService.logCreate({
          tableName,
          recordId: createdId,
          newValues: created,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: `master_${catalog}`,
        entityId: createdId,
        action: 'CREATE',
        step: `Created ${catalog} record #${createdId}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      // Trigger SAP B1 Approval Procedure if an active Approval Template governs this Master Data catalog
      if (this.approvalsService) {
        const defaultCompanyId = actor.companyIds?.[0] || 1;
        const recordCode =
          this.str((created as Record<string, unknown>).code) ||
          this.str((created as Record<string, unknown>).empNo) ||
          this.str((created as Record<string, unknown>).screenId) ||
          this.str((created as Record<string, unknown>).formId) ||
          `${catalog.toUpperCase()}-${createdId}`;
        const recordLabel =
          this.str((created as Record<string, unknown>).name) ||
          this.str((created as Record<string, unknown>).screenName) ||
          this.str((created as Record<string, unknown>).formName) ||
          recordCode;
        await this.approvalsService.initiateApproval({
          entityType: `master_data:${catalog}`,
          documentKey: `master:${catalog}`,
          entityId: createdId,
          docNo: recordCode,
          title: `${tableName}: ${recordLabel}`,
          companyId: Number(payload.companyId) || defaultCompanyId,
          branchId: payload.branchId ? Number(payload.branchId) : null,
          outletId: payload.outletId ? Number(payload.outletId) : null,
          submittedById: actor.id,
          amountBase: Number(payload.allocatedUSD ?? payload.baseLimit ?? payload.defaultMaxLimitUSD ?? 0) || 0,
          baseCurrencyCode: 'USD',
          isUpdate: false,
          tx,
        });
      }

      return created;
    });

    this.invalidateCachesForCatalog(catalog);
    const createdId = Number(createdRecord.id);
    const list = await this.listCatalog(catalog, actor);
    return list.find((r) => Number(r.id) === createdId) || { id: createdId };
  }

  async updateRecord(
    catalog: string,
    id: number,
    actor: AuthenticatedUser,
    payload: RawPayload,
  ) {
    const tableName = CATALOG_TABLE_NAMES[catalog];
    if (!tableName) {
      throw new BadRequestException(`Update not supported for catalog "${catalog}".`);
    }

    const updateStamp = { updateUserId: actor.id };

    await this.prisma.$transaction(async (tx) => {
      const delegate = this.getCatalogDelegate(tx, catalog);
      if (!delegate) {
        throw new BadRequestException(`Update not supported for catalog "${catalog}".`);
      }
      const oldRecord = await delegate.findUnique({ where: { id } });
      if (!oldRecord) {
        throw new NotFoundException(`${tableName} record #${id} not found.`);
      }

      const isActive =
        payload.isActive !== undefined || payload.status !== undefined
          ? this.isActiveFromStatus(payload, Boolean(oldRecord.isActive))
          : Boolean(oldRecord.isActive);

      if (!isActive && Boolean(oldRecord.isActive)) {
        if (catalog === 'currency' && oldRecord.isBase) {
          throw new BadRequestException(
            'Cannot deactivate the active System Primary Base Currency. Switch the base currency first.',
          );
        }
        if (catalog === 'floatAccount' && toNumber(oldRecord.currentBalance as string) > 0) {
          throw new BadRequestException(
            'Cannot deactivate a Float Account with a positive remaining balance.',
          );
        }
      }

      let updatedRecord: Record<string, unknown>;

      switch (catalog) {
        case 'company':
          updatedRecord = await tx.company.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.registrationNo !== undefined
                ? { registrationNo: this.str(payload.registrationNo) || null }
                : {}),
              ...(payload.taxId !== undefined ? { taxId: this.str(payload.taxId) || null } : {}),
              ...(payload.country !== undefined ? { country: this.str(payload.country) } : {}),
              ...(payload.baseCurrency !== undefined
                ? { baseCurrencyCode: this.str(payload.baseCurrency).toUpperCase() }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'branch':
          updatedRecord = await tx.branch.update({
            where: { id },
            data: {
              ...(payload.companyId !== undefined ? { companyId: this.num(payload.companyId) } : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.city !== undefined ? { city: this.str(payload.city) } : {}),
              ...(payload.manager !== undefined ? { managerName: this.str(payload.manager) } : {}),
              ...(payload.contact !== undefined ? { contactNo: this.str(payload.contact) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'outlet': {
          let nextOutletGlId: number | null | undefined;
          if (payload.glAccountId !== undefined) {
            nextOutletGlId =
              payload.glAccountId !== '' && payload.glAccountId !== null ? this.num(payload.glAccountId) : null;
            if (nextOutletGlId) {
              const glRec = await tx.glAccount.findUnique({ where: { id: nextOutletGlId } });
              if (!glRec) {
                throw new BadRequestException(`GL Account #${nextOutletGlId} does not exist.`);
              }
              if (glRec.isHeader) {
                throw new BadRequestException(`GL Account "${glRec.code} - ${glRec.name}" is a header account. Please link a posting-level account.`);
              }
            }
          }
          let nextOutletLocationType: string | null | undefined;
          if (payload.outletType !== undefined) {
            const rawOutletLocationType = this.str(payload.outletType);
            if (rawOutletLocationType && !['Local', 'Airport'].includes(rawOutletLocationType)) {
              throw new BadRequestException('Outlet Type must be either "Local" or "Airport".');
            }
            nextOutletLocationType = rawOutletLocationType || null;
          }
          updatedRecord = await tx.outlet.update({
            where: { id },
            data: {
              ...(payload.branchId !== undefined ? { branchId: this.num(payload.branchId) } : {}),
              ...(nextOutletGlId !== undefined ? { glAccountId: nextOutletGlId } : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.type !== undefined ? { outletType: this.str(payload.type) } : {}),
              ...(nextOutletLocationType !== undefined ? { outletLocationType: nextOutletLocationType } : {}),
              ...(payload.posTerminals !== undefined
                ? { posTerminals: this.num(payload.posTerminals) }
                : {}),
              ...(payload.cashiersCount !== undefined
                ? { cashiersCount: this.num(payload.cashiersCount) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'department': {
          const oldHead = String((oldRecord as { headOfDepartment?: string | null }).headOfDepartment || '');
          let nextHead: string | undefined;
          if (payload.hod !== undefined && payload.head !== undefined) {
            const hodStr = this.str(payload.hod);
            const headStr = this.str(payload.head);
            nextHead = hodStr !== oldHead ? hodStr : headStr;
          } else if (payload.hod !== undefined) {
            nextHead = this.str(payload.hod);
          } else if (payload.head !== undefined) {
            nextHead = this.str(payload.head);
          }
          updatedRecord = await tx.department.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(nextHead !== undefined ? { headOfDepartment: nextHead || null } : {}),
              ...(payload.budgetCode !== undefined
                ? { budgetCode: this.str(payload.budgetCode) || null }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'segment':
          updatedRecord = await tx.segment.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.brandGroup !== undefined
                ? { brandGroup: this.str(payload.brandGroup) || null }
                : {}),
              ...(payload.description !== undefined
                ? { description: this.str(payload.description) || null }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'location':
          updatedRecord = await tx.location.update({
            where: { id },
            data: {
              ...(payload.branchId !== undefined ? { branchId: this.num(payload.branchId) } : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.address !== undefined ? { address: this.str(payload.address) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'jobRole':
          updatedRecord = await tx.jobRole.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.departmentId !== undefined
                ? { departmentId: payload.departmentId ? this.num(payload.departmentId) : null }
                : {}),
              ...(payload.description !== undefined
                ? { description: this.str(payload.description) || null }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'employee': {
          let nextJobRoleId: number | null | undefined;
          let linkedJobRole: { id: number; name: string } | null = null;
          if (payload.jobRoleId !== undefined) {
            nextJobRoleId =
              payload.jobRoleId !== '' && payload.jobRoleId !== null ? this.num(payload.jobRoleId) : null;
            if (nextJobRoleId) {
              linkedJobRole = await tx.jobRole.findUnique({ where: { id: nextJobRoleId } });
              if (!linkedJobRole) {
                throw new BadRequestException(`Job Role #${nextJobRoleId} does not exist.`);
              }
            }
          }
          const oldEmp = oldRecord as { jobRoleId?: number | null; designation?: string };
          const explicitDesignation = payload.designation !== undefined ? this.str(payload.designation) : undefined;
          const jobRoleChanged = nextJobRoleId !== undefined && nextJobRoleId !== (oldEmp.jobRoleId ?? null);
          const resolvedDesignation =
            explicitDesignation !== undefined && explicitDesignation !== ''
              ? jobRoleChanged && linkedJobRole && explicitDesignation === (oldEmp.designation || '')
                ? linkedJobRole.name
                : explicitDesignation
              : linkedJobRole
                ? linkedJobRole.name
                : undefined;

          let nextEmpGlId: number | null | undefined;
          if (payload.glAccountId !== undefined) {
            nextEmpGlId =
              payload.glAccountId !== '' && payload.glAccountId !== null ? this.num(payload.glAccountId) : null;
            if (nextEmpGlId) {
              const glRec = await tx.glAccount.findUnique({ where: { id: nextEmpGlId } });
              if (!glRec) {
                throw new BadRequestException(`GL Account #${nextEmpGlId} does not exist.`);
              }
              if (glRec.isHeader) {
                throw new BadRequestException(`GL Account "${glRec.code} - ${glRec.name}" is a header account. Please link a posting-level account.`);
              }
            }
          }

          updatedRecord = await tx.employee.update({
            where: { id },
            data: {
              ...(payload.empNo !== undefined ? { empNo: this.str(payload.empNo).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(nextJobRoleId !== undefined ? { jobRoleId: nextJobRoleId } : {}),
              ...(payload.departmentId !== undefined
                ? { departmentId: this.num(payload.departmentId) }
                : {}),
              ...(payload.outletId !== undefined
                ? { outletId: payload.outletId ? this.num(payload.outletId) : null }
                : {}),
              ...(nextEmpGlId !== undefined ? { glAccountId: nextEmpGlId } : {}),
              ...(resolvedDesignation !== undefined ? { designation: resolvedDesignation } : {}),
              ...(payload.email !== undefined
                ? { email: this.str(payload.email) || null }
                : payload.contact !== undefined
                  ? { email: this.str(payload.contact) || null }
                  : {}),
              ...(payload.phone !== undefined ? { phone: this.str(payload.phone) || null } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'shift': {
          const oldHours = Number((oldRecord as { durationHours?: number }).durationHours ?? 8);
          let nextHours: number | undefined;
          if (payload.durationHours !== undefined && payload.hours !== undefined) {
            const dh = this.num(payload.durationHours, oldHours);
            const h = this.num(payload.hours, oldHours);
            nextHours = dh !== oldHours ? dh : h;
          } else if (payload.durationHours !== undefined) {
            nextHours = this.num(payload.durationHours, oldHours);
          } else if (payload.hours !== undefined) {
            nextHours = this.num(payload.hours, oldHours);
          }
          updatedRecord = await tx.shift.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.startTime !== undefined ? { startTime: this.str(payload.startTime) } : {}),
              ...(payload.endTime !== undefined ? { endTime: this.str(payload.endTime) } : {}),
              ...(nextHours !== undefined ? { durationHours: nextHours } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'currency': {
          const promoteBase = payload.isBase !== undefined ? this.bool(payload.isBase) : undefined;
          if (promoteBase === true && !oldRecord.isBase) {
            await tx.currency.updateMany({
              where: { id: { not: id } },
              data: { isBase: false, updateUserId: actor.id },
            });
          }
          updatedRecord = await tx.currency.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.symbol !== undefined ? { symbol: this.str(payload.symbol) } : {}),
              ...(payload.rateToBase !== undefined
                ? { rateToBase: toPrismaRate(promoteBase ? 1 : this.num(payload.rateToBase, 1)) }
                : promoteBase === true
                  ? { rateToBase: toPrismaRate(1) }
                  : {}),
              ...(payload.localRate !== undefined
                ? {
                  localRate:
                    payload.localRate === '' || payload.localRate === null
                      ? null
                      : toPrismaRate(this.num(payload.localRate)),
                }
                : {}),
              ...(payload.decimalPlaces !== undefined
                ? { decimalPlaces: this.num(payload.decimalPlaces) }
                : {}),
              ...(promoteBase !== undefined ? { isBase: promoteBase } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'exchangeRate': {
          const data: Record<string, unknown> = { isActive, ...updateStamp };
          if (payload.fromCurrency !== undefined) {
            data.fromCurrencyId = await this.resolveCurrencyId(payload.fromCurrency);
          }
          if (payload.toCurrency !== undefined) {
            data.toCurrencyId = await this.resolveCurrencyId(payload.toCurrency);
          }
          if (payload.rate !== undefined) data.rate = toPrismaRate(this.num(payload.rate, 1));
          if (payload.effectiveDate !== undefined) {
            data.effectiveDate = parseDateOnly(this.str(payload.effectiveDate));
          }
          if (payload.source !== undefined) data.source = this.str(payload.source);
          updatedRecord = await tx.exchangeRate.update({ where: { id }, data });
          break;
        }
        case 'denomination': {
          const denomCurrencyId =
            payload.currencyId !== undefined || payload.currency !== undefined
              ? await this.resolveCurrencyId(payload.currencyId || payload.currency)
              : undefined;
          updatedRecord = await tx.denomination.update({
            where: { id },
            data: {
              ...(denomCurrencyId !== undefined ? { currencyId: denomCurrencyId } : {}),
              ...(payload.value !== undefined ? { value: toPrismaDecimal(this.num(payload.value, 1)) } : {}),
              ...(payload.label !== undefined ? { label: this.str(payload.label) } : {}),
              ...(payload.type !== undefined ? { denomType: this.str(payload.type) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'bank':
          updatedRecord = await tx.bank.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.swiftCode !== undefined ? { swiftCode: this.str(payload.swiftCode) } : {}),
              ...(payload.country !== undefined ? { country: this.str(payload.country) } : {}),
              ...(payload.contact !== undefined ? { contactInfo: this.str(payload.contact) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'bankAccount': {
          const bankAccCurrencyId =
            payload.currencyId !== undefined || payload.currency !== undefined
              ? await this.resolveCurrencyId(payload.currencyId || payload.currency)
              : undefined;
          updatedRecord = await tx.bankAccount.update({
            where: { id },
            data: {
              ...(payload.bankId !== undefined ? { bankId: this.num(payload.bankId) } : {}),
              ...(bankAccCurrencyId !== undefined ? { currencyId: bankAccCurrencyId } : {}),
              ...(payload.outletId !== undefined
                ? {
                  outletId:
                    payload.outletId === '' || payload.outletId === null
                      ? null
                      : this.num(payload.outletId),
                }
                : {}),
              ...(payload.glAccountId !== undefined
                ? {
                  glAccountId:
                    payload.glAccountId === '' || payload.glAccountId === null
                      ? null
                      : this.num(payload.glAccountId),
                }
                : {}),
              ...(payload.accountNo !== undefined ? { accountNo: this.str(payload.accountNo) } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.branch !== undefined ? { branchLocation: this.str(payload.branch) } : {}),
              ...(payload.type !== undefined ? { accountType: this.str(payload.type) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'floatAccount': {
          const nextBaseLimit =
            payload.baseLimit !== undefined ? this.num(payload.baseLimit, -1) : undefined;
          if (nextBaseLimit !== undefined && nextBaseLimit < 0) {
            throw new BadRequestException('Float base limit cannot be negative.');
          }
          const floatCurrencyId =
            payload.currencyId !== undefined || payload.currency !== undefined
              ? await this.resolveCurrencyId(payload.currencyId || payload.currency)
              : undefined;
          // Financial integrity: currentBalance must only change through verified vouchers/transactions
          updatedRecord = await tx.floatAccount.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(floatCurrencyId !== undefined ? { currencyId: floatCurrencyId } : {}),
              ...(payload.cashierId !== undefined
                ? {
                  assignedEmployeeId:
                    payload.cashierId === '' || payload.cashierId === null
                      ? null
                      : this.num(payload.cashierId),
                }
                : {}),
              ...(payload.outletId !== undefined
                ? {
                  outletId:
                    payload.outletId === '' || payload.outletId === null
                      ? null
                      : this.num(payload.outletId),
                }
                : {}),
              ...(payload.glAccountId !== undefined
                ? {
                  glAccountId:
                    payload.glAccountId === '' || payload.glAccountId === null
                      ? null
                      : this.num(payload.glAccountId),
                }
                : {}),
              ...(nextBaseLimit !== undefined
                ? { baseLimit: toPrismaDecimal(nextBaseLimit) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'glAccounts':
          updatedRecord = await tx.glAccount.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code) } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.category !== undefined ? { category: this.str(payload.category) } : {}),
              ...(payload.normalBalance !== undefined
                ? { normalBalance: this.str(payload.normalBalance) }
                : {}),
              ...(payload.isCashBank !== undefined
                ? { isCashBank: this.bool(payload.isCashBank) }
                : {}),
              ...(payload.isReimbursementAccount !== undefined
                ? { isReimbursementAccount: this.bool(payload.isReimbursementAccount) }
                : {}),
              ...(payload.allowNegativeBalance !== undefined
                ? { allowNegativeBalance: this.bool(payload.allowNegativeBalance) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'vendor': {
          const oldTax = String((oldRecord as { taxId?: string | null }).taxId || '');
          let nextTax: string | undefined;
          if (payload.gstNo !== undefined && payload.taxId !== undefined) {
            const gstStr = this.str(payload.gstNo);
            const taxStr = this.str(payload.taxId);
            nextTax = gstStr !== oldTax ? gstStr : taxStr;
          } else if (payload.gstNo !== undefined) {
            nextTax = this.str(payload.gstNo);
          } else if (payload.taxId !== undefined) {
            nextTax = this.str(payload.taxId);
          }
          updatedRecord = await tx.vendor.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.category !== undefined ? { category: this.str(payload.category) } : {}),
              ...(nextTax !== undefined ? { taxId: nextTax || null } : {}),
              ...(payload.contact !== undefined ? { contactInfo: this.str(payload.contact) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'expenseCategory':
          updatedRecord = await tx.expenseCategory.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.departmentId !== undefined
                ? { departmentId: this.num(payload.departmentId) }
                : {}),
              ...(payload.glAccountId !== undefined
                ? { glAccountId: this.num(payload.glAccountId) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'expenseType':
          updatedRecord = await tx.expenseType.update({
            where: { id },
            data: {
              ...(payload.categoryId !== undefined
                ? { categoryId: this.num(payload.categoryId) }
                : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.taxApplicable !== undefined
                ? { taxApplicable: this.bool(payload.taxApplicable) }
                : {}),
              ...(payload.requiresQuoteOver !== undefined
                ? { requiresQuoteOver: toPrismaDecimal(this.num(payload.requiresQuoteOver, 100)) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'budget': {
          const oldBudget = oldRecord as { allocatedAmount?: unknown; consumedAmount?: unknown; monthlyLimit?: unknown };
          const nextAllocated =
            payload.allocatedUSD !== undefined
              ? this.num(payload.allocatedUSD, -1)
              : toNumber(oldBudget.allocatedAmount as string);
          const nextMonthly =
            payload.monthlyLimitUSD !== undefined
              ? this.num(payload.monthlyLimitUSD, -1)
              : toNumber(oldBudget.monthlyLimit as string);
          if (nextAllocated < 0 || nextMonthly < 0) {
            throw new BadRequestException('Budget allocated amount and monthly limit cannot be negative.');
          }
          // Preserve authoritative consumedAmount; recompute availableAmount server-side
          const currentConsumed = toNumber(oldBudget.consumedAmount as string);
          const recomputedAvailable = Math.max(0, nextMonthly - currentConsumed);
          updatedRecord = await tx.budget.update({
            where: { id },
            data: {
              ...(payload.departmentId !== undefined
                ? { departmentId: this.num(payload.departmentId) }
                : {}),
              ...(payload.fiscalYear !== undefined ? { fiscalYear: this.str(payload.fiscalYear) } : {}),
              ...(payload.allocatedUSD !== undefined
                ? { allocatedAmount: toPrismaDecimal(nextAllocated) }
                : {}),
              ...(payload.monthlyLimitUSD !== undefined
                ? { monthlyLimit: toPrismaDecimal(nextMonthly), availableAmount: toPrismaDecimal(recomputedAvailable) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'cashAdvanceType':
          updatedRecord = await tx.cashAdvanceType.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.description !== undefined
                ? { description: this.str(payload.description) }
                : {}),
              ...(payload.defaultMaxLimitUSD !== undefined
                ? { defaultMaxLimit: toPrismaDecimal(this.num(payload.defaultMaxLimitUSD, 500)) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'paymentType': {
          let nextGlAccountId: number | undefined;
          if (payload.glAccountId !== undefined && payload.glAccountId !== '') {
            nextGlAccountId = this.num(payload.glAccountId);
          } else if (payload.glAccountCode !== undefined && this.str(payload.glAccountCode)) {
            const gl = await tx.glAccount.findFirst({ where: { code: this.str(payload.glAccountCode) } });
            if (gl) nextGlAccountId = gl.id;
          }
          updatedRecord = await tx.paymentType.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.autoFillFromProcess01 !== undefined
                ? { autoFillFromProcess01: this.bool(payload.autoFillFromProcess01) }
                : {}),
              ...(nextGlAccountId !== undefined ? { glAccountId: nextGlAccountId } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'paymentSubType': {
          const pstCurrencyId =
            payload.currencyId !== undefined || payload.currency !== undefined
              ? await this.resolveCurrencyId(payload.currencyId || payload.currency)
              : undefined;
          updatedRecord = await tx.paymentSubType.update({
            where: { id },
            data: {
              ...(payload.paymentTypeId !== undefined
                ? { paymentTypeId: this.num(payload.paymentTypeId) }
                : {}),
              ...(pstCurrencyId !== undefined ? { currencyId: pstCurrencyId } : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.surchargePct !== undefined
                ? { surchargePct: toPrismaDecimal(this.num(payload.surchargePct, 0), 2) }
                : {}),
              ...(payload.terminalRequired !== undefined
                ? { terminalRequired: this.bool(payload.terminalRequired) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        case 'paymentTerminal':
          updatedRecord = await tx.paymentTerminal.update({
            where: { id },
            data: {
              ...(payload.outletId !== undefined ? { outletId: this.num(payload.outletId) } : {}),
              ...(payload.bankId !== undefined ? { bankId: this.num(payload.bankId) } : {}),
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.terminalName !== undefined
                ? { terminalName: this.str(payload.terminalName) }
                : {}),
              ...(payload.serialNo !== undefined ? { serialNo: this.str(payload.serialNo) } : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'approvalWorkflow':
          updatedRecord = await tx.approvalWorkflowMaster.update({
            where: { id },
            data: {
              ...(payload.code !== undefined ? { code: this.str(payload.code).toUpperCase() } : {}),
              ...(payload.name !== undefined ? { name: this.str(payload.name) } : {}),
              ...(payload.stages !== undefined ? { stagesCount: this.num(payload.stages) } : {}),
              ...(payload.appliesTo !== undefined ? { appliesTo: this.str(payload.appliesTo) } : {}),
              ...(payload.threshold !== undefined
                ? {
                  thresholdLabel: this.str(payload.threshold),
                  thresholdValue: toPrismaDecimal(
                    Number(String(payload.threshold || '0').replace(/[^0-9.]/g, '')) || 0,
                  ),
                }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'formMaster':
          updatedRecord = await tx.formMaster.update({
            where: { id },
            data: {
              ...(payload.formName !== undefined ? { formName: this.str(payload.formName) } : {}),
              ...(payload.category !== undefined ? { category: this.str(payload.category) } : {}),
              ...(payload.module !== undefined ? { module: this.str(payload.module) } : {}),
              ...(payload.screenId !== undefined
                ? { screenId: this.str(payload.screenId) || null }
                : {}),
              ...(payload.defaultPrefix !== undefined
                ? { defaultPrefix: this.str(payload.defaultPrefix).toUpperCase() }
                : {}),
              ...(payload.defaultNumDigits !== undefined
                ? { defaultNumDigits: this.num(payload.defaultNumDigits) }
                : {}),
              ...(payload.isTransactional !== undefined
                ? { isTransactional: this.bool(payload.isTransactional) }
                : {}),
              ...(payload.makerCheckerType !== undefined
                ? { makerCheckerType: this.str(payload.makerCheckerType) }
                : {}),
              ...(payload.description !== undefined
                ? { description: this.str(payload.description) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        case 'screenMaster': {
          let nextFormId: string | undefined;
          if (payload.formId !== undefined && this.str(payload.formId)) {
            const candidateFormId = this.str(payload.formId).toUpperCase();
            const formExists = await tx.formMaster.findUnique({ where: { formId: candidateFormId } });
            if (formExists) nextFormId = candidateFormId;
          }
          updatedRecord = await tx.screen.update({
            where: { id },
            data: {
              ...(payload.screenName !== undefined ? { screenName: this.str(payload.screenName) } : {}),
              ...(nextFormId !== undefined ? { formId: nextFormId } : {}),
              ...(payload.category !== undefined ? { category: this.str(payload.category) } : {}),
              ...(payload.routeKey !== undefined ? { routeKey: this.str(payload.routeKey) } : {}),
              ...(payload.makerCheckerType !== undefined
                ? { makerCheckerType: this.str(payload.makerCheckerType) }
                : {}),
              ...(payload.description !== undefined
                ? { description: this.str(payload.description) }
                : {}),
              isActive,
              ...updateStamp,
            },
          });
          break;
        }
        default:
          throw new BadRequestException(`Update not supported for catalog "${catalog}".`);
      }

      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName,
          recordId: id,
          oldValues: oldRecord,
          newValues: updatedRecord,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: `master_${catalog}`,
        entityId: id,
        action: 'UPDATE',
        step: `Updated ${catalog} record #${id}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });

      // Trigger SAP B1 Approval Procedure on Master Data update when template enables "Active When Updating Documents"
      if (this.approvalsService) {
        const defaultCompanyId = actor.companyIds?.[0] || 1;
        const recordCode =
          this.str((updatedRecord as Record<string, unknown>)?.code) ||
          this.str((updatedRecord as Record<string, unknown>)?.empNo) ||
          this.str((updatedRecord as Record<string, unknown>)?.screenId) ||
          this.str((updatedRecord as Record<string, unknown>)?.formId) ||
          `${catalog.toUpperCase()}-${id}`;
        const recordLabel =
          this.str((updatedRecord as Record<string, unknown>)?.name) ||
          this.str((updatedRecord as Record<string, unknown>)?.screenName) ||
          this.str((updatedRecord as Record<string, unknown>)?.formName) ||
          recordCode;
        await this.approvalsService.initiateApproval({
          entityType: `master_data:${catalog}`,
          documentKey: `master:${catalog}`,
          entityId: id,
          docNo: recordCode,
          title: `${tableName} Update: ${recordLabel}`,
          companyId: Number(payload.companyId) || defaultCompanyId,
          branchId: payload.branchId ? Number(payload.branchId) : null,
          outletId: payload.outletId ? Number(payload.outletId) : null,
          submittedById: actor.id,
          amountBase: Number(payload.allocatedUSD ?? payload.baseLimit ?? payload.defaultMaxLimitUSD ?? 0) || 0,
          baseCurrencyCode: 'USD',
          isUpdate: true,
          tx,
        });
      }
    });

    this.invalidateCachesForCatalog(catalog);
    const list = await this.listCatalog(catalog, actor);
    const updated = list.find((r) => Number(r.id) === id);
    if (!updated) throw new NotFoundException(`Record #${id} not found.`);
    return updated;
  }

  async toggleStatus(catalog: string, id: number, actor: AuthenticatedUser) {
    const tableName = CATALOG_TABLE_NAMES[catalog];
    if (!tableName) {
      throw new BadRequestException(`Toggle status not supported for catalog "${catalog}".`);
    }

    await this.prisma.$transaction(async (tx) => {
      const delegate = this.getCatalogDelegate(tx, catalog);
      if (!delegate) {
        throw new BadRequestException(`Toggle status not supported for catalog "${catalog}".`);
      }
      const existing = await delegate.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException(`${tableName} record #${id} not found.`);
      const nextActive = !Boolean(existing.isActive);
      if (!nextActive) {
        if (catalog === 'currency' && existing.isBase) {
          throw new BadRequestException(
            'Cannot deactivate the active System Primary Base Currency. Switch the base currency first.',
          );
        }
        if (catalog === 'floatAccount' && toNumber(existing.currentBalance as string) > 0) {
          throw new BadRequestException(
            'Cannot deactivate a Float Account with a positive remaining balance.',
          );
        }
      }
      const updated = await delegate.update({
        where: { id },
        data: { isActive: nextActive, updateUserId: actor.id },
      });

      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'STATUS_CHANGE',
          tableName,
          recordId: id,
          oldValues: { isActive: existing.isActive },
          newValues: { isActive: updated.isActive },
          description: `Changed ${tableName} #${id} status from ${existing.isActive ? 'Active' : 'Inactive'} to ${nextActive ? 'Active' : 'Inactive'}`,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: `master_${catalog}`,
        entityId: id,
        action: 'STATUS_CHANGE',
        step: `Changed ${catalog} #${id} status to ${nextActive ? 'Active' : 'Inactive'}`,
        fromStatus: existing.isActive ? 'Active' : 'Inactive',
        toStatus: nextActive ? 'Active' : 'Inactive',
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });

    this.invalidateCachesForCatalog(catalog);
    const list = await this.listCatalog(catalog, actor);
    const updated = list.find((r) => Number(r.id) === id);
    if (!updated) throw new NotFoundException(`Record #${id} not found.`);
    return updated;
  }

  async deleteRecord(catalog: string, id: number, actor: AuthenticatedUser) {
    const tableName = CATALOG_TABLE_NAMES[catalog];
    if (!tableName) {
      throw new BadRequestException(`Delete not supported for catalog "${catalog}".`);
    }

    await this.prisma.$transaction(async (tx) => {
      const delegate = this.getCatalogDelegate(tx, catalog);
      if (!delegate) {
        throw new BadRequestException(`Delete not supported for catalog "${catalog}".`);
      }
      const oldRecord = await delegate.findUnique({ where: { id } });
      if (!oldRecord) {
        throw new NotFoundException(`${tableName} record #${id} not found.`);
      }

      // Dependency protection before deleting master records referenced by financial transactions
      if (catalog === 'currency' && oldRecord.isBase) {
        throw new BadRequestException('Cannot delete the active System Primary Base Currency.');
      }
      if (catalog === 'floatAccount') {
        if (toNumber(oldRecord.currentBalance as string) > 0) {
          throw new BadRequestException('Cannot delete a Float Account with a non-zero balance.');
        }
        const [payRefs, setRefs, mainPayRefs, advRefs, reimbRefs] = await Promise.all([
          tx.cashierPayment.count({ where: { floatAccountId: id } }),
          tx.cashierSettlement.count({ where: { floatAccountId: id } }),
          tx.mainCashierPayment.count({ where: { floatAccountId: id } }),
          tx.pettyCashAdvance.count({ where: { floatAccountId: id } }),
          tx.floatReimbursement.count({ where: { floatAccountId: id } }),
        ]);
        if (payRefs + setRefs + mainPayRefs + advRefs + reimbRefs > 0) {
          throw new BadRequestException(
            'Cannot delete this Float Account because it is referenced by existing financial transactions. Deactivate it instead.',
          );
        }
      }
      if (catalog === 'bankAccount') {
        const [depRefs, setRefs, recRefs] = await Promise.all([
          tx.outletBankDeposit.count({ where: { bankAccountId: id } }),
          tx.mainCashierSettlement.count({ where: { toBankAccountId: id } }),
          tx.cashCollectionReceipt.count({ where: { bankAccountId: id } }),
        ]);
        if (depRefs + setRefs + recRefs > 0) {
          throw new BadRequestException(
            'Cannot delete this Bank Account because it is referenced by existing deposits/settlements. Deactivate it instead.',
          );
        }
      }
      if (catalog === 'vendor') {
        const [payRefs, mainPayRefs, billRefs] = await Promise.all([
          tx.cashierPayment.count({ where: { vendorId: id } }),
          tx.mainCashierPayment.count({ where: { vendorId: id } }),
          tx.pettyCashBillLine.count({ where: { vendorId: id } }),
        ]);
        if (payRefs + mainPayRefs + billRefs > 0) {
          throw new BadRequestException(
            'Cannot delete this Vendor because it is referenced by payment vouchers or bill submissions. Deactivate it instead.',
          );
        }
      }
      if (catalog === 'jobRole') {
        const empRefs = await tx.employee.count({ where: { jobRoleId: id } });
        if (empRefs > 0) {
          throw new BadRequestException(
            `Cannot delete this Job Role because it is assigned to ${empRefs} Employee(s). Reassign or deactivate it instead.`,
          );
        }
      }
      if (catalog === 'employee') {
        const [depRefs, pcrRefs, payRefs, setRefs, advRefs, billRefs, srRefs, usrRefs] = await Promise.all([
          tx.cashDeposit.count({ where: { OR: [{ cashierId: id }, { cashCollectorId: id }] } }),
          tx.pettyCashRequest.count({ where: { requestedById: id } }),
          tx.cashierPayment.count({ where: { OR: [{ cashierId: id }, { requesterId: id }] } }),
          tx.cashierSettlement.count({ where: { OR: [{ fromCashierId: id }, { toCashierId: id }] } }),
          tx.pettyCashAdvance.count({ where: { requesterId: id } }),
          tx.pettyCashBillSubmission.count({ where: { employeeId: id } }),
          tx.salesReconciliation.count({ where: { cashierId: id } }),
          tx.user.count({ where: { employeeId: id } }),
        ]);
        if (depRefs + pcrRefs + payRefs + setRefs + advRefs + billRefs + srRefs + usrRefs > 0) {
          throw new BadRequestException(
            'Cannot delete this Employee because they are referenced by financial transactions or user accounts. Deactivate them instead.',
          );
        }
      }
      if (catalog === 'shift') {
        const [srRefs, srLineRefs] = await Promise.all([
          tx.salesReconciliation.count({ where: { shiftId: id } }),
          tx.salesReconciliationLine.count({ where: { shiftId: id } }),
        ]);
        if (srRefs + srLineRefs > 0) {
          throw new BadRequestException(
            'Cannot delete this Shift because it is referenced by sales reconciliations. Deactivate it instead.',
          );
        }
      }

      await delegate.delete({ where: { id } });
      if (catalog === 'company' || catalog === 'branch' || catalog === 'outlet') {
        invalidateAdminScopeCache();
      }

      if (this.changeLogService) {
        await this.changeLogService.logDelete({
          tableName,
          recordId: id,
          oldValues: oldRecord,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: `master_${catalog}`,
        entityId: id,
        action: 'DELETE',
        step: `Deleted ${catalog} record #${id}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });

    this.invalidateCachesForCatalog(catalog);
    return { deleted: true, id };
  }

  async resolveExchangeRate(from: string, to?: string) {
    const baseInfo = await this.fxResolver.getSystemBaseCurrency();
    const target = (to || baseInfo.code).toUpperCase();
    const rate = await this.fxResolver.resolveRate(from, target);
    return {
      from: from.toUpperCase(),
      to: target,
      rate: Number(rate.toFixed(6)),
      systemBaseCurrency: baseInfo.code,
      systemBaseSymbol: baseInfo.symbol,
    };
  }
}
