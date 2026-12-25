/**
 * What the server sends to each AI provider, and what it reads from the reply.
 * Current models refuse or ignore parameters that older ones took, so these pin
 * the request bodies. The upstream call is mocked; no test contacts a provider.
 */
const http = require('http');
const express = require('express');
const { createAIGenerationRoutes } = require('../../routes/ai-generation');
const schemas = require('../../services/validation-schemas');

const ENV = ['OLLAMA_ENABLED', 'CLAUDE_MODEL', 'GEMINI_MODEL', 'CLAUDE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'];
const PROMPT = 'Create one question about volcanoes';
let server, savedEnv, upstreamReply;

function post(path, payload) {
    const body = JSON.stringify(payload);
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

beforeEach(done => {
    savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
    ENV.forEach(k => delete process.env[k]);
    process.env.OLLAMA_ENABLED = 'true';
    upstreamReply = {};
    jest.spyOn(global, 'fetch').mockImplementation(async () => ({ ok: true, status: 200, json: async () => upstreamReply }));
    const app = express();
    app.use(express.json());
    app.use('/api', createAIGenerationRoutes({
        ...schemas, logger: { debug() {}, info() {}, warn() {}, error() {} }, isProduction: false
    }));
    server = http.createServer(app).listen(0, '127.0.0.1', done);
});

afterEach(done => {
    ENV.forEach(k => { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
    global.fetch.mockRestore();
    server.close(done);
});

const sent = () => ({ url: global.fetch.mock.calls[0][0], body: JSON.parse(global.fetch.mock.calls[0][1].body) });

test('claude: the request ends with the user turn and sets no sampling parameters', async () => {
    await post('/api/claude/generate', { prompt: PROMPT, apiKey: 'k' });

    expect(sent().body.messages).toEqual([{ role: 'user', content: PROMPT }]);
    expect(sent().body.model).toBe('claude-haiku-5-5');
    expect(sent().body).not.toHaveProperty('temperature');
});

test('gemini: the request sets the thinking level and no temperature', async () => {
    await post('/api/gemini/generate', { prompt: PROMPT, apiKey: 'k' });

    expect(sent().url).toContain('/gemini-3.5-flash-lite:generateContent');
    expect(sent().body.generationConfig).toEqual({
        maxOutputTokens: expect.any(Number), thinkingConfig: { thinkingLevel: 'low' }
    });
});

test('openai: the request leaves the temperature out', async () => {
    await post('/api/openai/generate', { prompt: PROMPT, apiKey: 'k' });

    expect(sent().body.model).toBe('gpt-6-luna');
    expect(sent().body).not.toHaveProperty('temperature');
});

test.each([['claude', 'CLAUDE_MODEL'], ['gemini', 'GEMINI_MODEL']])('%s: %s replaces the default model', async (provider, name) => {
    process.env[name] = 'from-env';
    await post(`/api/${provider}/generate`, { prompt: PROMPT, apiKey: 'k' });

    expect(sent().body.model ?? sent().url).toContain('from-env');
});

test('ollama: the thinking switch and the output format are forwarded', async () => {
    const format = { type: 'array' };
    await post('/api/ollama/generate', { model: 'm', prompt: 'p', think: false, format, options: { num_ctx: 1 } });

    expect(sent().body).toEqual({ model: 'm', prompt: 'p', stream: false, think: false, format, options: { num_ctx: 1 } });
});

describe('/api/ai/complete', () => {
    const complete = (provider) => post('/api/ai/complete', { provider, prompt: 'p', system: 's', apiKey: 'k' });

    test('claude: the text is read from behind a thinking block', async () => {
        upstreamReply = { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'code' }] };

        expect((await complete('claude')).body).toEqual({ text: 'code' });
        expect(sent().body.model).toBe('claude-haiku-5-5');
    });

    test('openai: the limit is sent as max_completion_tokens', async () => {
        upstreamReply = { choices: [{ message: { content: 'code' } }] };

        expect((await complete('openai')).body).toEqual({ text: 'code' });
        expect(sent().body).toMatchObject({ model: 'gpt-6-luna', max_completion_tokens: 4096 });
        expect(sent().body).not.toHaveProperty('max_tokens');
        expect(sent().body).not.toHaveProperty('temperature');
    });

    test('gemini: no temperature is sent', async () => {
        await complete('gemini');

        expect(sent().url).toContain('/gemini-3.5-flash-lite:');
        expect(sent().body.generationConfig).toEqual({ maxOutputTokens: 4096 });
    });
});
