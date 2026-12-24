/**
 * @jest-environment jsdom
 *
 * Radio groups in the editor were named after the number of questions at the
 * time of creation. After deleting one question, the next one added reused the
 * name of an existing group, the browser unchecked the existing question's
 * answer, and it was saved as option A.
 *
 * Runs the real load, delete, duplicate, add and AI paths, and the real
 * collection the save uses.
 */

import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { addQuestion } from '../../public/js/utils/question-utils.js';
import { removeQuestion } from '../../public/js/utils/globals.js';
import { initEditorFormChrome } from '../../public/js/ui/editor-form-chrome.js';
import { dom } from '../../public/js/utils/dom.js';

const { saveQuizSchema } = require('../../services/validation-schemas');

const mc = (question) => ({
    type: 'multiple-choice', question, options: ['a', 'b', 'c', 'd'], correctIndex: 2, timeLimit: 30
});

describe('multiple-choice answers when questions are deleted and added', () => {
    let manager;

    const answers = () => saveQuizSchema.parse({ title: 'T', questions: manager.collectQuestions() })
        .questions.map(q => `${q.question}:${'ABCD'[q.correctIndex]}`);
    const groups = () => Array.from(document.querySelectorAll('.question-item'))
        .map(item => item.querySelector('input[type="radio"]').name);
    const deleteFirst = () => removeQuestion(document.querySelector('.question-item .btn-remove'));

    beforeAll(() => {
        document.body.innerHTML = '<button id="editor-duplicate-question"></button>';
        initEditorFormChrome();
    });

    beforeEach(async () => {
        jest.useFakeTimers();
        document.querySelectorAll('.editor-fixture').forEach(el => el.remove());
        document.body.insertAdjacentHTML('beforeend',
            '<div class="editor-fixture"><input id="quiz-title"><div id="questions-container"></div></div>');
        dom.clearCache();

        manager = Object.create(QuizManager.prototype);
        manager.errorHandler = { safeExecute: fn => fn() };
        manager.mathRenderer = { renderMathJaxForEditor() {}, waitForMathJaxReady() {} };
        manager._getAddQuestionFn = () => addQuestion;
        window.game = { quizManager: manager };

        await manager.populateQuizBuilder({ title: 'T', questions: [mc('Q1'), mc('Q2'), mc('Q3')] });
        jest.advanceTimersByTime(1000);
        expect(answers()).toEqual(['Q1:C', 'Q2:C', 'Q3:C']);
        deleteFirst();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        delete window.game;
    });

    test('Duplicate keeps every answer', () => {
        document.getElementById('editor-duplicate-question').click();
        jest.advanceTimersByTime(1000);
        expect(answers()).toEqual(['Q2:C', 'Q2:C', 'Q3:C']);
        expect(new Set(groups()).size).toBe(3);
    });

    test('Add keeps every answer', () => {
        addQuestion();
        jest.advanceTimersByTime(1000);
        expect(answers()).toEqual(['Q2:C', 'Q3:C']);
        // jsdom does not uncheck the other radio on insertion, Chromium does
        expect(new Set(groups()).size).toBe(3);
    });

    test('a question from the AI generator keeps every answer', () => {
        manager.addGeneratedQuestion(mc('AI'));
        jest.advanceTimersByTime(1000);
        expect(answers()).toEqual(['Q2:C', 'Q3:C', 'AI:C']);
    });

    test('group names keep the prefix preview-manager.js matches', () => {
        groups().forEach(name => expect(name).toMatch(/^mc-correct-/));
    });
});
