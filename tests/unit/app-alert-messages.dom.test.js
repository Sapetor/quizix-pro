/**
 * @jest-environment jsdom
 *
 * translationManager.showAlert takes (type, message). app.js passed only a
 * translation key, so the toast received an undefined message and showed
 * nothing: an image over 5 MB was refused without a word.
 */

import { QuizGame } from '../../public/js/core/app.js';
import { translationManager } from '../../public/js/utils/translation-manager.js';
import { toastNotifications } from '../../public/js/utils/toast-notifications.js';
import { dom } from '../../public/js/utils/dom.js';

const shownToasts = () => Array.from(document.querySelectorAll('.toast'))
    .map(t => `${t.className.match(/toast-(error|info|success)/)[1]}: ${t.querySelector('.toast-message').textContent}`);

function fileInput(file) {
    document.body.insertAdjacentHTML('beforeend',
        '<div class="question-item"><div class="image-upload"><input type="file"></div></div>');
    const input = document.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [file] });
    return input;
}

describe('image and results errors reach the user', () => {
    beforeEach(() => {
        dom.clearCache();
        document.body.innerHTML = '';
        toastNotifications.container = null;
        toastNotifications.initializeContainer();
        jest.spyOn(translationManager, 'getTranslationSync').mockImplementation(key => `[${key}]`);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete global.fetch;
        delete window.resultsViewer;
    });

    test('an image over 5 MB', async () => {
        const input = fileInput({ name: 'a.png', type: 'image/png', size: 5 * 1024 * 1024 + 1 });
        await QuizGame.prototype.uploadImage.call({}, input);
        expect(shownToasts()).toEqual(['error: [image_too_large]']);
    });

    test('a file that is not an image', async () => {
        const input = fileInput({ name: 'a.pdf', type: 'application/pdf', size: 10 });
        await QuizGame.prototype.uploadImage.call({}, input);
        expect(shownToasts()).toEqual(['error: [please_select_image]']);
    });

    test('a failed upload', async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, statusText: 'x' });
        const input = fileInput(new window.File(['x'], 'a.png', { type: 'image/png' }));
        await QuizGame.prototype.uploadImage.call({}, input);
        expect(shownToasts()).toEqual(['error: [image_upload_failed]']);
    });

    test('a dropped file that is not an image', () => {
        document.body.insertAdjacentHTML('beforeend',
            '<div id="host-container"><div class="image-upload"></div></div>');
        QuizGame.prototype.initializeImageDragDrop.call({});
        const drop = new Event('drop', { bubbles: true });
        drop.dataTransfer = { files: [{ name: 'a.pdf', type: 'application/pdf' }] };
        document.querySelector('.image-upload').dispatchEvent(drop);
        expect(shownToasts()).toEqual(['error: [please_select_image]']);
    });

    test('a results viewer that fails to open', async () => {
        window.resultsViewer = { showModal: () => { throw new Error('x'); } };
        await QuizGame.prototype.openResultsViewer.call({});
        expect(shownToasts()).toEqual(['error: [results_viewer_failed]']);
    });
});
