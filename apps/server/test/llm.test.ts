// The OpenRouter catalog filter, the shared-key price cap and error classification. No network.
import { describe, expect, it } from 'vitest';
import { classify, houseEligible, parseModel } from '../src/llm';

const base = {
  id: 'anthropic/claude-haiku-5.5',
  name: 'Anthropic: Claude Haiku 5.5',
  created: 1791397883,
  context_length: 1_000_000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  pricing: { prompt: '0.0000001', completion: '0.0000005' },
  top_provider: { max_completion_tokens: 128_000 },
  supported_parameters: ['tools', 'tool_choice', 'reasoning', 'max_tokens'],
};

describe('OpenRouter catalog', () => {
  it('reads prices per million tokens and strips the lab prefix from the name', () => {
    const m = parseModel(base)!;
    expect(m).toMatchObject({ id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', family: 'anthropic', inputPrice: 0.1, outputPrice: 0.5, reasoning: true, protocol: 'chat-completions' });
    expect(m.releaseDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('leaves out models an agent cannot run reliably', () => {
    expect(parseModel({ ...base, supported_parameters: ['max_tokens'] })).toBeNull(); // no tool calling
    expect(parseModel({ ...base, id: 'anthropic/claude-haiku-5.5:free' })).toBeNull(); // rate-limited variant
    expect(parseModel({ ...base, id: 'anthropic/claude-haiku-5.5:batch' })).toBeNull();
    expect(parseModel({ ...base, id: '~anthropic/claude-haiku-latest' })).toBeNull(); // moving alias
    expect(parseModel({ ...base, id: 'openrouter/auto' })).toBeNull();
    expect(parseModel({ ...base, id: 'someone/unknown-model' })).toBeNull(); // not a listed lab
    expect(parseModel({ ...base, architecture: { input_modalities: ['text'], output_modalities: ['image', 'text'] } })).toBeNull();
    expect(parseModel({ ...base, pricing: { prompt: '0', completion: '0' } })).toBeNull();
    expect(parseModel({ ...base, pricing: { prompt: '-1', completion: '-1' } })).toBeNull();
    expect(parseModel({ ...base, context_length: 8192 })).toBeNull();
  });

  it('lets the shared key run only inexpensive models', () => {
    // Defaults: up to $1 in and $5 out per million tokens.
    expect(houseEligible({ inputPrice: 0.1, outputPrice: 0.5 })).toBe(true);
    expect(houseEligible({ inputPrice: 1, outputPrice: 5 })).toBe(true);
    expect(houseEligible({ inputPrice: 2, outputPrice: 10 })).toBe(false);
    expect(houseEligible({ inputPrice: 0.2, outputPrice: 8 })).toBe(false);
  });
});

describe('provider errors', () => {
  it('classifies what OpenRouter returns', () => {
    expect(classify(401, 'No auth credentials found').kind).toBe('auth');
    expect(classify(402, 'Insufficient credits').kind).toBe('billing');
    expect(classify(403, 'Key limit exceeded').kind).toBe('billing');
    expect(classify(403, 'Your input was flagged by moderation').kind).toBe('bad_request');
    expect(classify(429, 'Rate limit exceeded: too many requests, quota resets soon').kind).toBe('rate_limit');
    expect(classify(404, 'No endpoints found that support tool use').kind).toBe('model');
    expect(classify(502, 'Provider returned error').kind).toBe('server');
    expect(classify(undefined, 'fetch failed').kind).toBe('network');
  });
});
