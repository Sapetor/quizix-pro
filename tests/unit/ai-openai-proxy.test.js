/**
 * OpenAI goes through the server like Claude and Gemini: the browser may not
 * connect to api.openai.com (CSP connect-src 'self'). The upstream call is
 * mocked here; no test contacts OpenAI.
 */
const http = require('http');
const express = require('express');
const { createAIGenerationRoutes } = require('../../routes/ai-generation');
const schemas = require('../../services/validation-schemas');

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const KEYS = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'CLAUDE_API_KEY'];
const PROMPT = 'Create one question about volcanoes';

const logged = [];
const log = (...args) => { logged.push(args.map(String).join(' ')); };

function buildApp() {
    const app = express();
    app.use(express.json());
    // Stand-in for attach-user: a test header marks the request as signed in.
    app.use((req, _res, next) => { req.user = req.headers['x-test-user'] ? { id: 'u1' } : null; next(); });
    app.use('/api', createAIGenerationRoutes({
        ...schemas,
        logger: { debug: log, info: log, warn: log, error: log },
        isProduction: false
    }));
    return app;
}

// http.request so the client call is not intercepted by the fetch mock.
function request(method, path, payload, headers = {}) {
    const body = payload ? JSON.stringify(payload) : '';
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path, method,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
        }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                let parsed = data;
                try { parsed = JSON.parse(data); } catch { /* 404 page */ }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

const SIGNED_IN = { 'x-test-user': '1' };
let server, savedEnv;

beforeEach(done => {
    savedEnv = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    KEYS.forEach(k => delete process.env[k]);
    logged.length = 0;
    jest.spyOn(global, 'fetch').mockResolvedValue({
        ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '[]' } }] })
    });
    // A new app per test, so the per-IP limiter starts empty
    server = http.createServer(buildApp()).listen(0, '127.0.0.1', done);
});

afterEach(done => {
    KEYS.forEach(k => { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
    global.fetch.mockRestore();
    server.close(done);
});

const upstream = () => {
    const [url, options] = global.fetch.mock.calls[0];
    return { url, headers: options.headers, body: JSON.parse(options.body) };
};

describe('POST /api/openai/generate', () => {
    test('forwards the prompt with the key of the request and returns the OpenAI body', async () => {
        const res = await request('POST', '/api/openai/generate', { prompt: PROMPT, apiKey: 'sk-client', model: 'gpt-4' });

        expect(res).toEqual({ status: 200, body: { choices: [{ message: { content: '[]' } }] } });
        expect(upstream().url).toBe(OPENAI_URL);
        expect(upstream().headers.Authorization).toBe('Bearer sk-client');
        expect(upstream().body.model).toBe('gpt-4');
        expect(upstream().body.messages.map(m => m.role)).toEqual(['system', 'user']);
        expect(upstream().body.messages[1].content).toBe(PROMPT);
    });

    test.each([
        [{ prompt: 'short', apiKey: 'k' }],
        [{ prompt: PROMPT, apiKey: 'k', model: '../files' }]
    ])('refuses the invalid body %j', async (body) => {
        const res = await request('POST', '/api/openai/generate', body);

        expect(res.status).toBe(400);
        expect(res.body.messageKey).toBe('error_validation_failed');
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('without any key answers 400', async () => {
        const res = await request('POST', '/api/openai/generate', { prompt: PROMPT }, SIGNED_IN);

        expect(res.status).toBe(400);
        expect(res.body.messageKey).toBe('error_api_key_required');
    });

    test('spends the server key only for signed-in users', async () => {
        process.env.OPENAI_API_KEY = 'sk-server';

        const anonymous = await request('POST', '/api/openai/generate', { prompt: PROMPT });
        expect(anonymous.status).toBe(401);
        expect(anonymous.body.messageKey).toBe('error_auth_required');
        expect(global.fetch).not.toHaveBeenCalled();

        const signedIn = await request('POST', '/api/openai/generate', { prompt: PROMPT }, SIGNED_IN);
        expect(signedIn.status).toBe(200);
        expect(upstream().headers.Authorization).toBe('Bearer sk-server');
    });

    test('shares the limit of 10 requests per minute', async () => {
        const statuses = [];
        for (let i = 0; i < 11; i++) {
            statuses.push((await request('POST', '/api/openai/generate', { prompt: PROMPT, apiKey: 'k' })).status);
        }

        expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
        expect(statuses[10]).toBe(429);
    });

    test.each([
        [401, 'error_invalid_api_key'],
        [429, 'error_rate_limited'],
        [402, 'error_api_quota_exceeded'],
        [500, 'error_openai_api']
    ])('maps the upstream status %i to %s and never logs a key', async (status, messageKey) => {
        process.env.OPENAI_API_KEY = 'sk-server';
        global.fetch.mockResolvedValue({ ok: false, status, text: async () => 'bad key: sk-server' });

        const res = await request('POST', '/api/openai/generate', { prompt: PROMPT }, SIGNED_IN);

        expect(res.status).toBe(status);
        expect(res.body.messageKey).toBe(messageKey);
        expect(JSON.stringify(res.body)).not.toContain('sk-server');
        expect(logged.join('\n')).not.toContain('sk-server');
    });
});

test('a key that is no valid header value is not repeated in the log or the response', async () => {
    global.fetch.mockRestore();
    jest.spyOn(global, 'fetch');
    const res = await request('POST', '/api/openai/generate', { prompt: PROMPT, apiKey: 'sk-one\ntwo' });

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('sk-one');
    expect(logged.join('\n')).not.toContain('sk-one');
    expect(global.fetch).not.toHaveBeenCalled();
});

describe('POST /api/ai/complete with OpenAI', () => {
    const BODY = { provider: 'openai', prompt: 'p', system: 's', model: 'gpt-6-luna' };

    test('returns the text of the first choice', async () => {
        global.fetch.mockResolvedValue({
            ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'from manim import *' } }] })
        });
        const res = await request('POST', '/api/ai/complete', { ...BODY, apiKey: 'sk-client', maxTokens: 4096 });

        expect(res).toEqual({ status: 200, body: { text: 'from manim import *' } });
        expect(upstream()).toMatchObject({
            url: OPENAI_URL,
            headers: { Authorization: 'Bearer sk-client' },
            body: { model: 'gpt-6-luna', max_completion_tokens: 4096, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'p' }] }
        });
    });

    test('never sends the key of another provider', async () => {
        process.env.GEMINI_API_KEY = 'gemini-server';
        process.env.CLAUDE_API_KEY = 'claude-server';

        const res = await request('POST', '/api/ai/complete', BODY, SIGNED_IN);

        expect(res.status).toBe(400);
        expect(res.body.messageKey).toBe('error_api_key_required');
        expect(global.fetch).not.toHaveBeenCalled();
    });
});

test('GET /api/ai/config reports whether the OpenAI key is set, not the key', async () => {
    process.env.OPENAI_API_KEY = 'sk-server';
    const res = await request('GET', '/api/ai/config');

    expect(res.body.openaiKeyConfigured).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('sk-server');
});
