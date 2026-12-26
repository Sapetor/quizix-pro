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
import { ResultsExporter } from '../../public/js/utils/results-viewer/results-exporter.js';

const right = { answer: 1, isCorrect: true, points: 100, timeMs: 1000 };
const wrong = { answer: 0, isCorrect: false, points: 0, timeMs: 1000 };
const vote = { answer: true, isCorrect: null, isPoll: true, points: 0, timeMs: 1000 };
const mc = (text) => ({ text, type: 'multiple-choice', options: ['a', 'b'], correctAnswer: 1 });
const [q1, q2, q3] = ['Q1', 'Q2', 'Q3'].map(mc);
const poll = { text: 'P', type: 'true-false', isPoll: true };

const session = (day, questions, ...answersByPlayer) => ({
    saved: `2026-01-0${day}T10:00:00Z`,
    questions,
    results: answersByPlayer.map((answers, i) => ({ name: `P${i}`, answers }))
});

// Q1 goes from 100% to 50%, Q2 is not reached in the last session, Q3 becomes a poll
const FIRST = session(1, [q1, q2, q3], [right, right, right], [right, right, right]);
const LAST = session(2, [q1, q2, poll], [right, null, vote], [wrong, null, null]);

test('only questions with a rate in every session are compared', () => {
    const { questions, total } = calculateComparativeMetrics([FIRST, LAST]);
    expect(questions.map(q => [q.text, q.first.successRate, q.last.successRate])).toEqual([['Q1', 100, 50]]);
    expect(total).toBe(2); // the poll is not counted
});

test('sessions are ordered by date, whatever order they arrive in', () => {
    const { questions, sessions } = calculateComparativeMetrics([LAST, FIRST]);
    expect(questions[0].change.diff).toBe(-50);
    expect(sessions.map(s => s.successRate)).toEqual([100, 50]);
});

test('too few students: no change is claimed', () => {
    expect(calculateComparativeMetrics([FIRST, LAST])).toMatchObject({ change: null, direction: 'unclear' });
});

test('sessions saved without question data have nothing to compare', () => {
    const metrics = calculateComparativeMetrics([session(1, undefined, [right]), session(2, undefined, [wrong])]);
    expect(metrics).toMatchObject({ questions: [], total: 0, change: null, direction: 'unclear' });
    expect(metrics.sessions.map(s => s.successRate)).toEqual([null, null]);
});

test('the comparison PDF lists the questions, and N/A when none can be compared', async () => {
    const lines = [];
    const doc = new Proxy({}, {
        get: (_doc, name) => name === 'internal'
            ? { pageSize: { getWidth: () => 210 } }
            : (...args) => { if (name === 'text') lines.push(args[0]); }
    });
    window.jspdf = { jsPDF: function() { return doc; } };
    await new ResultsExporter().exportComparisonToPDF(calculateComparativeMetrics([FIRST, LAST]), 'T');
    const rates = () => lines.filter(line => line.startsWith('export_session_label')).map(line => line.split(' | ')[2]);
    expect(rates()).toEqual(['100.0% export_success_rate_label', '50.0% export_success_rate_label']);
    expect(lines).toContain('Q1: 100% - 50% (-50)');

    lines.length = 0;
    await new ResultsExporter().exportComparisonToPDF(
        calculateComparativeMetrics([session(1, [poll], [vote]), session(2, [q1], [right])]), 'T');
    expect(rates()).toEqual(['N/A export_success_rate_label', 'N/A export_success_rate_label']);
    delete window.jspdf;
});

test('the chart has one line, for the questions all sessions share', () => {
    document.body.innerHTML = '<canvas id="c"></canvas>';
    global.Chart = function(_ctx, config) { this.config = config; };
    const { sessions } = calculateComparativeMetrics([FIRST, LAST]);
    expect(createComparisonChart('c', sessions).config.data.datasets.map(d => d.data)).toEqual([[100, 50]]);
    delete global.Chart;
});
