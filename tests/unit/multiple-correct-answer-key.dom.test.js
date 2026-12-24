/**
 * @jest-environment jsdom
 *
 * The editor saves the key of a multiple-correct question as `correctIndices`
 * only. The reveal payload, the saved results and the full-quiz preview read
 * only `correctAnswers`, so the key was empty in all three.
 */

import { QuizGame } from '../../public/js/core/app.js';
import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { createQuestionElement } from '../../public/js/utils/question-utils.js';
import { QuestionTypeRegistry } from '../../public/js/utils/question-type-registry.js';
import { resolveCorrectAnswerLabel } from '../../public/js/utils/results-viewer/answer-format.js';
import { dom } from '../../public/js/utils/dom.js';

jest.mock('../../services/atomic-write', () => ({
    atomicWriteFile: jest.fn().mockResolvedValue(undefined)
}));

const fs = require('fs');
const { atomicWriteFile } = require('../../services/atomic-write');
const { buildCorrectAnswerData } = require('../../services/question-flow-service');
const { Game } = require('../../services/game');
const { ResultsService } = require('../../services/results-service');
const { questionSchema } = require('../../services/validation-schemas');

const logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Fill the real editor template and read it back through the save path. */
function editorQuestions() {
    const el = createQuestionElement();
    document.body.appendChild(el);
    el.querySelector('.question-text').value = 'Pick two';
    el.querySelector('.question-type').value = 'multiple-correct';
    QuestionTypeRegistry.populateQuestion('multiple-correct', el, {
        options: ['A', 'B', 'C'], correctIndices: [0, 2]
    });
    return QuizManager.prototype.collectQuestions.call(Object.create(QuizManager.prototype));
}

describe('answer key of a multiple-correct question made in the editor', () => {
    beforeEach(() => {
        dom.clearCache();
        document.body.innerHTML = '';
        atomicWriteFile.mockClear();
    });

    afterEach(() => jest.restoreAllMocks());

    test('reveal payload', () => {
        const question = questionSchema.parse(editorQuestions()[0]);
        expect(buildCorrectAnswerData(question)).toMatchObject({
            correctAnswers: [0, 2],
            correctOption: 'A, C'
        });
    });

    test('correctIndices wins over correctAnswers, as in the scorer', () => {
        const data = buildCorrectAnswerData({
            type: 'multiple-correct', options: ['A', 'B', 'C'], correctIndices: [1], correctAnswers: [0]
        });
        expect(data.correctAnswers).toEqual([1]);
        expect(data.correctOption).toBe('B');
    });

    test('saved results, read back by the CSV export and the results viewer', async () => {
        jest.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
        const game = new Game('h', { title: 'T', questions: editorQuestions() }, logger, {}, {});
        await game.saveResults();

        const [question] = JSON.parse(atomicWriteFile.mock.calls[0][1]).questions;
        expect(question.correctAnswers).toEqual([0, 2]);
        expect(new ResultsService(logger)._formatCorrectAnswer(question)).toBe('A, C');
        expect(resolveCorrectAnswerLabel(question)).toBe('A, C');
    });

    test('full-quiz preview', () => {
        const questions = editorQuestions();
        document.body.innerHTML = '<div id="preview-modal-overlay"><div id="quiz-preview-container"></div></div>';
        QuizGame.prototype.showQuizPreview.call({
            quizManager: { collectQuestions: () => questions },
            mathRenderer: { formatCodeBlocks: s => s, renderMathJax() {} }
        });
        const marked = Array.from(document.querySelectorAll('.preview-option'))
            .map(o => o.classList.contains('correct'));
        expect(marked).toEqual([true, false, true]);
    });
});
