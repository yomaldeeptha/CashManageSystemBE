import { BadRequestException, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { invalidateFxCache, invalidateMasterBundleCache } from '../common/utils/app-cache.util';
import {
  setConfiguredDecimalPrecision,
  setConfiguredRoundingMode,
  toNumber,
  toPrismaDecimal,
  toPrismaRate,
} from '../common/utils/decimal.util';
import { UpdateBusinessConfigDto } from './dto/business-config.dto';

@Injectable()
export class BusinessConfigService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Optional() private readonly changeLogService?: ChangeLogService,
  ) { }

  async onModuleInit() {
    if (process.env.SKIP_PRISMA_CONNECT === 'true') return;
    try {
      const cfg = await this.prisma.businessConfig.findFirst({ orderBy: { id: 'asc' } });
      if (cfg) {
        setConfiguredDecimalPrecision(cfg.decimalPrecision);
        setConfiguredRoundingMode(cfg.roundingMethod);
      }
    } catch {
      // Fall back safely to default precision (2) if DB is not ready during bootstrap
    }
  }

  private serialize(cfg: {
    id: number;
    primaryOperatingCompanyId: number | null;
    baseCurrency: string;
    baseSymbol: string;
    operationalCurrency: string;
    operationalSymbol: string;
    exchangeRateMode: string;
    fixedExchangeRateMVR: unknown;
    fixedExchangeRateEUR: unknown;
    decimalPrecision: number;
    roundingMethod: string;
    varianceTolerancePercent: unknown;
    fiscalYearStartMonth: string;
    currentFiscalYear: string;
    dailyShiftCutOffTime: string;
    periodLockEnabled: boolean;
    transitGracePeriodHours: number;
    taxRegistrationNo: string;
    defaultTGSTRate: unknown;
    pettyCashGstRate: unknown;
    serviceChargeRate: unknown;
    maxCashAdvanceVoucherBase: unknown;
    dualSignatoryRequiredBase: unknown;
    mandatoryReceiptThresholdBase: unknown;
    defaultOutletTillFloatBase: unknown;
    highVarianceAlertBase: unknown;
    iouOverdueEscalationDays: number;
    maximumIOUValidityDays: number;
    timezone: string;
    dateFormat: string;
    timeFormat: string;
    currencyPosition: string;
    businessWeekDays: string[];
    pettyCashAllowedCurrencies?: string[];
  }) {
    const pettyCashAllowedCurrencies =
      Array.isArray(cfg.pettyCashAllowedCurrencies) && cfg.pettyCashAllowedCurrencies.length > 0
        ? cfg.pettyCashAllowedCurrencies
        : ['MVR'];

    return {
      id: cfg.id,
      currency: {
        baseCurrency: cfg.baseCurrency,
        baseSymbol: cfg.baseSymbol,
        operationalCurrency: cfg.operationalCurrency,
        operationalSymbol: cfg.operationalSymbol,
        exchangeRateMode: cfg.exchangeRateMode,
        fixedExchangeRateMVR: toNumber(cfg.fixedExchangeRateMVR as string, 6),
        fixedExchangeRateEUR: toNumber(cfg.fixedExchangeRateEUR as string, 6),
        decimalPrecision: cfg.decimalPrecision,
        roundingMethod: cfg.roundingMethod,
        varianceTolerancePercent: toNumber(cfg.varianceTolerancePercent as string, 3),
        pettyCashAllowedCurrencies,
      },
      fiscal: {
        primaryOperatingCompany: cfg.primaryOperatingCompanyId || 1,
        fiscalYearStartMonth: cfg.fiscalYearStartMonth,
        currentFiscalYear: cfg.currentFiscalYear,
        dailyShiftCutOffTime: cfg.dailyShiftCutOffTime,
        periodLockEnabled: cfg.periodLockEnabled,
        transitGracePeriodHours: cfg.transitGracePeriodHours,
        taxRegistrationNo: cfg.taxRegistrationNo,
        defaultTGSTRate: toNumber(cfg.defaultTGSTRate as string, 2),
        pettyCashGstRate: toNumber(cfg.pettyCashGstRate as string, 2),
        serviceChargeRate: toNumber(cfg.serviceChargeRate as string, 2),
      },
      cashLimits: {
        maxCashAdvanceVoucherUSD: toNumber(cfg.maxCashAdvanceVoucherBase as string, cfg.decimalPrecision),
        dualSignatoryRequiredUSD: toNumber(cfg.dualSignatoryRequiredBase as string, cfg.decimalPrecision),
        mandatoryReceiptThresholdUSD: toNumber(cfg.mandatoryReceiptThresholdBase as string, cfg.decimalPrecision),
        defaultOutletTillFloatUSD: toNumber(cfg.defaultOutletTillFloatBase as string, cfg.decimalPrecision),
        highVarianceAlertUSD: toNumber(cfg.highVarianceAlertBase as string, cfg.decimalPrecision),
        iouOverdueEscalationDays: cfg.iouOverdueEscalationDays,
        maximumIOUValidityDays: cfg.maximumIOUValidityDays,
      },
      regional: {
        timezone: cfg.timezone,
        dateFormat: cfg.dateFormat,
        timeFormat: cfg.timeFormat,
        currencyPosition: cfg.currencyPosition,
        businessWeekDays: cfg.businessWeekDays,
      },
    };
  }

  async getConfig() {
    let config = await this.prisma.businessConfig.findFirst({
      orderBy: { id: 'asc' },
    });
    if (!config) {
      config = await this.prisma.businessConfig.create({ data: {} });
    }
    setConfiguredDecimalPrecision(config.decimalPrecision);
    setConfiguredRoundingMode(config.roundingMethod);
    return this.serialize(config);
  }

  async updateConfig(actor: AuthenticatedUser, dto: UpdateBusinessConfigDto) {
    // Validate numeric invariants on nested configuration sections
    if (dto.currency?.decimalPrecision !== undefined) {
      const prec = Number(dto.currency.decimalPrecision);
      if (!Number.isInteger(prec) || prec < 0 || prec > 4) {
        throw new BadRequestException('Decimal precision must be an integer between 0 and 4.');
      }
    }
    if (dto.currency?.fixedExchangeRateMVR !== undefined && Number(dto.currency.fixedExchangeRateMVR) <= 0) {
      throw new BadRequestException('Fixed MVR exchange rate must be greater than zero.');
    }
    if (dto.currency?.fixedExchangeRateEUR !== undefined && Number(dto.currency.fixedExchangeRateEUR) <= 0) {
      throw new BadRequestException('Fixed EUR exchange rate must be greater than zero.');
    }
    const nonNegativeChecks: Array<[string, unknown]> = [
      ['varianceTolerancePercent', dto.currency?.varianceTolerancePercent],
      ['defaultTGSTRate', dto.fiscal?.defaultTGSTRate],
      ['pettyCashGstRate', dto.fiscal?.pettyCashGstRate],
      ['serviceChargeRate', dto.fiscal?.serviceChargeRate],
      ['maxCashAdvanceVoucherUSD', dto.cashLimits?.maxCashAdvanceVoucherUSD],
      ['dualSignatoryRequiredUSD', dto.cashLimits?.dualSignatoryRequiredUSD],
      ['mandatoryReceiptThresholdUSD', dto.cashLimits?.mandatoryReceiptThresholdUSD],
      ['defaultOutletTillFloatUSD', dto.cashLimits?.defaultOutletTillFloatUSD],
      ['highVarianceAlertUSD', dto.cashLimits?.highVarianceAlertUSD],
    ];
    for (const [field, val] of nonNegativeChecks) {
      if (val !== undefined && (!Number.isFinite(Number(val)) || Number(val) < 0)) {
        throw new BadRequestException(`Configuration field "${field}" must be a non-negative number.`);
      }
    }

    let existing = await this.prisma.businessConfig.findFirst({ orderBy: { id: 'asc' } });
    if (!existing) {
      existing = await this.prisma.businessConfig.create({ data: {} });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      let resolvedBaseCurrency = existing.baseCurrency;
      let resolvedBaseSymbol = existing.baseSymbol;

      // System-wide base currency change: validate against Currency master & sync isBase flag
      if (dto.currency?.baseCurrency) {
        const requestedCode = dto.currency.baseCurrency.trim().toUpperCase();
        const curRecord = await tx.currency.findUnique({
          where: { code: requestedCode },
        });
        if (!curRecord || !curRecord.isActive) {
          throw new BadRequestException(
            `Base currency "${requestedCode}" must exist and be Active in the Currency Master catalog.`,
          );
        }
        resolvedBaseCurrency = curRecord.code;
        resolvedBaseSymbol = dto.currency.baseSymbol || curRecord.symbol;

        const previousBaseCurrencies = await tx.currency.findMany({ where: { isBase: true } });
        await tx.currency.updateMany({
          data: { isBase: false, updateUserId: actor.id },
        });
        const updatedCur = await tx.currency.update({
          where: { id: curRecord.id },
          data: { isBase: true, rateToBase: toPrismaRate(1), updateUserId: actor.id },
        });
        await tx.company.updateMany({
          data: { baseCurrencyCode: curRecord.code, updateUserId: actor.id },
        });
        if (this.changeLogService && curRecord.code !== existing.baseCurrency) {
          await this.changeLogService.logUpdate({
            tableName: 'Currency',
            recordId: updatedCur.id,
            recordCode: updatedCur.code,
            oldValues: curRecord,
            newValues: updatedCur,
            description: `Promoted ${updatedCur.code} to System Primary Base Currency (previous: ${previousBaseCurrencies.map((c) => c.code).join(', ') || existing.baseCurrency})`,
            actor,
            tx,
          });
        }
      }

      let resolvedOpCurrency = existing.operationalCurrency;
      let resolvedOpSymbol = existing.operationalSymbol;
      if (dto.currency?.operationalCurrency) {
        const opCode = dto.currency.operationalCurrency.trim().toUpperCase();
        const opCur = await tx.currency.findUnique({ where: { code: opCode } });
        resolvedOpCurrency = opCode;
        const currencyChanged = opCode !== existing.operationalCurrency;
        resolvedOpSymbol = currencyChanged
          ? opCur?.symbol || dto.currency.operationalSymbol || opCode
          : dto.currency.operationalSymbol || opCur?.symbol || opCode;
      }

      let primaryCompanyId = existing.primaryOperatingCompanyId;
      if (dto.fiscal?.primaryOperatingCompany !== undefined) {
        const raw = String(dto.fiscal.primaryOperatingCompany);
        const parsed = /(\d+)$/.exec(raw);
        if (parsed) primaryCompanyId = Number(parsed[1]);
      }

      let resolvedPettyCashCurrencies: string[] | undefined = undefined;
      if (Array.isArray(dto.currency?.pettyCashAllowedCurrencies)) {
        const normalized = Array.from(
          new Set(
            dto.currency.pettyCashAllowedCurrencies
              .map((c) => String(c || '').trim().toUpperCase())
              .filter(Boolean),
          ),
        );
        if (normalized.length === 0) {
          throw new BadRequestException('At least one Petty Cash currency (default MVR) must remain active.');
        }
        for (const code of normalized) {
          const curRec = await tx.currency.findUnique({ where: { code } });
          if (!curRec || !curRec.isActive) {
            throw new BadRequestException(
              `Petty Cash currency "${code}" must exist and be Active in the Currency Master catalog.`,
            );
          }
        }
        resolvedPettyCashCurrencies = normalized;
      }

      const targetPrecision =
        dto.currency?.decimalPrecision !== undefined
          ? Number(dto.currency.decimalPrecision)
          : existing.decimalPrecision;

      const next = await tx.businessConfig.update({
        where: { id: existing.id },
        data: {
          primaryOperatingCompanyId: primaryCompanyId,
          baseCurrency: resolvedBaseCurrency,
          baseSymbol: resolvedBaseSymbol,
          operationalCurrency: resolvedOpCurrency,
          operationalSymbol: resolvedOpSymbol,
          ...(resolvedPettyCashCurrencies !== undefined
            ? { pettyCashAllowedCurrencies: resolvedPettyCashCurrencies }
            : {}),
          ...(dto.currency?.exchangeRateMode !== undefined
            ? { exchangeRateMode: dto.currency.exchangeRateMode }
            : {}),
          ...(dto.currency?.fixedExchangeRateMVR !== undefined
            ? { fixedExchangeRateMVR: toPrismaRate(dto.currency.fixedExchangeRateMVR) }
            : {}),
          ...(dto.currency?.fixedExchangeRateEUR !== undefined
            ? { fixedExchangeRateEUR: toPrismaRate(dto.currency.fixedExchangeRateEUR) }
            : {}),
          ...(dto.currency?.decimalPrecision !== undefined
            ? { decimalPrecision: Number(dto.currency.decimalPrecision) }
            : {}),
          ...(dto.currency?.roundingMethod !== undefined
            ? { roundingMethod: dto.currency.roundingMethod }
            : {}),
          ...(dto.currency?.varianceTolerancePercent !== undefined
            ? { varianceTolerancePercent: toPrismaDecimal(dto.currency.varianceTolerancePercent, 3) }
            : {}),
          ...(dto.fiscal?.fiscalYearStartMonth !== undefined
            ? { fiscalYearStartMonth: dto.fiscal.fiscalYearStartMonth }
            : {}),
          ...(dto.fiscal?.currentFiscalYear !== undefined
            ? { currentFiscalYear: dto.fiscal.currentFiscalYear }
            : {}),
          ...(dto.fiscal?.dailyShiftCutOffTime !== undefined
            ? { dailyShiftCutOffTime: dto.fiscal.dailyShiftCutOffTime }
            : {}),
          ...(dto.fiscal?.periodLockEnabled !== undefined
            ? { periodLockEnabled: dto.fiscal.periodLockEnabled }
            : {}),
          ...(dto.fiscal?.transitGracePeriodHours !== undefined
            ? { transitGracePeriodHours: Number(dto.fiscal.transitGracePeriodHours) }
            : {}),
          ...(dto.fiscal?.taxRegistrationNo !== undefined
            ? { taxRegistrationNo: dto.fiscal.taxRegistrationNo }
            : {}),
          ...(dto.fiscal?.defaultTGSTRate !== undefined
            ? { defaultTGSTRate: toPrismaDecimal(dto.fiscal.defaultTGSTRate, 2) }
            : {}),
          ...(dto.fiscal?.pettyCashGstRate !== undefined
            ? { pettyCashGstRate: toPrismaDecimal(dto.fiscal.pettyCashGstRate, 2) }
            : {}),
          ...(dto.fiscal?.serviceChargeRate !== undefined
            ? { serviceChargeRate: toPrismaDecimal(dto.fiscal.serviceChargeRate, 2) }
            : {}),
          ...(dto.cashLimits?.maxCashAdvanceVoucherUSD !== undefined
            ? { maxCashAdvanceVoucherBase: toPrismaDecimal(dto.cashLimits.maxCashAdvanceVoucherUSD, targetPrecision) }
            : {}),
          ...(dto.cashLimits?.dualSignatoryRequiredUSD !== undefined
            ? { dualSignatoryRequiredBase: toPrismaDecimal(dto.cashLimits.dualSignatoryRequiredUSD, targetPrecision) }
            : {}),
          ...(dto.cashLimits?.mandatoryReceiptThresholdUSD !== undefined
            ? { mandatoryReceiptThresholdBase: toPrismaDecimal(dto.cashLimits.mandatoryReceiptThresholdUSD, targetPrecision) }
            : {}),
          ...(dto.cashLimits?.defaultOutletTillFloatUSD !== undefined
            ? { defaultOutletTillFloatBase: toPrismaDecimal(dto.cashLimits.defaultOutletTillFloatUSD, targetPrecision) }
            : {}),
          ...(dto.cashLimits?.highVarianceAlertUSD !== undefined
            ? { highVarianceAlertBase: toPrismaDecimal(dto.cashLimits.highVarianceAlertUSD, targetPrecision) }
            : {}),
          ...(dto.cashLimits?.iouOverdueEscalationDays !== undefined
            ? { iouOverdueEscalationDays: Number(dto.cashLimits.iouOverdueEscalationDays) }
            : {}),
          ...(dto.cashLimits?.maximumIOUValidityDays !== undefined
            ? { maximumIOUValidityDays: Number(dto.cashLimits.maximumIOUValidityDays) }
            : {}),
          ...(dto.regional?.timezone !== undefined ? { timezone: dto.regional.timezone } : {}),
          ...(dto.regional?.dateFormat !== undefined ? { dateFormat: dto.regional.dateFormat } : {}),
          ...(dto.regional?.timeFormat !== undefined ? { timeFormat: dto.regional.timeFormat } : {}),
          ...(dto.regional?.currencyPosition !== undefined
            ? { currencyPosition: dto.regional.currencyPosition }
            : {}),
          ...(dto.regional?.businessWeekDays !== undefined
            ? { businessWeekDays: dto.regional.businessWeekDays }
            : {}),
          updateUserId: actor.id,
        },
      });

      if (this.changeLogService) {
        await this.changeLogService.logUpdate({
          tableName: 'BusinessConfig',
          recordId: next.id,
          recordCode: `CFG-${next.id}`,
          oldValues: existing,
          newValues: next,
          actor,
          tx,
        });
      }

      await this.auditService.log({
        entityType: 'business_config',
        entityId: next.id,
        action: 'UPDATE',
        step: `Updated Business Configuration (Base Currency: ${next.baseCurrency})`,
        performedById: actor.id,
        performedByName: actor.fullName,
        metadata: { baseCurrency: next.baseCurrency, operationalCurrency: next.operationalCurrency },
        tx,
      });

      return next;
    });

    invalidateFxCache();
    invalidateMasterBundleCache();
    setConfiguredDecimalPrecision(updated.decimalPrecision);
    setConfiguredRoundingMode(updated.roundingMethod);
    return this.serialize(updated);
  }
}
