/**
 * @jest-environment jsdom
 *
 * Formulas in the AI preview are typeset every time a card is drawn.
 */

jest.mock('../../public/js/utils/simple-mathjax-service.js', () => ({
    simpleMathJaxService: { render: jest.fn(async () => {}) }
}));
jest.mock('../../public/js/utils/toast-notifications.js', () => ({
    toastNotifications: { success: jest.fn(), error: jest.fn() }
}));

import { AIQuestionPreview } from '../../public/js/ai/ai-question-preview.js';
import { buildOptionsHtml, buildQuestionCardHtml } from '../../public/js/ai/generator-templates.js';
import { simpleMathJaxService } from '../../public/js/utils/simple-mathjax-service.js';
import { dom } from '../../public/js/utils/dom.js';

const question = (text) => ({
    question: text, type: 'multiple-choice', options: ['$a$', '$b$', '$c$', '$d$'], correctAnswer: 0, explanation: 'Because $a$'
});

let preview, typeset;

beforeEach(() => {
    document.body.innerHTML = '<div id="question-preview-modal"><div id="question-preview-list"></div></div>';
    dom.clearCache();
    // What is typeset, and only if it is in the page: MathJax cannot measure it otherwise
    typeset = [];
    simpleMathJaxService.render.mockImplementation(async (elements) => {
        elements.filter(el => el.isConnected).forEach(el => typeset.push(el.textContent));
    });
    preview = new AIQuestionPreview({});
    preview.showQuestionPreview([question('First $x$'), question('Second $y$')]);
});

test('all cards are typeset when the preview opens', () => {
    expect(typeset.join()).toMatch(/First \$x\$[\s\S]*Second \$y\$/);
});

test('a card is typeset again after an edit', () => {
    typeset = [];
    preview.enterEditMode(1);
    document.querySelector('.ai-edit-question').value = 'Edited $z$';
    preview.saveQuestionEdits(1);

    expect(typeset).toEqual([expect.stringContaining('Edited $z$')]);
});

test('a regenerated card is typeset', async () => {
    typeset = [];
    preview.regenerateWithProvider = async () => question('New $n$');
    await preview.regenerateSingleQuestion(0);

    expect(typeset).toEqual([expect.stringContaining('New $n$')]);
});

describe('card markup', () => {
    const card = (q) => {
        const host = document.createElement('div');
        host.innerHTML = buildQuestionCardHtml(q, 0, buildOptionsHtml(q));
        return host;
    };

    test('code is kept away from MathJax and shown unchanged', () => {
        const text = 'With $n$ items, what does `$a < $b` do?\n```php\nif ($a) { $b = 1; }\n```';
        const host = card({ ...question(text), options: ['`$x + $y`', '$c$', 'c', 'd'] });

        const field = host.querySelector('.ai-preview-question-text');
        expect(field.textContent).toBe(text);
        expect([...field.querySelectorAll('.tex2jax_ignore')].map(el => el.textContent))
            .toEqual(['`$a < $b`', '```php\nif ($a) { $b = 1; }\n```']);
        expect(host.querySelector('.ai-option-text .tex2jax_ignore').textContent).toBe('`$x + $y`');
    });

    test('the explanation is one element next to its icon', () => {
        const host = card(question('Q'));
        const box = host.querySelector('.ai-preview-explanation');

        expect([...box.childNodes].filter(n => n.textContent.trim()).length).toBe(2);
        expect(box.lastElementChild.textContent).toBe('Because $a$');
    });

    test('markup in the texts, also inside code, stays text', () => {
        const hostile = '`<img src=x>` <img src=x>';
        const host = card({ ...question(hostile), options: [hostile, 'b', 'c', 'd'], explanation: hostile });

        expect(host.querySelector('img')).toBeNull();
    });
});
