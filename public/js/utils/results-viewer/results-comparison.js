/**
 * Results Comparison - Modal HTML/DOM builders for cross-session comparison
 *
 * Pure DOM builders extracted from the ResultsViewer coordinator. Each function
 * returns a fully populated modal element; event wiring and orchestration
 * (data fetching, chart creation) stay in the ResultsViewer facade, mirroring
 * the analytics modal pattern.
 */

import { COLORS } from '../../core/config.js';
import { escapeHtml } from '../dom.js';
import { getTranslation } from '../translation-manager.js';

/**
 * Build the "select a quiz to compare" modal.
 * @param {Array} quizzesWithSessions - Quizzes that have multiple sessions
 * @returns {HTMLElement} Modal overlay element (not yet attached to the DOM)
 */
export function createComparisonSelectorModal(quizzesWithSessions) {
    const modal = document.createElement('div');
    modal.id = 'comparison-selector-modal';
    modal.className = 'modal-overlay';
    modal.style.zIndex = '1050';

    const quizListHtml = quizzesWithSessions.map(quiz => `
        <div class="comparison-quiz-item" data-quiz-title="${escapeHtml(quiz.title)}">
            <div class="quiz-info">
                <div class="quiz-title">${escapeHtml(quiz.title)}</div>
                <div class="quiz-meta">${quiz.sessionCount} ${getTranslation('compare_sessions_count')} | ${quiz.totalParticipants} ${getTranslation('compare_total_participants')}</div>
            </div>
            <button class="btn primary compare-btn">${getTranslation('compare_btn')}</button>
        </div>
    `).join('');

    modal.innerHTML = `
        <div class="modal-content" style="max-width: 600px;">
            <div class="modal-header">
                <h2>${getTranslation('compare_quiz_sessions')}</h2>
                <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">&times;</button>
            </div>
            <div class="modal-body" style="padding: 20px; max-height: 400px; overflow-y: auto;">
                <p style="margin-bottom: 16px; color: #6b7280;">
                    ${getTranslation('compare_select_quiz_desc')}
                </p>
                <div class="comparison-quiz-list">
                    ${quizListHtml}
                </div>
            </div>
            <div class="modal-footer">
                <button class="btn secondary" onclick="this.closest('.modal-overlay').remove()">${getTranslation('close')}</button>
            </div>
        </div>
    `;

    return modal;
}

/**
 * Build the "select sessions" checkbox modal for a specific quiz.
 * @param {string} quizTitle - Title of the quiz
 * @param {Object} quiz - Quiz record with a `sessions` array
 * @returns {HTMLElement} Modal overlay element (not yet attached to the DOM)
 */
export function createSessionSelectorModal(quizTitle, quiz) {
    const modal = document.createElement('div');
    modal.id = 'session-selector-modal';
    modal.className = 'modal-overlay';
    modal.style.zIndex = '1050';

    const sessionListHtml = quiz.sessions.map((session, idx) => {
        const date = new Date(session.saved).toLocaleDateString();
        const participants = session.participantCount ?? session.results?.length ?? 0;
        return `
            <label class="session-checkbox-item">
                <input type="checkbox" value="${escapeHtml(session.filename)}" ${idx < 3 ? 'checked' : ''}>
                <span class="session-info">
                    <span class="session-date">${date}</span>
                    <span class="session-meta">${getTranslation('analytics_pin_label')}: ${escapeHtml(session.gamePin)} | ${participants} ${getTranslation('analytics_participants_label').toLowerCase()}</span>
                </span>
            </label>
        `;
    }).join('');

    modal.innerHTML = `
        <div class="modal-content" style="max-width: 500px;">
            <div class="modal-header">
                <h2>${getTranslation('compare_select_sessions')}</h2>
                <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">&times;</button>
            </div>
            <div class="modal-body" style="padding: 20px;">
                <p style="margin-bottom: 8px;"><strong>${escapeHtml(quizTitle)}</strong></p>
                <p style="margin-bottom: 16px; color: #6b7280; font-size: 0.9rem;">
                    ${getTranslation('compare_select_sessions_desc')}
                </p>
                <div class="session-checkbox-list" style="max-height: 300px; overflow-y: auto;">
                    ${sessionListHtml}
                </div>
            </div>
            <div class="modal-footer">
                <button class="btn secondary" onclick="this.closest('.modal-overlay').remove()">${getTranslation('compare_cancel')}</button>
                <button class="btn primary" id="run-comparison-btn">${getTranslation('compare_selected')}</button>
            </div>
        </div>
    `;

    return modal;
}

