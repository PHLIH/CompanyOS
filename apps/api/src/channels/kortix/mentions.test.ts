import { describe, expect, test } from 'bun:test';
import { MENTIONS_PER_KIND_MAX, parseMentions } from './mentions';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('parseMentions', () => {
  test('reads people, agents and spaces in order of first appearance, once each', () => {
    const text = `hi <@user:${B}> and <@agent:researcher> see <#space:${A}>, again <@user:${B}> <@user:${A.toUpperCase()}> <@agent:my-kortix.v2>`;
    expect(parseMentions(text)).toEqual({ users: [B, A], agents: ['researcher', 'my-kortix.v2'], spaces: [A] });
  });

  test('ignores malformed tokens and plain @names', () => {
    expect(parseMentions('@bob <@user:not-a-uuid> <@agent:> <#space:123> <@agent:-x>')).toEqual({ users: [], agents: [], spaces: [] });
  });

  test(`keeps at most ${MENTIONS_PER_KIND_MAX} of one kind`, () => {
    const text = Array.from({ length: 80 }, (_, i) => `<@agent:a${i}>`).join(' ');
    expect(parseMentions(text).agents).toHaveLength(MENTIONS_PER_KIND_MAX);
  });
});
