/**
 * @jest-environment jsdom
 *
 * AI question generator, driven through its DOM: real generator, helpers, Excel
 * parser, provider service and English texts. Only the network, the key store
 * and toasts are replaced.
 */

const { claudeGenerateSchema, geminiGenerateSchema, openaiGenerateSchema } = require('../../services/validation-schemas.js');

const mockKeys = {};
jest.mock('../../public/js/services/secure-storage-service.js', () => {
    class SecureStorage {
        static isSupported() { return false; }
        async getSecureItem(key) { return mockKeys[key] ?? null; }
        async setSecureItem() { return true; }
    }
    return { secureStorage: new SecureStorage() };
});
jest.mock('../../public/js/utils/toast-notifications.js', () => ({
    toastNotifications: { show: jest.fn(), success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() }
}));

// The parser reads window.XLSX when it is imported, so the modules load after it is set.
let XLSX, AIQuestionGenerator, toastNotifications, dom;
beforeAll(() => {
    XLSX = require('../../public/libs/sheetjs/xlsx.full.min.js');
    window.XLSX = XLSX;
    ({ AIQuestionGenerator } = require('../../public/js/ai/generator.js'));
    ({ dom } = require('../../public/js/utils/dom.js'));
    const { translationManager } = require('../../public/js/utils/translation-manager.js');
    translationManager.loadedTranslations.set('en', require('../../public/js/utils/translations/en.js').default);
    translationManager.currentLanguage = 'en';
    ({ toastNotifications } = require('../../public/js/utils/toast-notifications.js'));
});

const HEADER = ['Question', 'Option A', 'Option B', 'Option C', 'Option D', 'Correct'];

/** Sheet with `count` questions named "<name> 1", "<name> 2", ... */
const sheet = (name, count) => [HEADER, ...Array.from({ length: count }, (_, i) =>
    [`${name} ${i + 1}`, 'w', 'x', 'y', 'z', 'B'])];

function xlsxFile(name, rows) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'S1');
    return new window.File([XLSX.write(book, { type: 'array', bookType: 'xlsx' })], name);
}

const byId = (id) => document.getElementById(id);
const until = async (condition, ms = 3000) => {
    const end = Date.now() + ms;
    while (!condition()) {
        if (Date.now() > end) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};

/** Answer a provider request with one question per "Question N:" in its prompt. */
function questionsFor(body) {
    const texts = [...body.prompt.matchAll(/^ {2}Question: (.*)$/gm)].map(m => m[1]);
    return (texts.length > 0 ? texts : ['typed']).map(question => (
        { question, type: 'multiple-choice', options: ['w', 'x', 'y', 'z'], correctAnswer: 1 }
    ));
}

const reply = (status, body) => ({
    ok: status < 400, status, statusText: '', json: async () => body, text: async () => JSON.stringify(body)
});
const claudeReply = (body) => reply(200, { content: [
    { type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(questionsFor(body)) }
] });

let generator, quizManager, requests, respond;

beforeEach(() => {
    document.body.innerHTML = `
        <div id="ai-generator-modal"></div>
        <select id="ai-provider"><option>claude</option><option>gemini</option><option>openai</option><option>ollama</option></select>
        <select id="claude-model"></select><select id="gemini-model"></select><select id="ollama-model"></select>
        <textarea id="source-content"></textarea>
        <input type="file" id="content-file">
        <input id="source-url"><button id="fetch-url-btn"></button>
        <input type="number" id="question-count" value="1">
        <input type="checkbox" id="type-multiple-choice" checked>
        <button id="generate-questions"></button>
        <div id="generation-status" class="hidden"><span></span></div>`;
    dom.clearCache();
    for (const key of Object.keys(mockKeys)) delete mockKeys[key];
    mockKeys.api_key_claude = 'sk-browser';

    // Skip the pauses between batches and retries
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms) => realSetTimeout(fn, ms >= 1000 ? 0 : ms));

    requests = [];
    respond = (_url, body) => claudeReply(body);
    global.fetch = jest.fn(async (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({ url: String(url), body });
        return respond(String(url), body);
    });

    quizManager = { added: [], async addGeneratedQuestion(q) { this.added.push(q.question); } };
    generator = new AIQuestionGenerator();
    generator.setQuizManager(quizManager);
    generator.batchProcessor.playCompletionChime = () => {};
    generator.questionPreview.showQuestionPreview = (questions) => generator.processGeneratedQuestions(questions, false);
});

