/**
 * @jest-environment jsdom
 *
 * With "Randomize answers" on, `answer` is an index into the order that one
 * player saw and `translatedAnswer` is the same choice in the quiz's own order.
 * Reports must read the second one, and must give one label to a
 * multiple-correct answer whatever order its indices were stored in.
 */

import {
    calculateQuestionAnalytics,
    createQuestionDrilldownModal,
    reconstructQuestionsFromResults
} from '../../public/js/utils/results-viewer/results-analytics.js';

const { ResultsService } = require('../../services/results-service.js');

const MC = { text: 'Capital of France?', type: 'multiple-choice', options: ['London', 'Paris', 'Berlin', 'Madrid'], correctAnswer: 1 };
const MULTI = { text: 'Primes?', type: 'multiple-correct', options: ['2', '4', '3', '9'], correctAnswers: [2, 0] };

const rec = (answer, translatedAnswer, isCorrect) => ({ answer, translatedAnswer, isCorrect, points: isCorrect ? 100 : 0, timeMs: 1000 });

const RESULT = {
    questions: [MC, MULTI],
    results: [
        // Ana and Ben both chose Berlin, at different positions on their screens
        { name: 'Ana', answers: [rec(0, 2, false), rec([0, 1], [2, 0], true)] },
        { name: 'Ben', answers: [rec(3, 2, false), rec([1, 3], [0, 1], false)] },
        { name: 'Cam', answers: [rec(2, 1, true), rec([0, 2], [1, 0], false)] }
    ]
};

describe('answers given to shuffled options', () => {
    test('common wrong answers name the option the player chose', () => {
        const [mc] = calculateQuestionAnalytics(RESULT);
        expect(mc.commonWrongAnswers).toEqual({ Berlin: 2 });
        expect(mc.strugglingPlayers.map(p => p.answer)).toEqual(['Berlin', 'Berlin']);
    });

    test('the same set in a different order is one wrong answer', () => {
        const [, multi] = calculateQuestionAnalytics(RESULT);
        expect(multi.commonWrongAnswers).toEqual({ '2, 4': 2 });
    });

    test('the drill-down marks the row of the correct answer', () => {
        const [, multi] = calculateQuestionAnalytics(RESULT);
        const modal = createQuestionDrilldownModal(multi, MULTI, RESULT.results.map(p => p.answers[1]));
        const rows = [...modal.querySelectorAll('.answer-dist-row')].map(row => [
            row.querySelector('.answer-text').textContent,
            row.querySelector('.answer-bar').classList.contains('correct')
        ]);
        expect(rows).toEqual([['2, 4', false], ['2, 3', true]]);
    });

    test('a correct answer inferred without question data uses the quiz order', () => {
        expect(reconstructQuestionsFromResults(RESULT.results)[0].correctAnswer).toBe(1);
    });

    test('the server CSV groups equal sets too', () => {
        const service = new ResultsService({ debug() {}, info() {}, error() {}, warn() {} });
        const csv = service._generateAnalyticsCSV({ ...RESULT, quizTitle: 'T', gamePin: '123456' });
        expect(csv).toContain('""2, 4"" (2 players)');
    });
});
