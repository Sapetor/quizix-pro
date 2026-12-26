/**
 * @jest-environment jsdom
 *
 * Statistics per question and the comparison of two sessions. Expected values
 * are worked out by hand, or come from scipy/statsmodels where noted
 * (tests/fixtures/item-analysis-reference.py).
 */

import {
    analyzeItems, wilsonInterval, proportionChange, meanChange, compareSessions
} from '../../public/js/utils/results-viewer/item-analysis.js';
import {
    getAskedPlayers, getGradedQuestionIndices, getOverallSuccessRate, countGradedAnswers
} from '../../public/js/utils/results-viewer/answer-format.js';

const reference = require('../fixtures/item-analysis-reference.json');
const { ResultsService } = require('../../services/results-service');

const MC = (text, extra = {}) => ({ text, type: 'multiple-choice', options: ['a', 'b', 'c', 'd'], correctAnswer: 0, ...extra });
const pick = (option, key = 0) => ({ answer: option, translatedAnswer: option, isCorrect: option === key, points: 0, timeMs: 1000 });
const right = pick(0);
const wrong = pick(1);

describe('who is counted for a question', () => {
    const questions = [MC('q1'), MC('q2'), MC('q3'), MC('q4', { endedBy: 'aborted' })];
    const results = [
        { name: 'Ana', shown: [0, 1, 2, 3], answers: [right, right, null, right] },
        { name: 'Ben', shown: [0, 1, 2, 3], answers: [wrong] },   // saw all, answered one
        { name: 'Cleo', shown: [1, 2], answers: [null, right] }   // joined at the second question
    ];
    const game = { questions, results };
    const service = new ResultsService({ debug() {}, error() {} });
    const names = (index) => getAskedPlayers(game, index).map(p => p.name);

    test('students who had it on screen, answered or not', () => {
        expect([0, 1, 2].map(names)).toEqual([['Ana', 'Ben'], ['Ana', 'Ben', 'Cleo'], ['Ana', 'Ben', 'Cleo']]);
    });

    test('of a question cut off by the end of the game, only those who answered', () => {
        expect(names(3)).toEqual(['Ana']);
    });

    test('a question shown to all and answered by nobody is graded', () => {
        expect(getGradedQuestionIndices(game)).toEqual([0, 1, 2, 3]);
    });

    test('the success rate counts them once each, on the server as well', () => {
        // correct: q1 1 of 2, q2 2 of 3, q3 0 of 3, q4 1 of 1
        expect(getOverallSuccessRate(game)).toBeCloseTo(4 / 9 * 100, 10);
        expect(service._computeSuccessRate(results, questions)).toBeCloseTo(4 / 9 * 100, 10);
    });

    test('a student is graded on the questions they were asked', () => {
        const counts = countGradedAnswers(game);
        expect(results.map(p => counts.get(p)))
            .toEqual([{ graded: 4, correct: 3 }, { graded: 3, correct: 0 }, { graded: 2, correct: 1 }]);
    });

    test('files without that record: everybody, once somebody answered', () => {
        const old = { questions: questions.slice(0, 3), results: results.map(({ name, answers }) => ({ name, answers: answers.slice(0, 3) })) };
        expect([0, 1, 2].map(i => getAskedPlayers(old, i).length)).toEqual([3, 3, 0]);
        expect(getOverallSuccessRate(old)).toBe(50);
        expect(service._computeSuccessRate(old.results, old.questions)).toBe(50);
    });
});

describe('intervals', () => {
    test.each(reference.wilson)('Wilson interval for %j', ({ correct, n, low, high }) => {
        const interval = wilsonInterval(correct, n);
        expect(interval.low).toBeCloseTo(low, 6);
        expect(interval.high).toBeCloseTo(high, 6);
    });

    test('no students, no interval', () => {
        expect(wilsonInterval(0, 0)).toBeNull();
    });

    test.each(reference.newcombe)('change of a proportion %j', ({ first, last, low, high }) => {
        const change = proportionChange(...first, ...last);
        expect(change.low).toBeCloseTo(low, 5);
        expect(change.high).toBeCloseTo(high, 5);
    });

    // The t quantile is an approximation: within 0.05 points here
    test.each(reference.welch)('change of a mean %j', ({ first, last, diff, low, high }) => {
        const change = meanChange(first, last);
        expect(change.diff).toBeCloseTo(diff, 9);
        expect(Math.abs(change.low - low)).toBeLessThan(0.05);
        expect(Math.abs(change.high - high)).toBeLessThan(0.05);
    });

    test('fewer than five students on one side give no change', () => {
        expect(meanChange([50, 60, 70, 80], [50, 60, 70, 80, 90])).toBeNull();
    });
});

