/**
 * Results Viewer - Coordinator for viewing and managing quiz results
 * Provides a modal interface accessible from the toolbar
 *
 * This module coordinates between specialized sub-modules:
 * - ResultsRenderer: HTML generation and templates
 * - ResultsFilterManager: Filtering, sorting, and utilities
 * - ResultsExporter: Export and download functionality
 * - ResultsAnalytics: Analytics calculation and visualization
 */

import { translationManager, getTranslation, showErrorAlert, showSuccessAlert } from './translation-manager.js';
import { logger, TIMING } from '../core/config.js';
import { resultsManagerService, hostTokenHeaders, isAccessDenied } from '../services/results-manager-service.js';
import { APIHelper } from './api-helper.js';
import { SwipeToDelete } from './swipe-to-delete.js';
import { bindElement, dom, show, hide } from './dom.js';
import {
    openModal,
    closeModal,
    bindOverlayClose,
    bindEscapeClose,
    createModalBindings,
    getModal
} from './modal-utils.js';

// Import specialized modules
import {
    renderResultsList,
    renderParticipantsList,
    createAnalyticsUnavailableModal
} from './results-viewer/results-renderer.js';

import {
    calculateAverageScore,
    filterAndSortResults,
    formatDate,
    formatTime,
    getScoreClass,
    getQuizzesWithMultipleSessions
} from './results-viewer/results-filter-manager.js';

import { resultsExporter } from './results-viewer/results-exporter.js';

import {
    calculateQuestionAnalytics,
    getQuizSummaryStats,
    reconstructQuestionsFromResults,
    createAnalyticsModal,
    createSuccessRateChart,
    createTimeVsSuccessChart,
    switchAnalyticsTab,
    createQuestionDrilldownModal,
    createComparisonChart,
    calculateComparativeMetrics,
    calculateConceptMastery,
    createConceptMasteryChart
} from './results-viewer/results-analytics.js';

import {
    createComparisonSelectorModal,
    createSessionSelectorModal,
    createComparisonResultsModal
} from './results-viewer/results-comparison.js';

export class ResultsViewer {
    constructor() {
        this.filteredResults = null;
        this.currentDetailResult = null;
        this.listShown = false; // list or error rendered since the last loadResults()

        // Store modal binding handlers for cleanup
        this.modalHandlers = {
            resultsOverlay: null,
            resultsEscape: null,
            detailOverlay: null,
            detailEscape: null
        };

        this.swipeToDelete = new SwipeToDelete({
            deleteThreshold: 100,
            revealThreshold: 60,
            maxSwipeDistance: 120,
            onDelete: (filename) => this.handleSwipeDelete(filename)
        });

        this.initializeEventListeners();

        resultsManagerService.addListener((event, data) => {
            this.handleServiceUpdate(event, data);
        });

        logger.debug('ResultsViewer initialized');
    }

    // ========================================
    // Service Event Handling
    // ========================================

    handleServiceUpdate(event, data) {
        switch (event) {
            case 'loadingStart':
                this.showLoading();
                break;
            case 'loadingEnd':
                this.hideLoading();
                break;
            case 'resultsUpdated':
                this.onResultsUpdated(data);
                break;
            case 'error':
                this.showError(isAccessDenied(data)
                    ? getTranslation('error_access_forbidden')
                    : `${getTranslation('results_failed_load')}: ${data.message}`);
                break;
            case 'downloadComplete':
                showSuccessAlert(`${getTranslation('results_downloaded')}: ${data.downloadFilename}`);
                break;
            case 'resultDeleted':
                this.onResultDeleted(data);
                break;
        }
    }

    onResultsUpdated(results) {
        this.filteredResults = [...results];
        this.updateSummaryStats();
        if (results.length === 0) {
            this.renderResults(); // filterResults() leaves the list alone when there is nothing to filter
        } else {
            this.filterResults();
        }
    }

    onResultDeleted(filename) {
        if (this.filteredResults) {
            this.filteredResults = this.filteredResults.filter(r => r.filename !== filename);
            this.updateSummaryStats();
            this.renderResults();
        }

        if (this.currentDetailResult?.filename === filename) {
            this.hideDetailModal();
        }
    }

    // ========================================
    // Event Listeners
    // ========================================

