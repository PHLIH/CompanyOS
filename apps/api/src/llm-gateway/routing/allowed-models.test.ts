import { describe, expect, test } from 'bun:test';
import { allowedOnly, isModelAllowed, modelNotAllowedError, normalizeAllowedModels } from './allowed-models';

describe('allowed models', () => {
  test('null allows every model; a list allows only its models, kortix/ prefix or not', () => {
    expect(isModelAllowed(null, 'anything')).toBe(true);
    expect(isModelAllowed(['kimi-k3.1-pro'], 'kortix/kimi-k3.1-pro')).toBe(true);
    expect(isModelAllowed(['kortix/kimi-k3.1-pro'], 'kimi-k3.1-pro')).toBe(true);
    expect(isModelAllowed(['kimi-k3.1-pro'], 'deepseek-v4.1-flash')).toBe(false);
    expect(isModelAllowed([], 'kimi-k3.1-pro')).toBe(false);
  });

  test('filters a chain in order and normalizes a stored list to unique wire ids', () => {
    expect(allowedOnly(['b', 'c'], ['a', 'kortix/b', 'c'])).toEqual(['kortix/b', 'c']);
    expect(normalizeAllowedModels([' kortix/kimi-k3.1-pro ', 'kimi-k3.1-pro', 'openai/gpt-5'])).toEqual(['kimi-k3.1-pro', 'openai/gpt-5']);
  });

  test('the refusal names the model and the allowed ones', () => {
    const error = modelNotAllowedError('kortix/kimi-k3.1-pro', ['deepseek-v4.1-flash', 'glm-5.3-flash']);
    expect(error.code).toBe('model_not_allowed');
    expect(error.message).toBe('Model "kimi-k3.1-pro" is not allowed in this workspace. Allowed models: deepseek-v4.1-flash, glm-5.3-flash.');
  });
});
