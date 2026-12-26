/**
 * @jest-environment jsdom
 *
 * What the analytics window and the exports make of the statistics in
 * item-analysis.js: warnings, concept mastery, the question details, and the
 * CSV with one row per response.
 */

import {
    calculateQuestionAnalytics, calculateConceptMastery, createQuestionDrilldownModal
} from '../../public/js/utils/results-viewer/results-analytics.js';
import { resultsExporter } from '../../public/js/utils/results-viewer/results-exporter.js';
import { resultsManagerService, ResultsManagerService } from '../../public/js/services/results-manager-service.js';

const { ResultsService } = require('../../services/results-service');

const MC = (extra = {}) => ({ text: 'q', type: 'multiple-choice', options: ['a', 'b', 'c', 'd'], correctAnswer: 0, timeLimit: 20, ...extra });
const TF = { text: 'tf', type: 'true-false', correctAnswer: true, timeLimit: 20 };
const record = (answer, isCorrect, seconds = 10) => ({ answer, translatedAnswer: answer, isCorrect, points: isCorrect ? 100 : 0, timeMs: seconds * 1000 });

/** One question answered right by `correct` of `n` students, the others chose b, c, d in turn. */
const oneQuestion = (question, correct, n, seconds) => ({
    questions: [question],
    results: Array.from({ length: n }, (_, i) => {
        const wrongAnswer = question.type === 'true-false' ? false : 1 + i % 3;
        return { name: `S${i}`, answers: [i < correct ? record(question.correctAnswer, true, seconds) : record(wrongAnswer, false, seconds)] };
    })
});
const flags = (result) => calculateQuestionAnalytics(result)[0].problemFlags.map(flag => flag.type);

describe('warnings', () => {
    test('none from fewer than 5 students', () => {
        expect(flags(oneQuestion(MC(), 0, 4))).toEqual([]);
        expect(flags(oneQuestion(MC(), 0, 5))).toContain('low_success');
    });

    test('the limits stay above what guessing gives', () => {
        // 11 of 20 is 55%: close to guessing on true/false, not on four options
        expect(flags(oneQuestion(TF, 11, 20))).toContain('low_success');
        expect(flags(oneQuestion(MC(), 11, 20))).toEqual(['moderate_success']);
        expect(flags(oneQuestion(TF, 14, 20))).toEqual(['moderate_success']);
        expect(flags(oneQuestion(MC(), 14, 20))).toEqual([]);
    });

    test('slow and quick are relative to the time limit', () => {
        const slow = (timeLimit) => flags(oneQuestion(MC({ timeLimit }), 8, 20, 16));
        expect(slow(20)).toContain('time_vs_success');
        expect(slow(30)).not.toContain('time_vs_success');
        const quick = (timeLimit) => flags(oneQuestion(MC({ timeLimit }), 12, 20, 7));
        expect(quick(20)).toContain('quick_wrong');
        expect(quick(10)).not.toContain('quick_wrong');
    });

    test('a probably wrong key is named instead of a misleading option', () => {
        // The 8 best students chose b, the 4 weakest chose the key a
        const result = {
            questions: Array.from({ length: 6 }, () => MC()),
            results: Array.from({ length: 12 }, (_, i) => ({
                name: `S${i}`,
                answers: [i < 8 ? record(1, false) : record(0, true),
                    ...Array.from({ length: 5 }, (_u, q) => i < 8 && (i + q) % 5 ? record(0, true) : record(2, false))]
            }))
        };
        const [analysis] = calculateQuestionAnalytics(result);
        expect(analysis.betterOption).toEqual({ label: 'b', count: 8 });
        expect(analysis.problemFlags.map(flag => flag.type)).toContain('check_key');
        expect(analysis.problemFlags.map(flag => flag.type)).not.toContain('common_wrong_answer');
        expect(analysis.isPotentiallyProblematic).toBe(true);
    });
});