    initializeEventListeners() {
        bindElement('close-results-viewer', 'click', () => this.hideModal());
        bindElement('close-result-detail', 'click', () => this.hideDetailModal());
        bindElement('search-results', 'input', () => this.filterResults());
        bindElement('sort-results', 'change', () => this.filterResults());
        bindElement('refresh-results', 'click', () => this.refreshResults());
        bindElement('download-result-csv', 'click', () => this.downloadCurrentResult());
        bindElement('delete-result', 'click', () => this.deleteCurrentResult());
        bindElement('view-result-analytics', 'click', () => this.showCurrentResultAnalytics());

        // Delegated action-button handler bound ONCE on the persistent #results-list
        // container (it survives re-renders that only replace innerHTML). Binding it here
        // instead of per-render avoids listener accumulation on every search keystroke.
        bindElement('results-list', 'click', (e) => {
            const actionBtn = e.target.closest('[data-action]');
            if (!actionBtn) return;

            const action = actionBtn.dataset.action;
            const filename = actionBtn.dataset.filename;

            switch (action) {
                case 'analytics':
                    this.showQuestionAnalytics(this.filteredResults.find(r => r.filename === filename));
                    break;
                case 'download':
                    this.showDownloadOptions(filename);
                    break;
                case 'delete':
                    this.quickDelete(filename);
                    break;
            }
        });

        // Setup modal bindings using modal-utils
        const resultsModal = getModal('results-viewing-modal');
        const detailModal = getModal('result-detail-modal');

        if (resultsModal) {
            this.modalHandlers.resultsOverlay = bindOverlayClose(resultsModal, () => this.hideModal());
            this.modalHandlers.resultsEscape = bindEscapeClose(resultsModal, () => this.hideModal());
        }

        if (detailModal) {
            this.modalHandlers.detailOverlay = bindOverlayClose(detailModal, () => this.hideDetailModal());
            this.modalHandlers.detailEscape = bindEscapeClose(detailModal, () => this.hideDetailModal());
        }
    }

    // ========================================
    // Modal Management
    // ========================================

    async showModal() {
        const modal = getModal('results-viewing-modal');
        if (!modal) {
            showErrorAlert(getTranslation('results_viewer_not_available'));
            return;
        }

        logger.debug('Opening results viewing modal');
        openModal(modal, { lockScroll: false });
        await this.loadResults();
        this.initSwipeToDelete();
    }

    hideModal() {
        const modal = getModal('results-viewing-modal');
        if (modal) {
            closeModal(modal, { unlockScroll: false });
        }
        this.swipeToDelete?.resetAllItems();
    }

    showDetailModal(result) {
        this.currentDetailResult = result;
        const modal = getModal('result-detail-modal');
        if (modal) {
            this.populateDetailModal(result);
            openModal(modal, { lockScroll: false });
        }
    }

    showDetailModalByFilename(filename) {
        const result = this.filteredResults?.find(r => r.filename === filename);
        if (result) {
            this.showDetailModal(result);
        } else {
            logger.warn('Result not found for filename:', filename);
        }
    }

    hideDetailModal() {
        const modal = getModal('result-detail-modal');
        if (modal) {
            closeModal(modal, { unlockScroll: false });
        }
        this.currentDetailResult = null;
    }

    // ========================================
    // Data Loading
    // ========================================

    async loadResults() {
        this.listShown = false;
        try {
            const results = await resultsManagerService.fetchResults();
            logger.debug(`Loaded ${results.length} results`);
            // A request ends with a service event that has already filled the
            // list (or shown an error); a cached return sends no event.
            if (!this.listShown) {
                this.hideLoading();
                this.onResultsUpdated(results);
            }
        } catch (error) {
            logger.error('Error loading results:', error);
            // No host token and not signed in: say so instead of leaving the
            // list blank or letting the rejection go unhandled.
            this.showError(isAccessDenied(error)
                ? getTranslation('error_access_forbidden')
                : getTranslation('results_failed_load'));
        }
    }

    async refreshResults() {
        try {
            await resultsManagerService.fetchResults(true);
            showSuccessAlert(getTranslation('results_refreshed_success'));
        } catch (error) {
            logger.error('Error refreshing results:', error);
            showErrorAlert(isAccessDenied(error)
                ? getTranslation('error_access_forbidden')
                : getTranslation('results_failed_refresh'));
        }
    }

    // ========================================
    // UI State Management
    // ========================================

