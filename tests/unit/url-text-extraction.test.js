/**
 * Text extraction for "import from URL". It runs in a worker: a page with
 * deeply nested tags used to block the whole server for over 40 seconds.
 */
const path = require('path');
const { extractionBusy, runExtractionWorker } = require('../../utils/extraction-worker');

const WORKER = path.join(__dirname, '../../utils/html-text-worker.mjs');
const extract = (html, timeoutMs = 10000) => runExtractionWorker('client', WORKER, { html }, timeoutMs, 'too slow');
const LONG = 'The quadratic formula gives the roots of any quadratic equation, and the discriminant tells how many are real.';

test('keeps the article, with paragraphs on their own lines', async () => {
    const { title, text } = await extract(`<!doctype html><html><head><title> Algebra &amp; more </title><style>p{}</style></head><body>
        <nav>Home About</nav><div class="wrap"><p>Outside</p></div>
        <article><h1>Roots</h1><p>${LONG}</p><p>If   x &lt; 3 then<br>stop.</p><script>var a = '<p>no</p>';</script></article>
        <footer>Legal</footer></body></html>`);

    expect(title).toBe('Algebra & more');
    expect(text).toBe(`Roots\n${LONG}\nIf x < 3 then\nstop.`);
});

test('uses the whole page when the main element is short, without menus', async () => {
    const { title, text } = await extract(`<body><header><h1>Physics</h1></header><main>Short</main><div class="box sidebar">Links</div><p>${LONG}</p></body>`);

    expect(title).toBe('Physics');
    expect(text).toContain('Short');
    expect(text).toContain(LONG);
    expect(text).not.toMatch(/Links|Physics/);
});

test('reads pages with missing closing tags and plain text', async () => {
    expect((await extract('<p>One<p>Two<li>Three')).text).toBe('One\nTwo\nThree');
    expect(await extract('just text')).toEqual({ title: 'Untitled', text: 'just text' });
});

test.each([
    ['nested', '<div>'.repeat(50000) + 'end'],
    ['nested and skipped', '<nav>'.repeat(50000)],
    ['long', '<p>word</p>'.repeat(100000)]
])('a %s page neither blocks the server nor takes long', async (_, html) => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const outcome = await extract(html, 5000).then(() => 'read', error => error.message);
    clearInterval(timer);

    expect(outcome).toBe('read');
    expect(ticks).toBeGreaterThan(0);
    expect(extractionBusy('client')).toBe(false);
}, 15000);

test('a page that takes too long is given up', async () => {
    await expect(extract('<p>word</p>'.repeat(400000), 5)).rejects.toThrow('too slow');
    expect(extractionBusy('client')).toBe(false);
});

test('one client gets one slot, and two clients take all', async () => {
    const run = (client) => runExtractionWorker(client, WORKER, { html: 'x' }, 10000, 'too slow');
    const first = run('a');
    expect([extractionBusy('a'), extractionBusy('b')]).toEqual([true, false]);
    const second = run('b');
    expect(extractionBusy('c')).toBe(true);
    await Promise.all([first, second]);
    expect(extractionBusy('a')).toBe(false);
});
