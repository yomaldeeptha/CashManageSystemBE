import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { PrismaService } from '../../database/prisma.service';
import { roundMoney, toDecimal } from '../utils/decimal.util';
import { fxCache, invalidateFxCache } from '../utils/app-cache.util';

export interface SystemBaseCurrencyInfo {
  code: string;
  symbol: string;
  decimalPrecision: number;
  roundingMethod: 'standard' | 'roundUp' | 'truncate';
  operationalCurrency: string;
  operationalSymbol: string;
  pettyCashGstRate: Decimal;
}

interface CachedFxSnapshot {
  byCode: Map<string, { id: number; code: string; rateToBase: unknown }>;
  ratesByPair: Map<string, Decimal> | null;
}

@Injectable()
export class ExchangeRateResolverService {
  constructor(private readonly prisma: PrismaService) {}

  invalidateCache(): void {
    invalidateFxCache();
  }

  async getSystemBaseCurrency(): Promise<SystemBaseCurrencyInfo> {
    return (await fxCache.getOrSet('fx:base-currency', 60_000, async () => {
      const config = await this.prisma.businessConfig.findFirst({
        orderBy: { id: 'asc' },
      });
      if (config) {
        const rounding =
          config.roundingMethod === 'roundUp' || config.roundingMethod === 'truncate'
            ? config.roundingMethod
            : 'standard';
        return {
          code: config.baseCurrency.toUpperCase(),
          symbol: config.baseSymbol || '$',
          decimalPrecision: config.decimalPrecision || 2,
          roundingMethod: rounding,
          operationalCurrency: config.operationalCurrency.toUpperCase(),
          operationalSymbol: config.operationalSymbol || 'Rf',
          pettyCashGstRate: toDecimal(config.pettyCashGstRate ?? 8),
        };
      }

      const baseCur = await this.prisma.currency.findFirst({
        where: { isBase: true, isActive: true },
      });
      return {
        code: baseCur?.code.toUpperCase() || 'USD',
        symbol: baseCur?.symbol || '$',
        decimalPrecision: baseCur?.decimalPlaces || 2,
        roundingMethod: 'standard',
        operationalCurrency: 'MVR',
        operationalSymbol: 'Rf',
        pettyCashGstRate: new Decimal(8),
      };
    })) as SystemBaseCurrencyInfo;
  }

  private async getActiveFxSnapshot(): Promise<CachedFxSnapshot> {
    return (await fxCache.getOrSet('fx:rates-snapshot', 60_000, async () => {
      const hasFindManyRates = typeof this.prisma.exchangeRate?.findMany === 'function';
      const [currencies, exchangeRates] = await Promise.all([
        this.prisma.currency.findMany({
          where: { isActive: true },
        }),
        hasFindManyRates
          ? this.prisma.exchangeRate.findMany({
              where: { isActive: true },
              orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
            })
          : Promise.resolve(null),
      ]);

      const byCode = new Map(currencies.map((c) => [c.code.toUpperCase(), c]));
      let ratesByPair: Map<string, Decimal> | null = null;
      if (Array.isArray(exchangeRates)) {
        ratesByPair = new Map<string, Decimal>();
        for (const r of exchangeRates) {
          const pairKey = `${r.fromCurrencyId}:${r.toCurrencyId}`;
          if (!ratesByPair.has(pairKey)) {
            const val = toDecimal(r.rate);
            if (val.gt(0)) {
              ratesByPair.set(pairKey, val);
            }
          }
        }
      }
      return { byCode, ratesByPair };
    })) as CachedFxSnapshot;
  }

