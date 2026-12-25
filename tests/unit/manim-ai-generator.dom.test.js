/**
 * @jest-environment jsdom
 *
 * Manim code generation sends every key-based provider through /api/ai/complete.
 */

const mockKeys = {};
jest.mock('../../public/js/services/secure-storage-service.js', () => ({
    secureStorage: { getSecureItem: async (key) => mockKeys[key] ?? null }
}));

import { manimAIGenerator } from '../../public/js/quiz/manim-ai-generator.js';

const CODE = 'from manim import *\n\nclass A(Scene):\n    def construct(self):\n        self.wait(1)';
const CONTEXT = { questionText: 'Q?', questionType: 'numeric', placement: 'question' };

beforeEach(() => {
    localStorage.clear();
    for (const key of Object.keys(mockKeys)) delete mockKeys[key];
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ text: CODE }) }));
});

afterEach(() => { delete global.fetch; });

const sent = () => ({ url: String(global.fetch.mock.calls[0][0]), body: JSON.parse(global.fetch.mock.calls[0][1].body) });

test.each(['openai', 'claude', 'gemini'])('%s uses the server proxy with the stored key', async (provider) => {
    mockKeys[`api_key_${provider}`] = 'sk-browser';
    manimAIGenerator.setProvider(provider);

    await expect(manimAIGenerator.generateCode('a circle', CONTEXT)).resolves.toBe(CODE);

    expect(sent().url).toContain('api/ai/complete');
    expect(sent().body).toMatchObject({ provider, apiKey: 'sk-browser' });
});

test.each(['openai', 'claude', 'gemini'])('%s without a stored key leaves the decision to the server', async (provider) => {
    manimAIGenerator.setProvider(provider);

    await expect(manimAIGenerator.generateCode('a circle', CONTEXT)).resolves.toBe(CODE);

    expect(sent().body).not.toHaveProperty('apiKey');
});

test('a saved cloud model that is no longer offered is replaced by the default', () => {
    manimAIGenerator.setProvider('claude');
    manimAIGenerator.setModel('claude-sonnet-4-5');
    expect(manimAIGenerator.getModel()).toBe('claude-haiku-5-5');

    manimAIGenerator.setModel('claude-opus-5-6');
    expect(manimAIGenerator.getModel()).toBe('claude-opus-5-6');
});

test('ollama runs the saved model with thinking off', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ response: CODE }) }));
    manimAIGenerator.setProvider('ollama');
    manimAIGenerator.setModel('gemma4:12b');

    await expect(manimAIGenerator.generateCode('a circle', CONTEXT)).resolves.toBe(CODE);

    expect(sent().body).toMatchObject({ model: 'gemma4:12b', think: false });
    expect(sent().body.prompt).not.toContain('/no_think');
});