afterEach(() => {
    byId('simple-error-ok')?.click();
    generator.cleanup();
    global.setTimeout.mockRestore();
    delete global.fetch;
});

/** Upload a spreadsheet and wait until its text is shown. */
async function uploadSheet(filename, rows) {
    generator.uiHelpers.handleFileUpload(xlsxFile(filename, rows));
    await until(() => byId('source-content').value.includes(filename));
}

async function generate() {
    await generator.generateQuestions();
    await until(() => !generator.isGenerating);
}

function type(text) {
    byId('source-content').value = text;
    byId('source-content').dispatchEvent(new Event('input'));
}

const names = (name, count) => Array.from({ length: count }, (_, i) => `${name} ${i + 1}`);

describe('spreadsheet batches', () => {
    test('a second upload generates from the second file', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        await uploadSheet('second.xlsx', sheet('Second', 15));
        await generate();

        expect(requests[0].body.prompt).toContain('Second 1\n');
        expect(quizManager.added).toEqual(names('Second', 15));
    });

    test('a small second file is not replaced by the first one', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        await uploadSheet('second.xlsx', sheet('Second', 1));
        await generate();

        expect(quizManager.added).toEqual(['Second 1']);
    });

    test('typed text replaces the uploaded spreadsheet', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        type('A text about volcanoes');
        byId('question-count').value = '1';
        await generate();

        expect(requests[0].body.prompt).toContain('A text about volcanoes');
        expect(quizManager.added).toEqual(['typed']);
    });

    test('another file type and a web page replace the uploaded spreadsheet', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        generator.uiHelpers.handleFileUpload(new window.File(['plain text file'], 'notes.txt'));
        await until(() => byId('source-content').value === 'plain text file');
        expect(generator.batchInfo).toBeNull();

        await uploadSheet('first.xlsx', sheet('First', 12));
        respond = () => reply(200, { text: 'web page text '.repeat(10), title: 't', wordCount: 30 });
        byId('source-url').value = 'https://example.com/';
        await generator.uiHelpers.handleUrlFetch();
        expect(generator.batchInfo).toBeNull();
    });

    test('a PDF that finishes loading after the spreadsheet replaces it', async () => {
        let answerPdf;
        const fetchQuestions = global.fetch;
        global.fetch = jest.fn((url, options) => (String(url).includes('extract-pdf')
            ? new Promise(resolve => { answerPdf = () => resolve(reply(200, { text: 'text of the PDF', pages: 1 })); })
            : fetchQuestions(url, options)));

        generator.uiHelpers.handleFileUpload(new window.File(['x'], 'slow.pdf'));
        await uploadSheet('first.xlsx', sheet('First', 12));
        answerPdf();
        await until(() => byId('source-content').value === 'text of the PDF');
        byId('question-count').value = '1';
        await generate();

        expect(requests[0].body.prompt).toContain('text of the PDF');
        expect(quizManager.added).toEqual(['typed']);
    });

    test('an unreadable second spreadsheet does not leave the first one behind', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        await generator.uiHelpers.handleExcelUpload(xlsxFile('empty.xlsx', []));

        expect(byId('source-content').value).toBe('');
    });

    test('a finished run leaves no spreadsheet behind and holds the button until its last batch', async () => {
        await uploadSheet('first.xlsx', sheet('First', 25));
        const enabledDuring = [];
        respond = (_url, body) => {
            enabledDuring.push(!byId('generate-questions').disabled);
            return claudeReply(body);
        };
        await generate();

        expect(quizManager.added).toEqual(names('First', 25));
        expect(enabledDuring).toEqual([false, false, false]);
        expect(generator.batchInfo).toBeNull();
        expect(byId('source-content').value).toBe('');
        expect(byId('generate-questions').disabled).toBe(false);
    });

    test('a run that fails in a later batch leaves no spreadsheet behind', async () => {
        await uploadSheet('first.xlsx', sheet('First', 25));
        respond = (_url, body) => (requests.length === 2 ? reply(500, { error: 'boom' }) : claudeReply(body));
        await generate();

        expect(requests).toHaveLength(2);
        expect(generator.batchInfo).toBeNull();
        expect(byId('source-content').value).toBe('');

        type('A text about volcanoes');
        let status;
        respond = (_url, body) => {
            status = byId('generation-status').textContent;
            return claudeReply(body);
        };
        await generate();
        expect(status).not.toContain('batch');
        expect(requests[2].body.prompt).toContain('A text about volcanoes');
    });

    test('text typed during a run is kept and does not break the run', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        respond = (_url, body) => {
            if (requests.length === 1) type('next text');
            return claudeReply(body);
        };
        await generate();

        expect(quizManager.added).toEqual(names('First', 12));
        expect(byId('source-content').value).toBe('next text');
    });
});