/** A difference in points with its sign */
export function signed(points) {
    const rounded = Math.round(points);
    return rounded > 0 ? `+${rounded}` : String(rounded || 0); // || 0 turns -0 into 0
}

/** The change of a mean with its interval, as text */
export function formatChange({ diff, low, high }) {
    return getTranslation('compare_change_range', [signed(diff), signed(low), signed(high)]);
}

/**
 * Build the comparison results modal (summary cards, chart, table of questions).
 * @param {string} quizTitle - Title of the quiz
 * @param {Object} comparisonData - Calculated comparison metrics
 * @returns {HTMLElement} Modal overlay element (not yet attached to the DOM)
 */
export function createComparisonResultsModal(quizTitle, comparisonData) {
    const modal = document.createElement('div');
    modal.id = 'comparison-results-modal';
    modal.className = 'modal-overlay';
    modal.style.zIndex = '1050';

    const { change, direction, questions, total } = comparisonData;
    const trendIcon = { improving: '📈', declining: '📉', unclear: '➡️' }[direction];
    const trendColor = { improving: COLORS.SUCCESS, declining: COLORS.ERROR, unclear: '#6b7280' }[direction];
    const trendText = change
        ? `${getTranslation(`compare_${direction}`)}: ${formatChange(change)}`
        : getTranslation('analytics_not_enough_data');

    const rate = ({ successRate, correct, asked }) => `${successRate.toFixed(0)}% (${correct}/${asked})`;
    const rowsHtml = questions.map(({ text, first, last, change: { diff }, clear }) => `
        <tr>
            <th scope="row">${escapeHtml(text)}</th>
            <td>${rate(first)}</td>
            <td>${rate(last)}</td>
            <td class="${clear ? `clear-change ${diff > 0 ? 'up' : 'down'}` : ''}">${signed(diff)}</td>
        </tr>
    `).join('');

    modal.innerHTML = `
        <div class="modal-content" style="max-width: 800px;">
            <div class="modal-header">
                <h2>${getTranslation('compare_quiz_sessions')}: ${escapeHtml(quizTitle)}</h2>
                <button class="modal-close" data-action="close-comparison">&times;</button>
            </div>
            <div class="modal-body" style="padding: 20px;">
                <div class="comparison-summary" style="display: flex; gap: 20px; margin-bottom: 20px;">
                    <div class="stat-card" style="flex: 1;">
                        <div style="font-size: 2rem;">${comparisonData.sessionCount}</div>
                        <div class="stat-label">${getTranslation('compare_sessions_title')}</div>
                    </div>
                    <div class="stat-card" style="flex: 1;">
                        <div style="font-size: 2rem;">${comparisonData.averageParticipants}</div>
                        <div class="stat-label">${getTranslation('compare_avg_participants')}</div>
                    </div>
                    <div class="stat-card" style="flex: 1; background: ${trendColor}15;">
                        <div style="font-size: 2rem;">${trendIcon}</div>
                        <div class="comparison-change" style="color: ${trendColor};">${escapeHtml(trendText)}</div>
                    </div>
                </div>

                <div class="chart-container" style="height: 300px; margin-bottom: 20px;">
                    <canvas id="comparison-chart"></canvas>
                </div>

                <div class="comparison-questions">
                    <p>${escapeHtml(getTranslation('compare_matched', [questions.length, total]))}</p>
                    ${questions.length > 0 ? `
                        <table class="stats-table">
                            <thead><tr>
                                <th>${getTranslation('question')}</th>
                                <th>${getTranslation('compare_first_session')}</th>
                                <th>${getTranslation('compare_last_session')}</th>
                                <th>${getTranslation('compare_change')}</th>
                            </tr></thead>
                            <tbody>${rowsHtml}</tbody>
                        </table>
                        <p>${escapeHtml(getTranslation('compare_clear_note'))}</p>
                    ` : ''}
                </div>
            </div>
            <div class="modal-footer">
                <button class="btn secondary" data-action="close-comparison">${getTranslation('close')}</button>
                <button class="btn primary" id="export-comparison-pdf">${getTranslation('export_pdf_btn')}</button>
            </div>
        </div>
    `;

    return modal;
}

export default {
    createComparisonSelectorModal,
    createSessionSelectorModal,
    createComparisonResultsModal
};