  /**
   * Resolves the exchange rate from `fromCode` -> `toCode` using active ExchangeRate master records.
   * Uses a 60s in-memory snapshot of active currencies & rates so multi-line saves resolve in <0.1ms.
   */
  async resolveRate(fromCodeRaw: string, toCodeRaw?: string): Promise<Decimal> {
    const baseInfo = await this.getSystemBaseCurrency();
    const fromCode = fromCodeRaw.toUpperCase().trim();
    const toCode = (toCodeRaw || baseInfo.code).toUpperCase().trim();

    if (fromCode === toCode) {
      return new Decimal(1);
    }

    const { byCode, ratesByPair } = await this.getActiveFxSnapshot();
    const fromCur = byCode.get(fromCode);
    const toCur = byCode.get(toCode);

    if (fromCur && toCur) {
      // Fast in-memory path (used in dev & production where exchangeRate.findMany is available)
      if (ratesByPair) {
        const directRate = ratesByPair.get(`${fromCur.id}:${toCur.id}`);
        if (directRate && directRate.gt(0)) {
          return directRate.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        }

        const inverseRate = ratesByPair.get(`${toCur.id}:${fromCur.id}`);
        if (inverseRate && inverseRate.gt(0)) {
          return new Decimal(1).div(inverseRate).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        }

        const usdCur = byCode.get('USD');
        if (usdCur && fromCode !== 'USD' && toCode !== 'USD') {
          const fromToUsd = this.findSnapshotUsdRate(ratesByPair, fromCur.id, usdCur.id, fromCur.rateToBase);
          const toToUsd = this.findSnapshotUsdRate(ratesByPair, toCur.id, usdCur.id, toCur.rateToBase);
          if (fromToUsd.gt(0) && toToUsd.gt(0)) {
            return fromToUsd.div(toToUsd).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
          }
        }

        const fromRateToBase = toDecimal(fromCur.rateToBase as string | number);
        const toRateToBase = toDecimal(toCur.rateToBase as string | number);
        if (fromRateToBase.gt(0) && toRateToBase.gt(0)) {
          return fromRateToBase.div(toRateToBase).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        }
        return new Decimal(1);
      }

      // Fallback path for minimal unit-test Prisma mocks exposing only findFirst
      const direct = await this.prisma.exchangeRate.findFirst({
        where: {
          fromCurrencyId: fromCur.id,
          toCurrencyId: toCur.id,
          isActive: true,
        },
        orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
      });
      if (direct && toDecimal(direct.rate).gt(0)) {
        return toDecimal(direct.rate).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
      }

      const inverse = await this.prisma.exchangeRate.findFirst({
        where: {
          fromCurrencyId: toCur.id,
          toCurrencyId: fromCur.id,
          isActive: true,
        },
        orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
      });
      if (inverse && toDecimal(inverse.rate).gt(0)) {
        return new Decimal(1).div(toDecimal(inverse.rate)).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
      }

      const usdCur = byCode.get('USD');
      if (usdCur && fromCode !== 'USD' && toCode !== 'USD') {
        const fromToUsd = await this.findPairOrCurrencyUsdRate(fromCur.id, usdCur.id, fromCur.rateToBase);
        const toToUsd = await this.findPairOrCurrencyUsdRate(toCur.id, usdCur.id, toCur.rateToBase);
        if (fromToUsd.gt(0) && toToUsd.gt(0)) {
          return fromToUsd.div(toToUsd).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        }
      }

      const fromRateToBase = toDecimal(fromCur.rateToBase as string | number);
      const toRateToBase = toDecimal(toCur.rateToBase as string | number);
      if (fromRateToBase.gt(0) && toRateToBase.gt(0)) {
        return fromRateToBase.div(toRateToBase).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
      }
    }

    return new Decimal(1);
  }

  private findSnapshotUsdRate(
    ratesByPair: Map<string, Decimal>,
    curId: number,
    usdId: number,
    fallbackRate: unknown,
  ): Decimal {
    const direct = ratesByPair.get(`${curId}:${usdId}`);
    if (direct && direct.gt(0)) return direct;
    const inverse = ratesByPair.get(`${usdId}:${curId}`);
    if (inverse && inverse.gt(0)) return new Decimal(1).div(inverse);
    return toDecimal(fallbackRate as string | number);
  }

  private async findPairOrCurrencyUsdRate(
    curId: number,
    usdId: number,
    fallbackRate: unknown,
  ): Promise<Decimal> {
    const direct = await this.prisma.exchangeRate.findFirst({
      where: { fromCurrencyId: curId, toCurrencyId: usdId, isActive: true },
      orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
    });
    if (direct && toDecimal(direct.rate).gt(0)) {
      return toDecimal(direct.rate);
    }
    const inverse = await this.prisma.exchangeRate.findFirst({
      where: { fromCurrencyId: usdId, toCurrencyId: curId, isActive: true },
      orderBy: [{ effectiveDate: 'desc' }, { id: 'desc' }],
    });
    if (inverse && toDecimal(inverse.rate).gt(0)) {
      return new Decimal(1).div(toDecimal(inverse.rate));
    }
    return toDecimal(fallbackRate as string | number);
  }

  async convertToBase(
    amount: Decimal | number | string,
    fromCurrencyCode: string,
  ): Promise<{
    baseCurrency: string;
    baseSymbol: string;
    rate: Decimal;
    baseAmount: Decimal;
  }> {
    const baseInfo = await this.getSystemBaseCurrency();
    const rate = await this.resolveRate(fromCurrencyCode, baseInfo.code);
    const baseAmount = roundMoney(
      toDecimal(amount).times(rate),
      baseInfo.decimalPrecision,
      baseInfo.roundingMethod,
    );
    return {
      baseCurrency: baseInfo.code,
      baseSymbol: baseInfo.symbol,
      rate,
      baseAmount,
    };
  }
}
