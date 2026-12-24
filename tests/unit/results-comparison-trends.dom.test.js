/**
 * @jest-environment jsdom
 *
 * A question nobody reached, or a poll, has no success rate. Comparing sessions
 * must leave it out instead of reading it as 0%.
 */

import {
    calculateComparativeMetrics,
    createComparisonChart
} from '../../public/js/utils/results-viewer/results-analytics.js';
import { createComparisonResultsModal } from '../../public/js/utils/results-viewer/results-comparison.js';

const right = { answer: 1, isCorrect: true, points: 100, timeMs: 1000 };
const wrong = { answer: 0, isCorrect: false, points: 0, timeMs: 1000 };
const vote = { answer: true, isCorrect: null, isPoll: true, points: 0, timeMs: 1000 };
const mc = { text: 'Q', type: 'multiple-choice', options: ['a', 'b'], correctAnswer: 1 };
const poll = { text: 'P', type: 'true-false', isPoll: true };

const session = (day, questions, ...answersByPlayer) => ({
    saved: `2026-01-0${day}T10:00:00Z`,
    questions,
    results: answersByPlayer.map((answers, i) => ({ name: `P${i}`, answers }))
});

// Q1 goes from 100% to 50%, Q2 is not reached in the last session, Q3 becomes a poll
const FIRST = session(1, [mc, mc, mc], [right, right, right], [right, right, right]);
const LAST = session(2, [mc, mc, poll], [right, null, vote], [wrong, null, null]);

test('trends leave out questions without a rate in either session', () => {
    const { questionTrends, mostDeclined } = calculateComparativeMetrics([FIRST, LAST]);
    expect(questionTrends.map(t => t.questionNumber)).toEqual([1]);
    expect(mostDeclined).toMatchObject({ questionNumber: 1, trend: -50 });
});

test('a question first reached in the last session is not "most improved"', () => {
    const { questionTrends, mostImproved } = calculateComparativeMetrics([
        session(1, [mc, mc], [wrong, null]), session(2, [mc, mc], [wrong, right])
    ]);
    expect(questionTrends).toHaveLength(1);
    expect(mostImproved).toBeNull();
});

test('a session nobody answered gives no overall trend', () => {
    const metrics = calculateComparativeMetrics([session(1, [mc], [null]), session(2, [mc], [right])]);
    expect(metrics.overallTrend).toBe(0);
    expect(metrics.trendDirection).toBe('stable');
});

test.each([
    ['declining', [null, right], 'compare_declining'],
    ['stable', [right, right], 'compare_stable_performance']
])('with no question trend, the insight matches a %s overall trend', (direction, secondPlayer, key) => {
    // Every answer given is right; only a skipped one can lower the overall rate
    const metrics = calculateComparativeMetrics([
        session(1, [mc, mc], [right, right], [right, right]),
        session(2, [mc, mc], [right, right], secondPlayer)
    ]);
    expect(metrics.trendDirection).toBe(direction);
    const insight = createComparisonResultsModal('T', metrics).querySelector('.comparison-insights p');
    expect(insight.textContent).toBe(key);
});

test('the chart draws a gap for a missing rate', () => {
    document.body.innerHTML = '<canvas id="c"></canvas>';
    global.Chart = function(_ctx, config) { this.config = config; };
    const empty = session(3, [mc, mc, mc], [null, null, null]);
    const { sessions } = calculateComparativeMetrics([FIRST, LAST, empty]);
    const { datasets } = createComparisonChart('c', sessions).config.data;
    expect(datasets.map(d => d.data)).toEqual([
        [100, 50, null], // overall
        [100, 50, null],
        [100, null, null],
        [100, null, null]
    ]);
    delete global.Chart;
});