describe('question statistics', () => {
    /** Ten students, five questions: answers as option numbers, '-' for none. */
    const classOf = (rows, questions = ['q1', 'q2', 'q3', 'q4', 'q5'].map(t => MC(t))) => ({
        questions,
        results: rows.map((row, s) => ({
            name: `S${s}`, shown: questions.map((_, i) => i),
            answers: [...row].map((c, i) => c === '-' ? null : pick(Number(c), questions[i].correctAnswer))
        }))
    });

    test('matches the reference for discrimination and option means', () => {
        const items = analyzeItems(classOf(reference.items.rows));
        items.forEach((item, i) => {
            const expected = reference.items.questions[i];
            expect(item.discrimination).toBeCloseTo(expected.discrimination, 9);
            expect(item.options.map(o => o.count)).toEqual(expected.counts);
            item.options.forEach((o, k) => {
                if (expected.restMeans[k] === null) expect(o.restMean).toBeNull();
                else expect(o.restMean).toBeCloseTo(expected.restMeans[k], 9);
            });
        });
    });

    test('counts students without an answer as not correct', () => {
        const [item] = analyzeItems(classOf(['00000', '-0000', '10000', '-0000']));
        expect(item).toMatchObject({ asked: 4, answered: 2, correct: 1, successRate: 25 });
        expect(item.options.map(o => [o.value, o.isKey, o.count])).toEqual([[0, true, 1], [1, false, 1], [2, false, 0], [3, false, 0]]);
    });

    test('gives no discrimination with too few students, too few questions or equal scores', () => {
        const rows = ['00000', '10000', '01000', '00100', '00010', '00001', '11000', '00110', '00011'];
        expect(analyzeItems(classOf(rows))[0].discrimination).toBeNull();
        expect(analyzeItems(classOf([...rows, '11111']))[0].discrimination).not.toBeNull();
        const short = ['q1', 'q2', 'q3', 'q4'].map(t => MC(t));
        expect(analyzeItems(classOf([...rows, '11111'].map(r => r.slice(0, 4)), short))[0].discrimination).toBeNull();
        expect(analyzeItems(classOf(Array(12).fill('00000')))[0].discrimination).toBeNull();
    });

    // Strong students (right on q2-q5) chose option 2; the key says 0
    const miskeyed = ['20000', '20000', '20000', '20000', '20000', '20001', '01111', '01110', '11101', '31011'];

    test('asks to check the key when stronger students agree on another option', () => {
        const items = analyzeItems(classOf(miskeyed));
        expect(items[0].betterOption).toBe(2);
        expect(items.slice(1).map(i => i.betterOption)).toEqual([null, null, null, null]);
    });

    test('does not ask with nine students', () => {
        expect(analyzeItems(classOf(miskeyed.slice(1)))[0].betterOption).toBeNull();
    });

    test('a hard question that strong students get right is not suspect', () => {
        const rows = ['00000', '00000', '00000', '10001', '10010', '11100', '11110', '11011', '11111', '11101'];
        expect(analyzeItems(classOf(rows))[0].betterOption).toBeNull();
    });

    test('true/false, several correct options and partial credit', () => {
        const answers = [
            { answer: true, isCorrect: true, timeMs: 1 },
            { answer: [2, 0], translatedAnswer: [2, 0], isCorrect: true, timeMs: 1 },
            { answer: [1, 0, 2], isCorrect: false, partialScore: 0.25, timeMs: 1 },
            { answer: 4, isCorrect: true, timeMs: 1 }
        ];
        const items = analyzeItems({
            questions: [
                { text: 'tf', type: 'true-false', correctAnswer: true },
                { text: 'mc', type: 'multiple-correct', options: ['a', 'b', 'c'], correctAnswers: [0, 2] },
                { text: 'o', type: 'ordering', options: ['a', 'b', 'c'], correctOrder: [0, 1, 2] },
                { text: 'n', type: 'numeric', correctAnswer: 4 }
            ],
            results: [{ name: 'A', answers }]
        });
        expect(items[0].options.map(o => [o.value, o.isKey, o.count])).toEqual([[true, true, 1], [false, false, 0]]);
        expect(items[1].options.map(o => [o.isKey, o.count])).toEqual([[true, 1], [false, 0], [true, 1]]);
        expect(items.slice(2).map(i => i.options)).toEqual([null, null]);
        expect(items.map(i => i.chance)).toEqual([50, null, null, null]);
    });

    test('a poll has counts and no verdict; an unreached question has nothing', () => {
        const items = analyzeItems({
            questions: [MC('poll', { isPoll: true }), MC('later')],
            results: [{ name: 'A', answers: [{ answer: 1, isPoll: true, timeMs: 1 }] }, { name: 'B', answers: [] }]
        });
        expect(items[0]).toMatchObject({ asked: 2, answered: 1, successRate: null, interval: null, discrimination: null });
        expect(items[0].options.map(o => [o.isKey, o.count])).toEqual([[false, 0], [false, 1], [false, 0], [false, 0]]);
        expect(items[1]).toMatchObject({ asked: 0, answered: 0, successRate: null, interval: null });
    });
});