describe('patterns of a real class (2026-08-07)', () => {
    const ORDER = { text: 'o', type: 'ordering', options: ['a', 'b', 'c', 'd'], correctOrder: [0, 1, 2, 3], timeLimit: 60 };
    // The order given by `same` students, and other wrong orders by the rest
    const ordering = (same, others) => ({
        questions: [ORDER],
        results: Array.from({ length: same + others }, (_, i) => ({
            name: `S${i}`, answers: [record(i < same ? [1, 3, 0, 2] : [[3, 1, 0, 2], [2, 3, 1, 0], [3, 2, 1, 0]][i % 3], false, 30)]
        }))
    });

    test('the same order from nearly everybody and nobody right: check the key', () => {
        const [analysis] = calculateQuestionAnalytics(ordering(20, 2));
        expect(analysis.betterOption).toEqual({ label: 'b → d → a → c', count: 20 });
        expect(analysis.problemFlags.map(flag => flag.type)).toEqual(['check_key', 'low_success']);
    });

    test('a frequent wrong order below half of the answers is not a wrong key', () => {
        expect(flags(ordering(9, 11))).not.toContain('check_key');
    });

    test('the same options ticked in another order are the same answer', () => {
        const question = { text: 'm', type: 'multiple-correct', options: ['a', 'b', 'c'], correctAnswers: [0], timeLimit: 60 };
        const results = Array.from({ length: 12 }, (_, i) => ({ name: `S${i}`, answers: [record(i % 2 ? [1, 2] : [2, 1], false, 30)] }));
        expect(calculateQuestionAnalytics({ questions: [question], results })[0].betterOption).toEqual({ label: 'b, c', count: 12 });
    });

    // `answered` of 20 gave an answer, `correct` of them the right one
    const silent = (answered, correct) => {
        const result = oneQuestion(MC({ timeLimit: 40 }), correct, answered, 20);
        const rest = Array.from({ length: 20 - answered }, (_, i) => ({ name: `N${i}`, shown: [0], answers: [] }));
        return { ...result, results: [...result.results.map(player => ({ ...player, shown: [0] })), ...rest] };
    };

    test('many without an answer is its own warning, not a knowledge gap', () => {
        expect(flags(silent(10, 8))).toEqual(['many_unanswered']);
        expect(flags(silent(10, 2))).toEqual(['many_unanswered', 'low_success']);
        expect(flags(silent(15, 14))).toEqual([]);
    });
});

describe('students who did not answer', () => {
    const result = {
        questions: [MC({ concepts: ['c1'] }), MC({ concepts: ['c1', 'c2'] }), MC({ concepts: ['c3'] })],
        results: [
            { name: 'Ana', shown: [0, 1], answers: [record(0, true), record(0, true)] },
            { name: 'Ben', shown: [0, 1], answers: [record(0, true), null] }
        ]
    };

    test('count in the success rate of the question and of its concepts', () => {
        const [, second, third] = calculateQuestionAnalytics(result);
        expect(second).toMatchObject({ asked: 2, answered: 1, successRate: 50, unanswered: false });
        expect(third).toMatchObject({ asked: 0, successRate: 0, unanswered: true });

        const { concepts } = calculateConceptMastery(result);
        expect(concepts.c1.masteryRate).toBe(75);
        expect(concepts.c2.masteryRate).toBe(50);
        expect(concepts.c3).toBeUndefined(); // never shown: nothing measured
    });

    test('get a row in the question details', () => {
        const [, second] = calculateQuestionAnalytics(result);
        const modal = createQuestionDrilldownModal(second, result.questions[1], [record(0, true)]);
        const last = modal.querySelector('.stats-table tbody tr:last-child');
        expect([...last.children].map(cell => cell.textContent)).toEqual(['no_answer', '', '1 (50%)']);
    });

    test('a question that was never shown has no rate in its details', () => {
        const [, , third] = calculateQuestionAnalytics(result);
        const modal = createQuestionDrilldownModal(third, result.questions[2], []);
        expect(modal.querySelector('.drilldown-stats').textContent).toContain('analytics_unanswered');
        expect(modal.querySelector('.drilldown-stats').textContent).not.toContain('%');
        expect(modal.textContent).not.toContain('analytics_common_wrong');
    });
});