describe('question count sent to the server', () => {
    // The real request schema decides, as on the server
    const checked = (_url, body) => (claudeGenerateSchema.safeParse(body).success
        ? claudeReply(body)
        : reply(400, { error: 'Validation failed', messageKey: 'error_validation_failed' }));

    test('a spreadsheet with more than 50 rows sends the size of each batch', async () => {
        await uploadSheet('big.xlsx', sheet('Big', 57));
        respond = checked;
        await generate();

        expect(requests.map(r => r.body.numQuestions)).toEqual([10, 10, 10, 10, 10, 7]);
        expect(quizManager.added).toEqual(names('Big', 57));
    });

    test('batches start slowly enough for the 10 requests per minute of the server', async () => {
        await uploadSheet('big.xlsx', sheet('Big', 110));
        global.setTimeout.mockClear();
        await generate();

        const pauses = global.setTimeout.mock.calls.map(([, ms]) => ms).filter(ms => ms >= 1000);
        expect(quizManager.added).toHaveLength(110);
        expect(pauses).toHaveLength(10);
        expect(Math.min(...pauses)).toBeGreaterThan(6000);
    });

    test('the final message counts the questions that were added', async () => {
        await uploadSheet('big.xlsx', sheet('Big', 12));
        respond = (_url, body) => reply(200, { content: [{ text: JSON.stringify(questionsFor(body).slice(1)) }] });
        await generate();

        expect(quizManager.added).toHaveLength(10);
        expect(toastNotifications.success.mock.calls.flat().join()).toContain('10 of 12');
    });

    test('the last row of a spreadsheet without headers is generated', async () => {
        await uploadSheet('plain.xlsx', sheet('Plain', 21).slice(1).map(row => row.slice(0, 5)));
        await generate();

        expect(quizManager.added).toEqual(names('Plain', 21));
    });

    test('a typed count over 50 is refused with a clear message', async () => {
        type('A text about volcanoes');
        byId('question-count').value = '51';
        respond = checked;
        await generate();

        expect(requests).toHaveLength(0);
        expect(byId('simple-error-modal').textContent).toContain('50');

        byId('question-count').value = '50';
        await generate();
        expect(requests[0].body.numQuestions).toBe(50);
    });
});

describe('provider errors', () => {
    const popup = () => byId('simple-error-modal')?.textContent ?? '';

    test.each([
        ['ollama', 'Failed to connect to Ollama'],
        ['openai', 'Failed to connect to OpenAI API'],
        ['gemini', 'Failed to connect to Gemini API'],
        ['claude', 'Failed to connect to Claude API']
    ])('%s: the error of the server is shown', async (provider, error) => {
        mockKeys[`api_key_${provider}`] = 'k';
        byId('ai-provider').value = provider;
        type('A text about volcanoes');
        respond = () => reply(500, { error });
        await generate();

        expect(popup()).toContain(error);
        expect(popup()).not.toContain('Cannot read properties');
    });

    test.each(['ollama', 'openai', 'gemini', 'claude'])('%s: a rate limit is shown and not retried', async (provider) => {
        mockKeys[`api_key_${provider}`] = 'k';
        byId('ai-provider').value = provider;
        type('A text about volcanoes');
        respond = () => reply(429, { error: 'Rate limit exceeded', messageKey: 'error_rate_limited' });
        await generate();

        expect(requests).toHaveLength(1);
        expect(popup()).toMatch(/rate limit reached|Too many requests/);

        // One popup, so closing it gives the page its scrolling back
        byId('simple-error-ok').click();
        expect(document.body.style.overflow).toBe('');
    });

    test('gemini: a reply without text gives a readable error', async () => {
        mockKeys.api_key_gemini = 'k';
        byId('ai-provider').value = 'gemini';
        type('A text about volcanoes');
        respond = () => reply(200, { candidates: [{ content: { role: 'model' }, finishReason: 'MAX_TOKENS' }] });
        await generate();

        expect(popup()).toContain('Gemini sent an empty reply');
    });

    test('a spreadsheet batch shows the error of the server', async () => {
        mockKeys.api_key_gemini = 'k';
        byId('ai-provider').value = 'gemini';
        await uploadSheet('first.xlsx', sheet('First', 12));
        respond = () => reply(500, { error: 'Failed to connect to Gemini API' });
        await generate();

        expect(requests).toHaveLength(1);
        expect(toastNotifications.error.mock.calls.flat().join()).toContain('Failed to connect to Gemini API');
    });
});