    showLoading() {
        const loadingEl = dom.get('results-loading');
        if (loadingEl) {
            show(loadingEl, 'visible-flex');
        }
    }

    hideLoading() {
        const loadingEl = dom.get('results-loading');
        if (loadingEl) {
            hide(loadingEl);
        }
    }

    showError(message) {
        this.listShown = true;
        const resultsList = dom.get('results-list');
        if (resultsList) {
            resultsList.innerHTML = `
                <div class="empty-results empty-state">
                    <div class="empty-state-illustration">
                        <svg viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <path d="M60 20L15 100h90L60 20z" fill="currentColor" opacity="0.1" stroke="currentColor" stroke-width="2.5" opacity="0.5"/>
                            <line x1="60" y1="45" x2="60" y2="70" stroke="currentColor" stroke-width="4" stroke-linecap="round" opacity="0.7"/>
                            <circle cx="60" cy="82" r="3" fill="currentColor" opacity="0.7"/>
                            <circle cx="25" cy="95" r="2" fill="currentColor" opacity="0.3"/>
                            <circle cx="95" cy="95" r="2" fill="currentColor" opacity="0.3"/>
                        </svg>
                    </div>
                    <h4>${getTranslation('error')}</h4>
                    <p>${message}</p>
                </div>
            `;
        }
    }

    updateSummaryStats() {
        if (!this.filteredResults) return;

        const stats = resultsManagerService.calculateSummaryStats(this.filteredResults);

        this.updateStatElement('total-quizzes', stats.totalQuizzes);
        this.updateStatElement('total-participants', stats.totalParticipants);
        this.updateStatElement('avg-score', `${stats.averageScore}%`);
    }

    updateStatElement(id, value) {
        const el = dom.get(id);
        if (el) {
            el.textContent = value;
        }
    }

    // ========================================
    // Filtering and Rendering
    // ========================================

    filterResults() {
        const allResults = Array.from(resultsManagerService.resultsCache.values());
        if (!allResults.length) return;

        const searchTerm = dom.get('search-results')?.value.toLowerCase() || '';
        const sortBy = dom.get('sort-results')?.value || 'date-desc';

        this.filteredResults = filterAndSortResults(allResults, searchTerm, sortBy);
        this.renderResults();
    }

    renderResults() {
        this.listShown = true;
        const resultsList = dom.get('results-list');
        if (!resultsList) return;

        resultsList.innerHTML = renderResultsList(
            this.filteredResults,
            calculateAverageScore,
            formatDate
        );

        this.attachResultItemListeners(resultsList);

        if (this.swipeToDelete) {
            this.swipeToDelete.refresh();
        }
    }