test('a question saved with an empty option list has no options and no chance level', () => {
    const [analysis] = calculateQuestionAnalytics(oneQuestion(MC({ options: [] }), 3, 6));
    expect(analysis).toMatchObject({ options: null, chance: null, successRate: 50 });
});

describe('CSV with one row per response', () => {
    const data = {
        schemaVersion: 2, quizTitle: 'Quiz, one', gamePin: '123456', startTime: '2026-12-26T10:00:00.000Z',
        questions: [
            MC({ text: '=1+1', difficulty: 'easy', concepts: ['x', 'y'], endedBy: 'timeout', openMs: 20000 }),
            { text: 'vote', type: 'true-false', isPoll: true, timeLimit: 10, endedBy: 'host', openMs: 5000 },
            MC({ text: 'never shown' })
        ],
        results: [
            { name: 'Ana', shown: [0, 1], fiftyFiftyOn: 0, answers: [{ ...record(1, false, 4.321), doublePointsUsed: true }, { answer: true, isCorrect: null, isPoll: true, points: 0, timeMs: 900 }] },
            { name: 'Ben', shown: [0], fiftyFiftyOn: null, answers: [null] }
        ]
    };
    const service = new ResultsService({ debug() {}, info() {}, error() {}, warn() {} });
    const lines = service._generateResponsesCSV(data).replace('\ufeff', '').trim().split('\n');

    test('a row for each student a question was put to', () => {
        expect(lines).toHaveLength(1 + 3);
        const start = '"Quiz, one","123456","2026-12-26T10:00:00.000Z"';
        expect(lines.slice(1)).toEqual([
            `${start},"Ana",1,"'=1+1","multiple-choice","easy","x; y",20,"a",1,"b",0,,0,4321,1,1,"timeout",20000`,
            `${start},"Ben",1,"'=1+1","multiple-choice","easy","x; y",20,"a",0,,0,,,,,0,"timeout",20000`,
            `${start},"Ana",2,"vote","true-false","","",10,,1,"true",,,0,900,0,0,"host",5000`
        ]);
    });

    test('every row has as many values as the header', () => {
        const width = (line) => line.replace(/"[^"]*"/g, '').split(',').length;
        expect(lines.map(width)).toEqual(lines.map(() => 21));
    });
});

test('the chosen export type reaches the server', async () => {
    const service = new ResultsManagerService();
    service.fetchWithRetry = jest.fn(async () => ({ ok: true }));
    for (const format of ['analytics', 'simple', 'responses']) {
        await service.exportResult('results_123456_1.json', format);
    }
    expect(service.fetchWithRetry.mock.calls.map(([url]) => url.split('?')[1]))
        .toEqual(['type=analytics', 'type=simple', 'type=responses']);
});

test('the download button offers every format, although the list has no answers', async () => {
    const download = jest.spyOn(resultsManagerService, 'downloadResult').mockResolvedValue();
    resultsExporter.showDownloadOptions('results_123456_1.json');
    const modal = document.getElementById('format-selection-modal');
    expect([...modal.querySelectorAll('input')].map(input => [input.value, input.checked]))
        .toEqual([['analytics', true], ['simple', false], ['responses', false]]);

    modal.querySelector('[value="responses"]').checked = true;
    modal.querySelector('#format-download-btn').click();
    expect(document.getElementById('format-selection-modal')).toBeNull();
    expect(download.mock.calls[0].slice(0, 2)).toEqual(['results_123456_1.json', 'responses']);
    download.mockRestore();
});
