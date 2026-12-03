import { Prisma } from '@prisma/client';

/**
 * Exact unit conversions (hard rule 6), in decimal arithmetic, never floating point.
 * 1 in = 2.54 cm and 1 lb = 0.45359237 kg exactly, by definition.
 */
const D = Prisma.Decimal;
export const CM_PER_INCH = new D('2.54');
export const KG_PER_POUND = new D('0.45359237');

export type HeightUnit = 'cm' | 'in';
export type WeightUnit = 'kg' | 'lb';

/** Stored centimetres for a typed height (at most one decimal place in either unit). */
export function toCentimetres(value: number, unit: HeightUnit): Prisma.Decimal {
  const v = new D(String(value));
  return unit === 'cm' ? v : v.mul(CM_PER_INCH);
}

export function toKilograms(value: number, unit: WeightUnit): Prisma.Decimal {
  const v = new D(String(value));
  return unit === 'kg' ? v : v.mul(KG_PER_POUND);
}

/** The value back in the unit the person typed; exact because storage is exact. */
export function fromCentimetres(cm: Prisma.Decimal, unit: HeightUnit): number {
  return (unit === 'cm' ? cm : cm.div(CM_PER_INCH)).toDecimalPlaces(1).toNumber();
}

export function fromKilograms(kg: Prisma.Decimal, unit: WeightUnit): number {
  return (unit === 'kg' ? kg : kg.div(KG_PER_POUND)).toDecimalPlaces(1).toNumber();
}

/** Limits, in the stored unit (the app's own checks: 30–250 cm, 2–350 kg). */
export const HEIGHT_CM_RANGE = { min: new D(30), max: new D(250) };
export const WEIGHT_KG_RANGE = { min: new D(2), max: new D(350) };
