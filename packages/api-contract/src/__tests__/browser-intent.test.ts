/** Which prompts start the session's cloud browser ahead of the agent (./intent.ts). */
import { describe, expect, test } from 'bun:test';
import { asksForWebsite } from '../browser-intent';

describe('asksForWebsite', () => {
  test('a web address asks for a website', () => {
    for (const text of ['open https://example.com/pricing', 'what does www.example.org say', 'check example.com for the price', 'compare acme.io and widgets.dev']) {
      expect(asksForWebsite(text)).toBe(true);
    }
  });

  test('a browsing word asks for a website, also with one typo', () => {
    for (const text of [
      'test the browser and tell me how fast it is',
      'yo test your broswe we just added it',
      'browse the docs and summarize them',
      'scrape the product list',
      'take a screenshot of the landing page',
      'visit our competitor and list their plans',
      'how does our webiste look on mobile',
      'log in to the vendor site and download the invoice',
    ]) {
      expect(asksForWebsite(text)).toBe(true);
    }
  });

  test('a prompt with no web address and no browsing word does not', () => {
    for (const text of [
      '',
      'fix the failing test in the billing module',
      'write a short poem about the sea',
      'rename the variable in apps/api/src/index.ts',
      'revisit the plan for Q3',
      'what time is it in Tokyo',
      'summarize the meeting notes I attached',
    ]) {
      expect(asksForWebsite(text)).toBe(false);
    }
  });

  test('a short word matches only exactly, so a word one letter away is no hit', () => {
    expect(asksForWebsite('the visitor count went up')).toBe(false);
    expect(asksForWebsite('a curl request')).toBe(false);
  });
});
