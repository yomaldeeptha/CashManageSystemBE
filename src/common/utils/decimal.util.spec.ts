import Decimal from 'decimal.js';
import {
  computeDenominationSum,
  formatIsoDate,
  formatMoney,
  getConfiguredDecimalPrecision,
  parseDateOnly,
  roundMoney,
  setConfiguredDecimalPrecision,
  setConfiguredRoundingMode,
  toDecimal,
  toNumber,
  toPrismaDecimal,
} from './decimal.util';

describe('decimal.util', () => {
  afterEach(() => {
    setConfiguredDecimalPrecision(2);
    setConfiguredRoundingMode('standard');
  });

  it('avoids JavaScript floating-point drift on financial sums', () => {
    const sum = toDecimal('0.1').plus(toDecimal('0.2'));
    expect(sum.toFixed(2)).toBe('0.30');
    expect(toNumber(sum)).toBe(0.3);
  });

  it('supports standard, roundUp, and truncate rounding modes', () => {
    expect(roundMoney('10.125', 2, 'standard').toFixed(2)).toBe('10.13');
    expect(roundMoney('10.121', 2, 'roundUp').toFixed(2)).toBe('10.13');
    expect(roundMoney('10.129', 2, 'truncate').toFixed(2)).toBe('10.12');
  });

  it('dynamically applies configured decimal precision (0..4) across helpers', () => {
    setConfiguredDecimalPrecision(0);
    expect(getConfiguredDecimalPrecision()).toBe(0);
    expect(toNumber('1450.5')).toBe(1451);
    expect(formatMoney('1450.5')).toBe('1451');

    setConfiguredDecimalPrecision(1);
    expect(toNumber('1450.56')).toBe(1450.6);
    expect(formatMoney('1450.5')).toBe('1450.5');

    setConfiguredDecimalPrecision(3);
    expect(toNumber('1450.5026')).toBe(1450.503);
    expect(toPrismaDecimal('1450.5026').toFixed(3)).toBe('1450.503');
    expect(formatMoney('1450.5')).toBe('1450.500');

    setConfiguredDecimalPrecision(4);
    expect(toNumber('1450.50254')).toBe(1450.5025);
    expect(formatMoney('1450.5')).toBe('1450.5000');

    // Clamps out-of-range values cleanly
    expect(setConfiguredDecimalPrecision(9)).toBe(4);
    expect(setConfiguredDecimalPrecision(-3)).toBe(0);
  });

  it('computes denomination totals accurately and ignores negative counts', () => {
    const total = computeDenominationSum({ '100': 10, '50': 6, '20': 5, '10': -2 });
    expect(total.equals(new Decimal(1400))).toBe(true);
  });

  it('parses calendar dates cleanly in UTC without day shift', () => {
    const parsed = parseDateOnly('2026-10-19');
    expect(formatIsoDate(parsed)).toBe('2026-10-19');
  });
});
