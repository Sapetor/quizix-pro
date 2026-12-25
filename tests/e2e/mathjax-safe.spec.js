// @ts-check
const { test, expect } = require('@playwright/test');

/**
 * Formulas come from quiz authors, imported files and AI models. TeX has commands
 * that set links, styles, classes and ids; none of them may reach the page.
 *
 * Run: PW_PORT=3511 npx playwright test tests/e2e/mathjax-safe.spec.js --project=chromium --reporter=line
 */

const HOSTILE = [
    '\\href{javascript:alert(1)}{x}',
    '\\style{position:fixed;inset:0}{x}',
    '\\class{hidden}{x}',
    '\\cssId{game-pin}{x}',
    '\\bbox[position:fixed;inset:0]{x}',
    '\\mmlToken{mi}[href="javascript:alert(1)"]{x}',
    '\\mmlToken{mi}[style="position:fixed;inset:0"]{x}',
    '\\mmlToken{mi}[class="hidden"]{x}',
    '\\mmlToken{mi}[id="game-pin"]{x}',
];
const ORDINARY = [
    '\\frac{a}{b} + \\sqrt{2}', '\\color{red}{x}', '\\ce{H2O}', '\\cancel{x}', '\\bbox[yellow,5px]{x}', '\\mathbb{R}',
    '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
];

test('formulas cannot add links, styles, classes or ids to the page', async ({ page }) => {
    await page.goto('/');
    await page.waitForFunction(() => window['mathJaxReady']);

    const typeset = (formulas) => page.evaluate(async (list) => {
        const results = [];
        for (const tex of list) {
            const el = document.createElement('div');
            el.textContent = `$${tex}$`;
            document.body.append(el);
            await window['MathJax'].typesetPromise([el]);
            results.push({
                tex,
                rendered: el.querySelectorAll('mjx-container').length,
                errors: el.querySelectorAll('mjx-merror, [data-mjx-error]').length,
                injected: el.querySelectorAll('a[href^="javascript"], [style*="fixed"], .hidden, #game-pin').length,
            });
        }
        return results;
    }, formulas);

    for (const { tex, injected } of await typeset(HOSTILE)) {
        expect.soft(injected, tex).toBe(0);
    }
    for (const { tex, ...result } of await typeset(ORDINARY)) {
        expect.soft(result, tex).toEqual({ rendered: 1, errors: 0, injected: 0 });
    }
});