test('OpenAI questions are requested through the server', async () => {
    mockKeys.api_key_openai = 'sk-browser';
    byId('ai-provider').value = 'openai';
    type('A text about volcanoes');
    respond = (_url, body) => reply(200, { choices: [{ message: { content: JSON.stringify(questionsFor(body)) } }] });
    await generate();

    expect(requests[0].url).toBe('http://localhost/api/openai/generate');
    expect(openaiGenerateSchema.parse(requests[0].body)).toMatchObject({ apiKey: 'sk-browser', model: 'gpt-6-luna' });
    expect(quizManager.added).toEqual(['typed']);
});

test.each([
    ['claude', ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']],
    ['gemini', ['gemini-3.5-flash-lite', 'gemini-3.8-flash']]
])('%s: the menu offers the current models and the chosen one is requested', async (provider, ids) => {
    mockKeys.api_key_gemini = 'k';
    byId('ai-provider').value = provider;
    const menu = byId(`${provider}-model`);
    expect([...menu.options].map(o => o.value)).toEqual(ids);

    menu.value = ids[1];
    type('A text about volcanoes');
    await generate();
    expect(requests[0].body.model).toBe(ids[1]);
});

test('claude: a refusal is shown as such', async () => {
    type('A text about volcanoes');
    respond = () => reply(200, { stop_reason: 'refusal', content: [] });
    await generate();

    expect(byId('simple-error-modal').textContent).toContain('declined');
});

describe('ollama', () => {
    const ollamaReply = (body) => reply(200, { response: JSON.stringify(questionsFor(body)) });

    beforeEach(() => {
        byId('ai-provider').value = 'ollama';
        respond = (_url, body) => ollamaReply(body);
    });

    test('thinking is off and the output is limited to the chosen question types', async () => {
        type('A text about volcanoes');
        await generate();

        const { think, format, prompt, options } = requests[0].body;
        expect(think).toBe(false);
        expect(prompt).not.toContain('/no_think');
        expect(format).toMatchObject({ type: 'array', minItems: 1, maxItems: 1 });
        expect(format.items.anyOf.map(s => s.properties.type.const)).toEqual(['multiple-choice']);
        expect(options.num_ctx).toBe(16384);
        expect(quizManager.added).toEqual(['typed']);
    });

    test('long content gets a larger context', async () => {
        type('A text about volcanoes. '.repeat(1000));
        await generate();

        expect(requests[0].body.options.num_ctx).toBe(32768);
    });

    test('a spreadsheet is copied without a fixed format', async () => {
        await uploadSheet('first.xlsx', sheet('First', 2));
        byId('question-count').value = '2';
        await generate();

        expect(requests[0].body.think).toBe(false);
        expect(requests[0].body).not.toHaveProperty('format');
        expect(quizManager.added).toEqual(names('First', 2));
    });

    test('regenerating asks for one question of the same type and leaves the settings of the run', async () => {
        generator.requestedTypes = null;
        generator.requestedQuestionCount = 4;
        await generator.questionPreview.regenerateWithProvider('ollama', 'Generate exactly ONE question', 'numeric');

        const { format } = requests[0].body;
        expect(format.maxItems).toBe(1);
        expect(format.items.anyOf.map(s => s.properties.type.const)).toEqual(['numeric']);
        expect(generator.requestedTypes).toBeNull();
        expect(generator.requestedQuestionCount).toBe(4);
    });

    test('reasoning text is not offered as questions', async () => {
        type('A text about volcanoes');
        respond = () => reply(200, { response: 'Thinking: Question 1 needs options, the correct one is a detail.' });
        await generate();

        expect(quizManager.added).toEqual([]);
        expect(byId('simple-error-modal').textContent).toContain('The AI reply could not be read as questions.');
    });

    test.each([
        ['an empty reply', () => reply(200, { response: '' }), 'Ollama sent an empty reply'],
        ['a missing model', () => reply(404, { error: 'Ollama error: 404', messageKey: 'error_ollama_generate' }), 'Ollama does not have the model'],
        ['a stopped Ollama', () => reply(500, { error: 'Failed to connect to Ollama', messageKey: 'error_ollama_connect' }), 'Start Ollama and try again']
    ])('%s is explained', async (_name, answer, message) => {
        type('A text about volcanoes');
        respond = answer;
        await generate();
        expect(byId('simple-error-modal').textContent).toContain(message);
    });
});

describe('another language', () => {
    let translationManager;
    beforeEach(() => {
        ({ translationManager } = require('../../public/js/utils/translation-manager.js'));
        translationManager.loadedTranslations.set('es', require('../../public/js/utils/translations/es.js').default);
        translationManager.currentLanguage = 'es';
    });
    afterEach(() => { translationManager.currentLanguage = 'en'; });

    test('popups and model menus are translated, and the chosen model stays', async () => {
        byId('claude-model').value = 'claude-opus-5-6';
        await generator.openModal();
        expect([...byId('claude-model').options].map(o => o.text))
            .toEqual(['Claude Haiku 5.5 (Recomendado)', 'Claude Sonnet 5.6', 'Claude Opus 5.6 (El más capaz)']);
        expect(byId('claude-model').value).toBe('claude-opus-5-6');

        type('');
        await generate();
        expect(byId('simple-error-modal').textContent).toContain('Falta el contenido');
    });
});

describe('no key in the browser', () => {
    const popup = () => byId('simple-error-modal')?.textContent ?? '';
    const SCHEMAS = { claude: claudeGenerateSchema, gemini: geminiGenerateSchema, openai: openaiGenerateSchema };

    beforeEach(() => { delete mockKeys.api_key_claude; });

    test.each(['claude', 'gemini', 'openai'])('%s: the request goes to the server without a key', async (provider) => {
        byId('ai-provider').value = provider;
        type('A text about volcanoes');
        respond = () => reply(400, { error: 'API key is required', messageKey: 'error_api_key_required' });
        await generate();

        expect(requests).toHaveLength(1);
        expect(requests[0].body).not.toHaveProperty('apiKey');
        expect(SCHEMAS[provider].safeParse(requests[0].body).success).toBe(true);
        expect(popup()).toContain('API key required');
    });

    test('questions are generated when the server uses its own key', async () => {
        type('A text about volcanoes');
        await generate();

        expect(quizManager.added).toEqual(['typed']);
        expect(popup()).toBe('');
    });

    test.each(['claude', 'gemini', 'openai', 'ollama'])('%s: a sign-in message is shown when the server asks for one', async (provider) => {
        byId('ai-provider').value = provider;
        type('A text about volcanoes');
        respond = () => reply(401, { error: 'Authentication required', messageKey: 'error_auth_required' });
        await generate();

        expect(requests).toHaveLength(1);
        expect(popup()).toContain('Sign-in required');
        expect(popup()).not.toContain('Invalid');
    });

    test('a spreadsheet run stops at its first batch with the same messages', async () => {
        await uploadSheet('first.xlsx', sheet('First', 12));
        respond = () => reply(401, { error: 'Authentication required', messageKey: 'error_auth_required' });
        await generate();
        expect(requests).toHaveLength(1);
        expect(popup()).toContain('Sign-in required');

        respond = () => reply(400, { error: 'API key is required', messageKey: 'error_api_key_required' });
        await generate();
        expect(requests).toHaveLength(2);
        expect(popup()).toContain('API key required');

        // Nothing was generated, so the file is still there for another try
        respond = (_url, body) => claudeReply(body);
        await generate();
        expect(quizManager.added).toEqual(names('First', 12));
        expect(generator.batchInfo).toBeNull();
    });

    test.each([
        [400, 'Invalid request. Please check your input'],
        [401, 'Invalid Claude API key'],
        [403, 'Claude refused access']
    ])('status %i is shown and not retried', async (status, message) => {
        type('A text about volcanoes');
        respond = () => reply(status, { error: message, messageKey: 'error_x' });
        await generate();

        expect(requests).toHaveLength(1);
        expect(popup()).toContain(message);
    });

    test('regenerating one Claude question sends no empty key either', async () => {
        type('A text about volcanoes');
        await generator.questionPreview.regenerateWithProvider('claude', 'Generate exactly ONE question', 'multiple-choice').catch(() => {});

        expect(requests[0].body).not.toHaveProperty('apiKey');
    });
});