describe('comparing sessions', () => {
    const session = (order, rows) => ({
        questions: order.map(t => MC(t)),
        results: rows.map((row, s) => ({ name: `S${s}`, answers: order.map(t => row[t]) }))
    });
    /** n students; share[t] of them get question t right */
    const klass = (order, n, share) => session(order, Array.from({ length: n }, (_, s) =>
        Object.fromEntries(order.map(t => [t, s < Math.round(share[t] * n) ? right : wrong]))));

    test('pairs questions by content when their order was shuffled', () => {
        const first = klass(['A', 'B', 'C'], 20, { A: 0.9, B: 0.5, C: 0.2 });
        const last = klass(['C', 'A', 'B'], 20, { A: 0.9, B: 0.5, C: 0.9 });
        const { questions } = compareSessions([first, last]);
        expect(questions.map(q => [q.text, q.first.successRate, q.last.successRate, q.clear]))
            .toEqual([['A', 90, 90, false], ['B', 50, 50, false], ['C', 20, 90, true]]);
    });

    test('compares only questions in all sessions with the same options and key', () => {
        const first = klass(['A', 'B', 'C', 'D'], 20, { A: 0.5, B: 0.5, C: 0.5, D: 0.5 });
        const last = klass(['A', 'B', 'C', 'E'], 20, { A: 0.5, B: 0.5, C: 0.5, E: 1 });
        last.questions[1].options = ['a', 'b', 'c', 'new'];
        last.questions[2].correctAnswer = 1;
        const { questions, total, sessionRates, direction } = compareSessions([first, last]);
        expect(questions.map(q => q.text)).toEqual(['A']);
        expect(total).toBe(4);
        expect(sessionRates).toEqual([50, 50]);
        expect(direction).toBe('unclear');
    });

    test('calls a change only when the interval leaves zero out', () => {
        const order = ['A', 'B', 'C', 'D'];
        const all = (v) => Object.fromEntries(order.map(t => [t, v]));
        const small = compareSessions([klass(order, 20, all(0.5)), klass(order, 20, all(0.55))]);
        expect(small.change.diff).toBeCloseTo(5, 9);
        expect(small.direction).toBe('unclear');
        const large = (a, b) => compareSessions([klass(order, 40, all(a)), klass(order, 40, all(b))]).direction;
        expect([large(0.2, 0.9), large(0.9, 0.2)]).toEqual(['improving', 'declining']);
    });

    test('says so when nothing can be compared', () => {
        const result = compareSessions([klass(['A'], 6, { A: 1 }), klass(['B'], 6, { B: 1 })]);
        expect(result).toMatchObject({ questions: [], change: null, direction: 'unclear', sessionRates: [null, null] });
    });

    test('pairs repeated questions one to one', () => {
        const first = klass(['A', 'A'], 10, { A: 1 });
        const last = klass(['A'], 10, { A: 1 });
        expect(compareSessions([first, last]).questions).toHaveLength(1);
    });
});
