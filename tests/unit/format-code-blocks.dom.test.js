/**
 * @jest-environment jsdom
 *
 * Text goes through escapeHtmlPreservingLatex() and then formatCodeBlocks().
 * It must be escaped exactly once: twice shows "&lt;" to players, never lets
 * quiz authors put their own HTML in the page.
 */

import { escapeHtml, escapeHtmlPreservingLatex, formatCodeBlocks } from '../../public/js/utils/dom.js';
import { QuestionTypeRegistry } from '../../public/js/utils/question-type-registry.js';

const show = (text) => {
    const host = document.createElement('div');
    host.innerHTML = formatCodeBlocks(escapeHtmlPreservingLatex(text));
    return host;
};

describe('text is shown as it was typed', () => {
    test.each([
        ['block code', '```cpp\nif (a < b && c > d) cout << "x";\n```', 'pre code', 'if (a < b && c > d) cout << "x";'],
        ['inline code', 'What is `a < b && c`?', 'code', 'a < b && c'],
        ['bold', '**R&D < 5**', 'strong', 'R&D < 5'],
        ['italic', '*R&D < 5*', 'em', 'R&D < 5'],
        ['a typed entity', '`&lt;`', 'code', '&lt;'],
        // $& and $' are special in String.replace()
        ['a dollar before an escaped character', '`cost = \'$\' + "$" + $<x>`', 'code', 'cost = \'$\' + "$" + $<x>'],
        ['two dollars', '`echo $$`', 'code', 'echo $$']
    ])('%s', (_, text, selector, expected) => {
        expect(show(text).querySelector(selector).textContent).toBe(expected);
    });
});

const HOSTILE = '<img src=x onerror=alert(1)>';

describe('quiz authors cannot add HTML', () => {
    const wrapped = [HOSTILE, `\`${HOSTILE}\``, `\`\`\`js\n${HOSTILE}\n\`\`\``, `**${HOSTILE}**`, `*${HOSTILE}*`, `\`\`\`${HOSTILE}\`\`\``];

    test.each(wrapped)('%s', (text) => {
        const host = show(text);
        expect(host.querySelector('img')).toBeNull();
        expect(host.textContent).toContain(HOSTILE);
    });

    const helpers = {
        escapeHtml, escapeHtmlPreservingLatex, formatCodeBlocks,
        translationManager: { getOptionLetter: i => 'ABCD'[i], getTranslationSync: key => key }
    };

    test.each(
        ['multiple-choice', 'multiple-correct', 'ordering'].flatMap(type => [[type, 'renderHostOptions'], [type, 'renderPlayerOptions']])
    )('%s: %s', (type, render) => {
        const container = document.createElement('div');
        container.innerHTML = [0, 1, 2, 3].map(i => `<div class="${type === 'multiple-correct' && render === 'renderPlayerOptions' ? 'checkbox-option' : 'player-option'}" data-option="${i}"></div>`).join('');
        QuestionTypeRegistry[render](type, { type, options: [HOSTILE, `\`${HOSTILE}\``, `**${HOSTILE}**`, '`a < b`'] }, container, helpers);

        expect(container.querySelector('img')).toBeNull();
        expect(container.textContent.split(HOSTILE)).toHaveLength(4);
        expect(container.textContent).toContain('a < b');
    });
});
