/**
 * @jest-environment jsdom
 *
 * Characterization tests for the comparison modal builders extracted from
 * results-viewer.js into results-viewer/results-comparison.js. These pin the
 * moved HTML shape (rows, checked-state, escaping, trend formatting) so the
 * mechanical extraction stays behaviour-preserving.
 *
 * getTranslation() returns the key itself when no language pack is loaded, so
 * translated labels appear verbatim (e.g. "compare_btn"), which is stable.
 */

import {
    createComparisonSelectorModal,
    createSessionSelectorModal,
    createComparisonResultsModal,
    signed
} from '../../public/js/utils/results-viewer/results-comparison.js';

describe('createComparisonSelectorModal', () => {
    const quizzes = [
        { title: 'Algebra', sessionCount: 3, totalParticipants: 42 },
        { title: 'Geometry', sessionCount: 2, totalParticipants: 30 }
    ];

    test('renders one row per quiz with meta and compare button', () => {
        const modal = createComparisonSelectorModal(quizzes);
        expect(modal.id).toBe('comparison-selector-modal');
        expect(modal.className).toBe('modal-overlay');

        const items = modal.querySelectorAll('.comparison-quiz-item');
        expect(items).toHaveLength(2);

        const first = items[0];
        expect(first.dataset.quizTitle).toBe('Algebra');
        expect(first.querySelector('.quiz-title').textContent).toBe('Algebra');
        expect(first.querySelector('.quiz-meta').textContent)
            .toContain('3 compare_sessions_count | 42 compare_total_participants');
        expect(first.querySelector('.compare-btn')).not.toBeNull();
    });

    test('escapes quiz titles in both attribute and text', () => {
        const modal = createComparisonSelectorModal([
            { title: '<img src=x onerror=alert(1)>', sessionCount: 1, totalParticipants: 5 }
        ]);
        // No live <img> element injected via the title
        expect(modal.querySelector('img')).toBeNull();
        expect(modal.innerHTML).toContain('&lt;img');
    });
});

describe('createSessionSelectorModal', () => {
    const quiz = {
        sessions: [
            { filename: 's1.json', saved: '2026-01-01', gamePin: '111', participantCount: 4 },
            { filename: 's2.json', saved: '2026-01-02', gamePin: '222', participantCount: 5 },
            { filename: 's3.json', saved: '2026-01-03', gamePin: '333', participantCount: 6 },
            { filename: 's4.json', saved: '2026-01-04', gamePin: '444', participantCount: 7 }
        ]
    };

    test('renders a checkbox per session, first three pre-checked', () => {
        const modal = createSessionSelectorModal('Algebra', quiz);
        expect(modal.id).toBe('session-selector-modal');

        const boxes = modal.querySelectorAll('input[type="checkbox"]');
        expect(boxes).toHaveLength(4);
        expect(boxes[0].checked).toBe(true);
        expect(boxes[1].checked).toBe(true);
        expect(boxes[2].checked).toBe(true);
        expect(boxes[3].checked).toBe(false);
        expect(boxes[0].value).toBe('s1.json');

        expect(modal.querySelector('#run-comparison-btn')).not.toBeNull();
    });

    test('falls back to results length then 0 for participant count', () => {
        const modal = createSessionSelectorModal('Q', {
            sessions: [
                { filename: 'a.json', saved: '2026-01-01', gamePin: '1', results: [{}, {}] },
                { filename: 'b.json', saved: '2026-01-02', gamePin: '2' }
            ]
        });
        const metas = modal.querySelectorAll('.session-meta');
        expect(metas[0].textContent).toContain('2 ');
        expect(metas[1].textContent).toContain('0 ');
    });

    test('shows a quiz title with markup as text', () => {
        const title = '<img src=x onerror=alert(1)>';
        const modal = createSessionSelectorModal(title, quiz);
        expect(modal.querySelector('img')).toBeNull();
        expect(modal.querySelector('.modal-body strong').textContent).toBe(title);
    });

    test('keeps a filename with quotes and markup inside the checkbox value', () => {
        const filename = 'a"><img src=x onerror=alert(1)>.json';
        const modal = createSessionSelectorModal('Q', {
            sessions: [{ filename, saved: '2026-01-01', gamePin: '1' }]
        });
        expect(modal.querySelector('img')).toBeNull();
        expect(modal.querySelector('input[type="checkbox"]').value).toBe(filename);
    });

    test('shows a PIN with markup as text', () => {
        const gamePin = '<img src=x onerror=alert(1)>';
        const modal = createSessionSelectorModal('Q', {
            sessions: [{ filename: 'a.json', saved: '2026-01-01', gamePin }]
        });
        expect(modal.querySelector('img')).toBeNull();
        expect(modal.querySelector('.session-meta').textContent).toContain(gamePin);
    });
});

describe('createComparisonResultsModal', () => {
    const rate = (correct, asked) => ({ correct, asked, successRate: correct / asked * 100 });
    const base = {
        sessionCount: 3,
        averageParticipants: 12,
        direction: 'unclear',
        change: { diff: 4.25, low: -6.2, high: 14.7 },
        total: 5,
        questions: [
            { text: 'Q <b>one</b>', first: rate(2, 20), last: rate(18, 20), change: { diff: 80 }, clear: true },
            { text: 'Q two', first: rate(10, 20), last: rate(9, 20), change: { diff: -5 }, clear: false }
        ]
    };
    const build = (extra) => createComparisonResultsModal('Q', { ...base, ...extra });

    test.each([
        ['improving', '📈'], ['declining', '📉'], ['unclear', '➡️']
    ])('%s: icon, word and the change with its interval', (direction, icon) => {
        const modal = build({ direction });
        expect(modal.id).toBe('comparison-results-modal');
        expect(modal.innerHTML).toContain(icon);
        expect(modal.querySelector('.comparison-change').textContent).toBe(`compare_${direction}: compare_change_range`);
    });

    test('too few students for an interval', () => {
        expect(build({ change: null }).querySelector('.comparison-change').textContent).toBe('analytics_not_enough_data');
    });

    test('lists every compared question and marks only a clear change', () => {
        const rows = [...build().querySelectorAll('.stats-table tbody tr')].map(row =>
            [...row.children].map(cell => cell.textContent));
        expect(rows).toEqual([
            ['Q <b>one</b>', '10% (2/20)', '90% (18/20)', '+80'],
            ['Q two', '50% (10/20)', '45% (9/20)', '-5']
        ]);
        expect([...build().querySelectorAll('.clear-change')].map(cell => cell.textContent)).toEqual(['+80']);
    });

    test('no question in common: no table', () => {
        expect(build({ questions: [] }).querySelector('.stats-table')).toBeNull();
    });

    test('escapes the quiz title in the header', () => {
        const modal = createComparisonResultsModal('<b>x</b>', base);
        expect(modal.querySelector('.modal-header b')).toBeNull();
        expect(modal.innerHTML).toContain('&lt;b&gt;x&lt;/b&gt;');
    });

    test('exposes chart canvas and export button for facade wiring', () => {
        const modal = build();
        expect(modal.querySelector('#comparison-chart')).not.toBeNull();
        expect(modal.querySelector('#export-comparison-pdf')).not.toBeNull();
        expect(modal.querySelectorAll('[data-action="close-comparison"]')).toHaveLength(2);
    });
});

test('signed() shows the sign and never a negative zero', () => {
    expect([3.6, -3.6, 0.2, -0.2].map(signed)).toEqual(['+4', '-4', '0', '0']);
});
