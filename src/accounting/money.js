/* Money: exact amounts with 4 decimal places, like numeric(19,4) in the database.
 * Stored as a BigInt count of ten-thousandths, so there is no floating-point error.
 * Ported from Footed (packages/core/src/money.ts, which used decimal.js); rounding is half-up. */
'use strict';

const SCALE = 4;
const UNIT = 10n ** BigInt(SCALE);
// numeric(19,4): at most 15 digits before the point.
const MAX = 10n ** 19n - 1n;

const LATIN = (s) => String(s).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٫]/g, '.').replace(/[٬,]/g, '');

class Money {
  constructor(units) {
    this.units = units; // BigInt, ten-thousandths
    Object.freeze(this);
  }

  /** Parse "250", "250.5", "-3.1234", 250, Arabic digits ("٢٥٠٫٥"). More than 4 decimals round half-up. */
  static of(value) {
    if (value instanceof Money) return value;
    if (typeof value === 'bigint') return new Money(value * UNIT);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`invalid amount: ${value}`);
      value = value.toFixed(6);
    }
    const s = LATIN(value == null ? '' : value).trim();
    const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m || (m[2] === '' && (m[3] === undefined || m[3] === ''))) throw new Error(`invalid amount: ${value}`);
    const neg = m[1] === '-';
    const intPart = BigInt(m[2] || '0');
    const frac = (m[3] || '').padEnd(SCALE + 1, '0');
    let units = intPart * UNIT + BigInt(frac.slice(0, SCALE));
    if (Number(frac[SCALE]) >= 5) units += 1n; // half-up (away from zero)
    if (units > MAX) throw new Error(`amount too large: ${value}`);
    return new Money(neg ? -units : units);
  }

  plus(v) { return new Money(this.units + Money.of(v).units); }
  minus(v) { return new Money(this.units - Money.of(v).units); }
  negated() { return new Money(-this.units); }
  abs() { return this.units < 0n ? this.negated() : this; }
  cmp(v) { const o = Money.of(v).units; return this.units < o ? -1 : this.units > o ? 1 : 0; }
  equals(v) { return this.cmp(v) === 0; }
  gt(v) { return this.cmp(v) > 0; }
  lt(v) { return this.cmp(v) < 0; }
  isZero() { return this.units === 0n; }
  isNegative() { return this.units < 0n; }

  /** Exact decimal string with `dp` places (default 4), half-up when dp < 4. */
  toFixed(dp = SCALE) {
    let u = this.units;
    const neg = u < 0n;
    if (neg) u = -u;
    if (dp < SCALE) {
      const div = 10n ** BigInt(SCALE - dp);
      u = (u + div / 2n) / div;
    }
    const unit = 10n ** BigInt(Math.min(dp, SCALE));
    const whole = u / unit;
    let frac = (u % unit).toString().padStart(Math.min(dp, SCALE), '0');
    if (dp > SCALE) frac = frac.padEnd(dp, '0');
    const out = dp > 0 ? `${whole}.${frac}` : `${whole}`;
    return neg && u !== 0n ? '-' + out : out;
  }

  /** Shortest exact string: "250", "250.5". What the database accepts as a numeric. */
  toString() {
    return this.toFixed(SCALE).replace(/\.?0+$/, '') || '0';
  }

  toJSON() { return this.toString(); }

  /** Only for display/sorting, never for math. */
  toNumber() { return Number(this.toFixed(SCALE)); }
}

const money = (v) => Money.of(v);
const ZERO = new Money(0n);
const sum = (values) => values.reduce((s, v) => s.plus(v), ZERO);

module.exports = { Money, money, ZERO, sum, SCALE };
