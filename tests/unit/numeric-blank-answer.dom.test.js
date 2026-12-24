/**
 * @jest-environment jsdom
 *
 * A numeric question whose answer field is empty has no answer. It must not be
 * read as 0: saving and hosting are refused, while the local draft and the
 * preview keep the field empty.
 */

import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { QuizGame } from '../../public/js/core/app.js';
import { PreviewRenderer } from '../../public/js/ui/modules/preview-renderer.js';
import QuestionTypeRegistry from '../../public/js/utils/question-type-registry.js';
import { createQuestionElement } from '../../public/js/utils/question-utils.js';
import { dom } from '../../public/js/utils/dom.js';
import { getJSON } from '../../public/js/utils/storage-utils.js';
import { translationManager } from '../../public/js/utils/translation-manager.js';

let manager;
let element;
let alert;

beforeEach(() => {
    dom.clearCache();
    localStorage.clear();
    document.body.innerHTML = '<input id="quiz-title" value="T">';
    element = createQuestionElement();
    element.querySelector('.question-text').value = 'How many?';
    element.querySelector('.question-type').value = 'numeric';
    document.body.appendChild(element);
    alert = jest.spyOn(translationManager, 'showAlert').mockImplementation(() => {});
    manager = Object.create(QuizManager.prototype);
    manager.pendingSave = null;
    manager.showSaveQuizModal = jest.fn();
});

afterEach(() => jest.restoreAllMocks());

const setAnswer = value => { element.querySelector('.numeric-answer').value = value; };

test('saving a blank answer is refused with the numeric-answer message', async () => {
    await manager.saveQuiz();

    expect(manager.pendingSave).toBeNull();
    expect(manager.showSaveQuizModal).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('error', expect.stringContaining('invalid_numeric_answer'));
});

test.each([['0', 0], ['-2.5', -2.5]])('a typed %s is saved', async (typed, value) => {
    setAnswer(typed);

    await manager.saveQuiz();

    expect(alert).not.toHaveBeenCalled();
    expect(manager.pendingSave.questions[0].correctAnswer).toBe(value);
});

test('the draft keeps the question and restores the field as empty', () => {
    manager.autoSaveQuiz();

    const [draft] = getJSON('quizAutoSave').questions;
    expect(draft.question).toBe('How many?');

    const restored = createQuestionElement();
    QuestionTypeRegistry.populateQuestion('numeric', restored, draft);
    expect(restored.querySelector('.numeric-answer').value).toBe('');
});

test('hosting a blank answer is refused with the same message', () => {
    const app = Object.create(QuizGame.prototype);
    app.quizManager = manager;
    app.socketManager = { createGame: jest.fn() };
    window.matchMedia = () => ({ matches: false });

    app.startHosting();
    delete window.matchMedia;

    expect(app.socketManager.createGame).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('error', expect.stringContaining('invalid_numeric_answer'));
});

test('the phone preview empties its field when the answer is deleted', () => {
    document.body.insertAdjacentHTML('beforeend', `
        <div id="mobile-preview-answer-area"><div class="preview-numeric hidden">
            <div id="mobile-preview-numeric"><input type="number"></div>
        </div></div>`);
    const input = document.querySelector('#mobile-preview-numeric input');
    const render = () => PreviewRenderer.prototype.renderMobileNumericPreview(
        QuestionTypeRegistry.extractData('numeric', element).correctAnswer);

    setAnswer('42');
    render();
    expect(input.value).toBe('42');

    setAnswer('');
    render();
    expect(input.value).toBe('');
});
