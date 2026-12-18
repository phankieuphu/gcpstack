/**
 * Cost estimation using decimal arithmetic on integer micro-units (no floating-point money).
 * Prices are configuration inputs, not authoritative AWS pricing.
 */
export const DEFAULT_RPU_HOUR_PRICES_USD: Record<string, string> = {
  'us-east-1': '0.375',
  'us-east-2': '0.375',
  'us-west-2': '0.375',
  'eu-west-1': '0.413',
  'eu-central-1': '0.450',
  'ap-southeast-1': '0.450',
  'ap-southeast-2': '0.450',
  'ap-northeast-1': '0.494',
};

const MICRO = 1_000_000n;

export function toMicros(decimal: string): bigint {
  const m = /^(-)?(\d+)(?:\.(\d{1,6}))?$/.exec(decimal.trim());
  if (!m) throw new Error(`Invalid decimal "${decimal}"`);
  const value = BigInt(m[2]) * MICRO + BigInt((m[3] ?? '').padEnd(6, '0'));
  return m[1] ? -value : value;
}

/** Formats micro-units as a decimal string rounded half-up to `scale` places. */
export function formatMicros(micros: bigint, scale = 2): string {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const factor = 10n ** BigInt(6 - scale);
  const rounded = (abs + factor / 2n) / factor;
  const unit = 10n ** BigInt(scale);
  const whole = rounded / unit;
  const frac = (rounded % unit).toString().padStart(scale, '0');
  return `${negative ? '-' : ''}${whole}${scale > 0 ? `.${frac}` : ''}`;
}

export function rpuHourPrice(region: string, overrides: Record<string, string> = {}): string | undefined {
  return overrides[region] ?? DEFAULT_RPU_HOUR_PRICES_USD[region];
}

/** Hourly cost range when the workgroup is actively processing (base → max capacity). */
export function hourlyCostRange(region: string, baseCapacity: number, maxCapacity: number | undefined, overrides?: Record<string, string>) {
  const price = rpuHourPrice(region, overrides);
  if (!price) return undefined;
  const p = toMicros(price);
  return {
    minAmount: formatMicros(p * BigInt(baseCapacity)),
    maxAmount: formatMicros(p * BigInt(maxCapacity ?? baseCapacity)),
    currency: 'USD',
    assumptions: [
      `RPU-hour price ${price} USD in ${region} (configurable estimate, excludes storage, data transfer and taxes).`,
      'Redshift Serverless bills per second only while queries run, with a 60-second minimum charge.',
      `Minimum reflects base capacity (${baseCapacity} RPU); maximum reflects ${maxCapacity ?? baseCapacity} RPU.`,
    ],
  };
}

/** Converts compute seconds × RPU (ComputeSeconds metric is already RPU-seconds) into cost. */
export function costForRpuSeconds(rpuSeconds: number, region: string, overrides?: Record<string, string>) {
  const price = rpuHourPrice(region, overrides);
  if (!price) return undefined;
  // rpuHours = rpuSeconds / 3600, kept in micro-units for precision.
  const rpuHoursMicros = (BigInt(Math.round(rpuSeconds)) * MICRO) / 3600n;
  const amountMicros = (rpuHoursMicros * toMicros(price)) / MICRO;
  return { rpuHours: formatMicros(rpuHoursMicros, 3), amount: formatMicros(amountMicros, 2), currency: 'USD', price };
}
