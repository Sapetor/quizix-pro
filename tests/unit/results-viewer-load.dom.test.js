/**
 * @jest-environment jsdom
 *
 * Opening the results viewer must render the list once and clear the loading
 * message, whether the results come from a new request, from the service cache
 * (filled by the download tool at the end of a game, before the viewer module
 * is loaded) or from a request that is already running.
 */

const LIST = [
    { filename: 'results_111111_1.json', quizTitle: 'One', gamePin: '111111', participantCount: 1, averageScore: 50, saved: '2026-01-01T10:00:00Z' },
    { filename: 'results_222222_2.json', quizTitle: 'Two', gamePin: '222222', participantCount: 2, averageScore: 70, saved: '2026-01-02T10:00:00Z' }
];

let service;
let renders;

const respondWith = (status, body) => {
    global.fetch = jest.fn(async () => ({ ok: status === 200, status, json: async () => body, text: async () => 'x' }));
};

/** Load the viewer the way the app does: lazily, after the service is in use. */
async function openViewer() {
    const { resultsViewer } = require('../../public/js/utils/results-viewer.js');
    const list = document.getElementById('results-list');
    renders = 0;
    const observer = new window.MutationObserver(records => { renders += records.length; });
    observer.observe(list, { childList: true });
    await resultsViewer.showModal();
    await Promise.resolve();
    observer.disconnect();
    return resultsViewer;
}

const titles = () => [...document.querySelectorAll('#results-list .result-title')].map(e => e.textContent);

/** The loading message is gone from the page, or hidden. */
const loadingCleared = () => document.querySelector('#results-loading:not(.hidden)') === null;

beforeEach(() => {
    jest.resetModules();
    localStorage.clear();
    document.body.innerHTML = `
        <div id="results-viewing-modal"><span id="total-quizzes"></span>
            <div id="results-list"><div id="results-loading">Loading quiz results...</div></div>
        </div>`;
    service = require('../../public/js/services/results-manager-service.js').resultsManagerService;
    respondWith(200, LIST);
});

afterEach(() => { delete global.fetch; });

test('results already cached by the download tool are shown', async () => {
    await service.fetchResults();

    await openViewer();

    expect(titles()).toEqual(['Two', 'One']);
    expect(loadingCleared()).toBe(true);
    expect(renders).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('total-quizzes').textContent).toBe('2');
});

test('a game that ends within the cache time of the previous one is listed', async () => {
    document.body.insertAdjacentHTML('beforeend',
        '<div class="download-results"><select id="results-dropdown"></select><button id="download-selected"></button></div>');
    const { simpleResultsDownloader } = require('../../public/js/utils/simple-results-downloader.js');
    respondWith(200, LIST.slice(0, 1));
    await simpleResultsDownloader.showDownloadTool();

    respondWith(200, LIST);
    await simpleResultsDownloader.showDownloadTool();
    await openViewer();

    expect([...document.querySelectorAll('#results-dropdown option')].map(o => o.value))
        .toEqual(['', ...LIST.map(r => r.filename)]);
    expect(titles()).toEqual(['Two', 'One']);
});

test('a new request renders once', async () => {
    await openViewer();

    expect(titles()).toEqual(['Two', 'One']);
    expect(loadingCleared()).toBe(true);
    expect(renders).toBe(1);
});

test('a request already running renders once when it ends', async () => {
    const running = service.fetchResults();

    await openViewer();
    await running;

    expect(titles()).toEqual(['Two', 'One']);
    expect(loadingCleared()).toBe(true);
    expect(renders).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('a running request that fails leaves the error on screen', async () => {
    respondWith(403, null);
    const running = service.fetchResults().catch(() => {});

    await openViewer();
    await running;

    expect(document.getElementById('results-list').textContent).toContain('error_access_forbidden');
    expect(loadingCleared()).toBe(true);
});

test('a second opening within the cache time renders once again', async () => {
    const viewer = await openViewer();
    const render = jest.spyOn(viewer, 'renderResults');

    await viewer.showModal();

    expect(render).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(['Two', 'One']);
});

test('an empty list shows the "no results" message instead of nothing', async () => {
    respondWith(200, []);

    await openViewer();

    expect(document.getElementById('results-list').textContent).toContain('results_no_results_title');
    expect(renders).toBe(1);
});
