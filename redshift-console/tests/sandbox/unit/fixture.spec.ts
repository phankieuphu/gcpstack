import { describe, expect, it } from 'vitest';
import { compareExportedCsv, decoyCsv, FIXTURE_HEADER, FIXTURE_TOTAL, fixtureCsv, fixtureRows } from '../../shared/warehouse-fixture';

describe('shared warehouse fixture', () => {
  it('has 100 rows totalling 7575.00', () => {
    expect(fixtureRows()).toHaveLength(100);
    const cents = fixtureRows().reduce((a, r) => a + Math.round(Number(r.amount) * 100), 0);
    expect((cents / 100).toFixed(2)).toBe(FIXTURE_TOTAL);
    expect(fixtureCsv().split('\n')[0]).toBe(FIXTURE_HEADER);
    expect(decoyCsv()).toContain('decoy');
  });

  it('validates exports independent of part count, order and per-part headers', () => {
    const lines = fixtureCsv().trim().split('\n').slice(1).reverse();
    const parts = [lines.slice(0, 33), lines.slice(33, 70), lines.slice(70)].map((p) => `${FIXTURE_HEADER}\n${p.join('\n')}\n`);
    expect(compareExportedCsv(parts.reverse(), { header: true })).toMatchObject({ ok: true, rowCount: 100, total: FIXTURE_TOTAL });
    expect(compareExportedCsv([fixtureCsv()], { header: true }).ok).toBe(true);
  });

  it('detects missing, duplicate, altered and foreign rows', () => {
    const lines = fixtureCsv().trim().split('\n');
    const missing = compareExportedCsv([lines.slice(0, -1).join('\n')], { header: true });
    expect(missing.ok).toBe(false);
    expect(missing.problems).toContain('missing id 1099');
    expect(compareExportedCsv([fixtureCsv(), `${FIXTURE_HEADER}\n${lines[1]}\n`], { header: true }).problems).toContain('duplicate id 1000');
    expect(compareExportedCsv([fixtureCsv().replace('1000,customer-1,1.50', '1000,customer-1,9.99')], { header: true }).problems[0]).toMatch(/row 1000 differs/);
    expect(compareExportedCsv([fixtureCsv() + decoyCsv().split('\n')[1] + '\n'], { header: true }).problems).toContain('unexpected id 9999');
  });
});
