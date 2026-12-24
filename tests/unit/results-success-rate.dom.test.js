/**
 * @jest-environment jsdom
 *
 * One definition of a success rate everywhere: each player is measured over the
 * non-poll questions that at least one player in the game answered, and a player
 * who gave no answer to such a question counts as wrong. The browser and the
 * server compute it separately, so every fixture runs through both.
 */

import { calculateAverageScore } from '../../public/js/utils/results-viewer/results-filter-manager.js';
import { renderParticipantsList } from '../../public/js/utils/results-viewer/results-renderer.js';
import { ResultsExporter } from '../../public/js/utils/results-viewer/results-exporter.js';
import {
    calculateQuestionAnalytics,
    reconstructQuestionsFromResults,
    createSuccessRateChart,
    createTimeVsSuccessChart
} from '../../public/js/utils/results-viewer/results-analytics.js';
import { resultsManagerService } from '../../public/js/services/results-manager-service.js';

const { ResultsService } = require('../../services/results-service.js');
const service = new ResultsService({ debug() {}, info() {}, error() {}, warn() {} });

const right = { answer: 1, isCorrect: true, points: 100, timeMs: 1000 };
const wrong = { answer: 0, isCorrect: false, points: 0, timeMs: 1000 };
const vote = { answer: true, isCorrect: null, isPoll: true, points: 0, timeMs: 1000 };
const unflaggedVote = { answer: true, isCorrect: false, points: 0, timeMs: 1000 };

const mc = n => ({ text: `Q${n}`, type: 'multiple-choice', options: ['a', 'b'], correctAnswer: 1 });
const poll = n => ({ text: `Q${n}`, type: 'true-false', isPoll: true });
const game = (questions, answersByPlayer) => ({
    quizTitle: 'T',
    gamePin: '123456',
    questions,
    results: answersByPlayer.map((answers, i) => ({ name: `P${i + 1}`, score: 0, answers }))
});

// [name, result, per-player percentages, overall percentage]
const CASES = [
    ['short array', game([mc(1), mc(2)], [[right, right], [right]]), [100, 50], 75],
    ['null slot', game([mc(1), mc(2)], [[right, right], [null, right]]), [100, 50], 75],
    ['hole from a sparse array', game([mc(1), mc(2)], [[right, right], [, right]]), [100, 50], 75],
    ['player without answers', game([mc(1)], [[right], []]), [100, 0], 50],
    ['answers field missing', game([mc(1)], [[right], undefined]), [100, 0], 50],
    ['question nobody answered', game([mc(1), mc(2)], [[right, null], [wrong, null]]), [100, 0], 50],
    ['poll', game([mc(1), poll(2)], [[right, vote], [right, null]]), [100, 100], 100],
    ['poll flagged only on the question', game([mc(1), poll(2)], [[right, unflaggedVote]]), [100], 100],
    ['no question data, first player left early', game(undefined, [[wrong], [right, vote, right]]), [0, 100], 50],
    ['no question data', game(undefined, [[right, vote, right], [wrong]]), [100, 0], 50],
    ['nothing graded', game([poll(1)], [[vote]]), [0], 0]
];

/** Rendered participant percentages, in player order. */
function participantPercentages(result) {
    const el = document.createElement('div');
    el.innerHTML = renderParticipantsList(result.results, () => '', () => '', result.questions);
    return [...el.querySelectorAll('.participant-percentage')].map(e => parseInt(e.textContent, 10));
}

/** Run the Excel export against a stand-in for SheetJS and return its sheets. */
async function excelSheets(result) {
    const sheets = [];
    global.XLSX = {
        utils: { book_new: () => ({}), aoa_to_sheet: rows => { sheets.push(rows); return {}; }, book_append_sheet() {} },
        writeFile() {}
    };
    await new ResultsExporter().exportToExcel(result);
    delete global.XLSX;
    return sheets;
}