    attachResultItemListeners(resultsList) {
        resultsList.querySelectorAll('.result-item').forEach(item => {
            item.addEventListener('click', (e) => {
                if (!e.target.closest('.result-actions') && !e.target.closest('.swipe-delete-action')) {
                    const filename = item.dataset.filename;
                    const result = this.filteredResults.find(r => r.filename === filename);
                    if (result) {
                        this.showDetailModal(result);
                    }
                }
            });

            const deleteAction = item.querySelector('.swipe-delete-action');
            if (deleteAction) {
                deleteAction.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const filename = item.dataset.filename;
                    if (filename) {
                        this.handleSwipeDelete(filename);
                    }
                });
            }
        });
    }

    initSwipeToDelete() {
        const resultsList = dom.get('results-list');
        if (resultsList) {
            this.swipeToDelete.init(resultsList, '.result-item');
        }
    }

    // ========================================
    // Detail Modal
    // ========================================

    async populateDetailModal(result) {
        let fullResult = result;
        if (!result.results && result.filename) {
            try {
                const response = await fetch(APIHelper.getApiUrl(`api/results/${encodeURIComponent(result.filename)}`), {
                    headers: hostTokenHeaders(result.filename)
                });
                if (response.ok) {
                    fullResult = await response.json();
                    fullResult.filename = result.filename;
                }
            } catch (error) {
                logger.error('Error fetching detailed results:', error);
            }
        }

        const untitledQuiz = translationManager.getTranslationSync('untitled_quiz') || 'Untitled Quiz';
        const unknown = translationManager.getTranslationSync('unknown') || 'Unknown';

        const titleEl = dom.get('result-detail-title');
        if (titleEl) titleEl.textContent = `${fullResult.quizTitle || untitledQuiz} - ${getTranslation('results_title_suffix')}`;

        const quizTitleEl = dom.get('detail-quiz-title');
        if (quizTitleEl) quizTitleEl.textContent = fullResult.quizTitle || untitledQuiz;

        const gamePinEl = dom.get('detail-game-pin');
        if (gamePinEl) gamePinEl.textContent = fullResult.gamePin || unknown;

        const dateEl = dom.get('detail-date');
        if (dateEl) dateEl.textContent = formatDate(fullResult.saved);

        const participantsEl = dom.get('detail-participants');
        if (participantsEl) participantsEl.textContent = fullResult.results?.length || 0;

        const avgScoreEl = dom.get('detail-avg-score');
        if (avgScoreEl) avgScoreEl.textContent = `${calculateAverageScore(fullResult)}%`;

        const participantResults = dom.get('participant-results');
        if (!participantResults) return;

        participantResults.innerHTML = renderParticipantsList(
            fullResult.results,
            getScoreClass,
            formatTime,
            fullResult.questions
        );
    }

    // ========================================
    // Delete Operations
    // ========================================

    async handleSwipeDelete(filename) {
        if (!await translationManager.showConfirm('confirm_delete_result')) {
            this.swipeToDelete.refresh();
            return;
        }

        try {
            logger.debug(`Swipe deleting result: ${filename}`);
            await resultsManagerService.deleteResult(filename);
        } catch (error) {
            logger.error('Error deleting result via swipe:', error);
            showErrorAlert(getTranslation('results_failed_delete'));
            this.swipeToDelete.refresh();
        }
    }

    async quickDelete(filename) {
        if (!await translationManager.showConfirm('confirm_delete_result')) {
            return;
        }

        try {
            logger.debug(`Deleting result: ${filename}`);
            await resultsManagerService.deleteResult(filename);
        } catch (error) {
            logger.error('Error deleting result:', error);
            showErrorAlert(getTranslation('results_failed_delete'));
        }
    }

    async deleteCurrentResult() {
        if (!this.currentDetailResult) return;
        await this.quickDelete(this.currentDetailResult.filename);
        this.hideDetailModal();
    }

    // ========================================
    // Download Operations
    // ========================================

    async quickDownload(filename, format = null) {
        await resultsExporter.downloadResult(filename, format);
    }

    async showDownloadOptions(filename) {
        await resultsExporter.showDownloadOptions(filename, this.filteredResults);
    }

    async downloadCurrentResult() {
        if (!this.currentDetailResult) return;
        await this.quickDownload(this.currentDetailResult.filename);
    }

    // ========================================
    // Analytics
    // ========================================

    /**
     * Open analytics for the result currently shown in the detail modal.
     */
    async showCurrentResultAnalytics() {
        if (!this.currentDetailResult) return;
        await this.showQuestionAnalytics(this.currentDetailResult);
    }

    async showQuestionAnalytics(result) {
        try {
            this.showLoading();

            let fullResult = result;
            // Fetch full data if missing results OR questions (list API may only include partial data)
            if ((!result.results || !result.questions) && result.filename) {
                try {
                    const response = await fetch(APIHelper.getApiUrl(`api/results/${encodeURIComponent(result.filename)}`), {
                        headers: hostTokenHeaders(result.filename)
                    });
                    if (response.ok) {
                        fullResult = await response.json();
                        fullResult.filename = result.filename;
                    } else {
                        throw new Error(`Failed to fetch results: ${response.status}`);
                    }
                } catch (error) {
                    logger.error('Error fetching detailed results for analytics:', error);
                    this.hideLoading();
                    this.showError(getTranslation('results_failed_load_detailed'));
                    return;
                }
            }

            let questions = fullResult.questions || fullResult.questionMetadata || [];
            const results = fullResult.results || [];

            if (questions.length === 0 && results.length > 0) {
                questions = reconstructQuestionsFromResults(results);
                if (questions.length > 0) {
                    logger.debug(`Reconstructed ${questions.length} questions from results`);
                    fullResult.questions = questions;
                } else {
                    this.hideLoading();
                    this.showAnalyticsUnavailableModal(fullResult);
                    return;
                }
            } else if (questions.length === 0) {
                this.hideLoading();
                this.showAnalyticsUnavailableModal(fullResult);
                return;
            }

            if (results.length === 0) {
                this.hideLoading();
                this.showError(getTranslation('results_no_player_data_analytics'));
                return;
            }

            const questionAnalytics = calculateQuestionAnalytics(fullResult);
            const summaryStats = getQuizSummaryStats(questionAnalytics);

            this.hideLoading();
            this.displayAnalyticsModal(fullResult, questionAnalytics, summaryStats);

        } catch (error) {
            logger.error('Error in showQuestionAnalytics:', error);
            this.hideLoading();
            this.showError(getTranslation('results_failed_generate_analytics_detail'));
        }
    }

    displayAnalyticsModal(result, analytics, summary) {
        // Calculate concept mastery data
        const conceptData = calculateConceptMastery(result);

        const modal = createAnalyticsModal(result, analytics, summary, conceptData);
        document.body.appendChild(modal);

        // Store data for drill-down access
        this.currentAnalyticsData = {
            result,
            analytics,
            summary,
            conceptData
        };

        // Attach tab switching handlers
        modal.querySelectorAll('.analytics-tabs .tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const tabName = btn.dataset.tab;
                switchAnalyticsTab(e, tabName);
            });
        });

        // Attach question drill-down handlers
        modal.querySelectorAll('.question-analytics-item.clickable').forEach(item => {
            item.addEventListener('click', () => {
                const questionIndex = parseInt(item.dataset.questionIndex, 10);
                this.showQuestionDrilldown(questionIndex);
            });
        });

        // Attach export handlers
        const exportCsvBtn = modal.querySelector('[data-action="export-analytics"]');
        if (exportCsvBtn) {
            exportCsvBtn.addEventListener('click', () => {
                this.exportAnalyticsReport(exportCsvBtn.dataset.filename);
            });
        }

        const exportPdfBtn = modal.querySelector('[data-action="export-pdf"]');
        if (exportPdfBtn) {
            exportPdfBtn.addEventListener('click', () => {
                this.exportCurrentToPDF(exportPdfBtn.dataset.filename);
            });
        }

        const exportExcelBtn = modal.querySelector('[data-action="export-excel"]');
        if (exportExcelBtn) {
            exportExcelBtn.addEventListener('click', () => {
                this.exportCurrentToExcel(exportExcelBtn.dataset.filename);
            });
        }

        // Destroy Chart.js instances when the modal closes, then remove it
        modal._charts = [];
        modal._closed = false;
        let bindings = null;
        const closeAnalytics = () => {
            if (modal._closed) return;
            modal._closed = true;
            bindings?.cleanup();
            modal._charts.forEach(chart => chart?.destroy());
            modal.remove();
        };

        modal.querySelectorAll('[data-action="close-analytics"]').forEach(btn => {
            btn.addEventListener('click', closeAnalytics);
        });
        bindings = createModalBindings(modal, closeAnalytics);

        // Setup toggle for study suggestions (independent of chart creation)
        const toggle = modal.querySelector('#show-study-suggestions');
        const insightsContent = modal.querySelector('#concept-insights-content');
        if (toggle && insightsContent) {
            toggle.addEventListener('change', () => {
                if (toggle.checked) {
                    show(insightsContent, 'visible-flex');
                } else {
                    hide(insightsContent);
                }
            });
        }

        // Create charts after modal is in DOM. If the user closed it first,
        // skip creation — charts built into a detached canvas are never destroyed.
        setTimeout(() => {
            if (modal._closed) return;

            modal._charts = [
                createSuccessRateChart(analytics),
                createTimeVsSuccessChart(analytics)
            ].filter(Boolean);

            // Create concept mastery chart if concepts data exists
            if (conceptData?.hasConcepts) {
                const conceptChart = createConceptMasteryChart('concept-mastery-chart', conceptData);
                if (conceptChart) modal._charts.push(conceptChart);
            }
        }, TIMING.DOM_UPDATE_DELAY);
    }

    /**
     * Show drill-down modal for a specific question
     * @param {number} questionIndex - Index of the question in analytics array
     */
    showQuestionDrilldown(questionIndex) {
        if (!this.currentAnalyticsData) {
            logger.warn('No analytics data available for drill-down');
            return;
        }

        const { result, analytics } = this.currentAnalyticsData;
        const questionAnalysis = analytics[questionIndex];

        if (!questionAnalysis) {
            logger.warn('Question not found at index:', questionIndex);
            return;
        }

        // Get player answers for this question. A saved answer of `0` (option A)
        // or `false` is a real response, so test for presence, not truthiness.
        const playerAnswers = [];
        if (result.results) {
            result.results.forEach(player => {
                const answer = player.answers?.[questionIndex];
                if (answer !== undefined && answer !== null) {
                    playerAnswers.push(answer);
                }
            });
        }

        // Get original question data if available
        const question = result.questions?.[questionIndex] || null;

        const drilldownModal = createQuestionDrilldownModal(questionAnalysis, question, playerAnswers);
        document.body.appendChild(drilldownModal);
    }

    showAnalyticsUnavailableModal(result) {
        const modal = createAnalyticsUnavailableModal(result);
        document.body.appendChild(modal);

        // Attach view basic results handler
        const viewBasicBtn = modal.querySelector('[data-action="view-basic"]');
        if (viewBasicBtn) {
            viewBasicBtn.addEventListener('click', () => {
                this.showDetailModalByFilename(viewBasicBtn.dataset.filename);
                modal.remove();
            });
        }
    }

    switchAnalyticsTab(event, tabName) {
        switchAnalyticsTab(event, tabName);
    }

    async exportAnalyticsReport(filename) {
        await resultsExporter.exportAnalyticsReport(filename);
    }

    // ========================================
    // PDF Export
    // ========================================

    /**
     * Export current result to PDF
     * @param {Object} resultData - Full result data object
     */
    async exportToPDF(resultData) {
        await resultsExporter.exportToPDF(resultData);
    }

    /**
     * Fetch full result data if the result lacks question details
     * @param {string} filename - Result filename
     * @returns {Object|null} Full result data, or null if not found
     */
    async fetchFullResultData(filename) {
        const result = this.filteredResults?.find(r => r.filename === filename);
        if (!result) {
            showErrorAlert(getTranslation('results_not_found'));
            return null;
        }

        if (result.questions || !result.filename) return result;

        try {
            const response = await fetch(APIHelper.getApiUrl(`api/results/${encodeURIComponent(result.filename)}`), {
                headers: hostTokenHeaders(result.filename)
            });
            if (response.ok) {
                const fullResult = await response.json();
                fullResult.filename = result.filename;
                return fullResult;
            }
        } catch (error) {
            logger.error('Error fetching full results:', error);
        }

        return result;
    }

    /**
     * Export current analytics view to PDF
     * @param {string} filename - Result filename
     */
    async exportCurrentToPDF(filename) {
        try {
            this.showLoading();
            const fullResult = await this.fetchFullResultData(filename);
            this.hideLoading();
            if (fullResult) await resultsExporter.exportToPDF(fullResult);
        } catch (error) {
            logger.error('Error exporting to PDF:', error);
            this.hideLoading();
            showErrorAlert(getTranslation('results_failed_export_pdf'));
        }
    }

    /**
     * Export current analytics view to Excel
     * @param {string} filename - Result filename
     */
    async exportCurrentToExcel(filename) {
        try {
            this.showLoading();
            const fullResult = await this.fetchFullResultData(filename);
            this.hideLoading();
            if (fullResult) await resultsExporter.exportToExcel(fullResult);
        } catch (error) {
            logger.error('Error exporting to Excel:', error);
            this.hideLoading();
            showErrorAlert(getTranslation('results_failed_export_excel'));
        }
    }

    // ========================================
    // Comparative Analysis
    // ========================================

    /**
     * Show comparison modal for quizzes with multiple sessions
     */
    showComparisonSelector() {
        const allResults = Array.from(resultsManagerService.resultsCache.values());
        const quizzesWithSessions = getQuizzesWithMultipleSessions(allResults);

        if (quizzesWithSessions.length === 0) {
            showErrorAlert(getTranslation('results_no_multi_sessions'));
            return;
        }

        this.displayComparisonSelectorModal(quizzesWithSessions);
    }

    /**
     * Display the comparison selector modal
     * @param {Array} quizzesWithSessions - Array of quizzes that have multiple sessions
     */
    displayComparisonSelectorModal(quizzesWithSessions) {
        const existingModal = dom.get('comparison-selector-modal');
        if (existingModal) {
            existingModal.remove();
        }

        const modal = createComparisonSelectorModal(quizzesWithSessions);
        document.body.appendChild(modal);

        // Attach handlers
        modal.querySelectorAll('.compare-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const quizTitle = e.target.closest('.comparison-quiz-item').dataset.quizTitle;
                modal.remove();
                this.showSessionSelector(quizTitle, quizzesWithSessions);
            });
        });
    }

    /**
     * Show session selector for a specific quiz
     * @param {string} quizTitle - Title of the quiz
     * @param {Array} quizzesWithSessions - Full quiz list for lookup
     */
    showSessionSelector(quizTitle, quizzesWithSessions) {
        const quiz = quizzesWithSessions.find(q => q.title === quizTitle);
        if (!quiz) return;

        const existingModal = dom.get('session-selector-modal');
        if (existingModal) {
            existingModal.remove();
        }

        const modal = createSessionSelectorModal(quizTitle, quiz);
        document.body.appendChild(modal);

        // Attach compare handler
        modal.querySelector('#run-comparison-btn').addEventListener('click', async () => {
            const selectedFilenames = Array.from(modal.querySelectorAll('input[type="checkbox"]:checked'))
                .map(cb => cb.value);

            if (selectedFilenames.length < 2) {
                showErrorAlert(getTranslation('compare_min_sessions'));
                return;
            }

            if (selectedFilenames.length > 5) {
                showErrorAlert(getTranslation('compare_max_sessions'));
                return;
            }

            modal.remove();
            await this.runComparison(quizTitle, selectedFilenames);
        });
    }

    /**
     * Run comparison analysis on selected sessions
     * @param {string} quizTitle - Title of the quiz
     * @param {Array} filenames - Array of result filenames to compare
     */
    async runComparison(quizTitle, filenames) {
        try {
            this.showLoading();

            // Fetch full data for each session
            const resultsPromises = filenames.map(async (filename) => {
                try {
                    const response = await fetch(APIHelper.getApiUrl(`api/results/${encodeURIComponent(filename)}`), {
                        headers: hostTokenHeaders(filename)
                    });
                    if (response.ok) {
                        const data = await response.json();
                        data.filename = filename;
                        return data;
                    }
                } catch (error) {
                    logger.error(`Error fetching ${filename}:`, error);
                }
                return null;
            });

            const results = (await Promise.all(resultsPromises)).filter(r => r !== null);

            if (results.length < 2) {
                this.hideLoading();
                showErrorAlert(getTranslation('results_not_enough_comparison'));
                return;
            }

            // Calculate comparative metrics
            const comparisonData = calculateComparativeMetrics(results);

            this.hideLoading();

            if (!comparisonData) {
                showErrorAlert(getTranslation('results_failed_comparison_data'));
                return;
            }

            this.displayComparisonResults(quizTitle, comparisonData);

        } catch (error) {
            logger.error('Error running comparison:', error);
            this.hideLoading();
            showErrorAlert(getTranslation('results_failed_comparison'));
        }
    }

    /**
     * Display comparison results modal
     * @param {string} quizTitle - Title of the quiz
     * @param {Object} comparisonData - Calculated comparison metrics
     */
    displayComparisonResults(quizTitle, comparisonData) {
        const existingModal = dom.get('comparison-results-modal');
        if (existingModal) {
            existingModal._charts?.forEach(chart => chart?.destroy());
            existingModal.remove();
        }

        const modal = createComparisonResultsModal(quizTitle, comparisonData);
        document.body.appendChild(modal);

        // Destroy Chart.js instance when the modal closes, then remove it
        modal._charts = [];
        modal.querySelectorAll('[data-action="close-comparison"]').forEach(btn => {
            btn.addEventListener('click', () => {
                modal._charts.forEach(chart => chart?.destroy());
                modal.remove();
            });
        });

        // Create chart after modal is in DOM
        setTimeout(() => {
            const comparisonChart = createComparisonChart('comparison-chart', comparisonData.sessions);
            if (comparisonChart) modal._charts.push(comparisonChart);
        }, TIMING.DOM_UPDATE_DELAY);

        // Attach PDF export handler
        modal.querySelector('#export-comparison-pdf').addEventListener('click', async () => {
            await resultsExporter.exportComparisonToPDF(comparisonData, quizTitle);
        });
    }
}

// Create and export singleton instance
export const resultsViewer = new ResultsViewer();

// Make available globally for onclick handlers
window.resultsViewer = resultsViewer;

export default resultsViewer;
