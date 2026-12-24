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
