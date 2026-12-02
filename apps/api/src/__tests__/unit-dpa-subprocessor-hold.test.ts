// Prod sends Documenso no customer data before its subprocessor row takes
// effect (DPA section 7.3): `documensoOnHold` gates the DPA signing client.
import { describe, expect, test } from 'bun:test';
import { SUBPROCESSORS_OPTIONAL, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import { documensoOnHold } from '../legal/dpa';

const row = SUBPROCESSORS_OPTIONAL.find((r) => r.name.startsWith('Documenso'));
const effective = row ? subprocessorEffectiveDate(row) : null;
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

describe('documensoOnHold', () => {
  test('Documenso is listed as an optional subprocessor', () => {
    expect(row?.name).toBe('Documenso, Inc.');
  });

  test('prod holds the day before the effective date and releases on it', () => {
    if (!effective) return expect(row?.addedOn).toBeUndefined();
    expect(documensoOnHold(at(dayBefore(effective)), 'prod')).toBe(true);
    expect(documensoOnHold(at(effective), 'prod')).toBe(false);
  });

  test('dev, staging and previews never hold', () => {
    const early = row?.addedOn ? at(row.addedOn) : Date.now();
    for (const env of ['dev', 'staging', 'preview']) expect(documensoOnHold(early, env)).toBe(false);
  });
});