/** Run the PDF export against a stand-in for jsPDF and return the text it drew. */
async function pdfTexts(result) {
    const texts = [];
    const doc = new Proxy({}, {
        get: (_t, prop) => {
            if (prop === 'text') return text => texts.push(text);
            if (prop === 'internal') return { pageSize: { getWidth: () => 210 }, getNumberOfPages: () => 1 };
            return () => {};
        }
    });
    window.jspdf = { jsPDF: function() { return doc; } };
    await new ResultsExporter().exportToPDF(result);
    delete window.jspdf;
    return texts;
}

describe.each(CASES)('%s', (_name, result, perPlayer, overall) => {
    test('participant rows', () => {
        expect(participantPercentages(result)).toEqual(perPlayer);
    });

    test('list badge is the same on the server and in the browser', () => {
        expect(service._computeAverageScore(result.results, result.questions)).toBe(overall);
        expect(calculateAverageScore(result)).toBe(overall);
    });

    test('header average over loaded results', () => {
        expect(resultsManagerService.calculateSummaryStats([result]).averageScore).toBe(overall);
    });

    test('Excel player rows and summary', async () => {
        const questions = result.questions || reconstructQuestionsFromResults(result.results);
        const sheets = await excelSheets({ ...result, questions });
        expect(sheets[2].slice(1).map(row => parseFloat(row[5]))).toEqual(perPlayer);
        expect(sheets[0][8][1]).toBe(`${overall.toFixed(1)}%`);
    });

    test('PDF and analytics summary', async () => {
        const questions = result.questions || reconstructQuestionsFromResults(result.results);
        const texts = await pdfTexts({ ...result, questions });
        expect(texts).toContain(`analytics_avg_success_rate: ${overall.toFixed(1)}%`);
    });
});

test('the CSV summary reports the same rate as the PDF, to one decimal', async () => {
    const result = game([mc(1)], [[right], [right], [wrong]]);
    expect(service._generateAnalyticsCSV(result)).toContain('"Overall Success Rate","66.7%"');
    expect(await pdfTexts(result)).toContain('analytics_avg_success_rate: 66.7%');
});

describe('poll rows in the exports', () => {
    // P1 voted (flag only on the question, as in older files), P2 did not
    const result = game([poll(1), mc(2), mc(3)], [[unflaggedVote, right, null], [null, wrong, null]]);
    const csvRow = n => service._generateAnalyticsCSV(result).split('\n')[n].split(',');

    test('analytics CSV: no rate, no hardest player, no wrong answer, no verdict', () => {
        const row = csvRow(1);
        expect(row.slice(-5)).toEqual(['N/A', '1.0', '0', '"N/A"', '"N/A"']);
        expect([row[6], row[10]]).toEqual(['–', '–']);
    });

    test('analytics CSV: a question nobody answered has no rate either', () => {
        expect(csvRow(3).slice(-5)).toEqual(['N/A', '0', '0', '"N/A"', '"N/A"']);
    });

    test('analytics CSV: a graded question keeps its columns', () => {
        expect(csvRow(2).slice(-5)).toEqual(['50.0%', '1.0', '100', '"P2"', '"""a"" (1 players)"']);
    });

    test('simple CSV gives no verdict on the vote', () => {
        expect(service._generateSimpleCSV(result).split('\n')[1]).toContain('"N/A",1,0');
    });

    test('Excel and PDF show N/A', async () => {
        const sheets = await excelSheets(result);
        expect(sheets[1].slice(1).map(row => row[4])).toEqual(['N/A', '50.0%', 'analytics_unanswered']);
        const texts = await pdfTexts(result);
        expect(texts).toContain('N/A');
        expect(texts).not.toContain('0%');
    });
});

test('polls are not plotted as 0% success', () => {
    document.body.innerHTML = '<canvas id="success-rate-chart"></canvas><canvas id="time-vs-success-scatter"></canvas>';
    global.Chart = function(_ctx, config) { this.config = config; };
    const analytics = calculateQuestionAnalytics(game([poll(1), mc(2)], [[vote, right]]));
    expect(createSuccessRateChart(analytics).config.data.labels).toEqual(['Q2']);
    const points = createTimeVsSuccessChart(analytics).config.data.datasets.flatMap(d => d.data);
    expect(points.map(p => p.questionNumber)).toEqual([2]);
    delete global.Chart;
});
