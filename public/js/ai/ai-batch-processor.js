/**
 * AI Batch Processor Module
 * Handles batch processing for AI question generation
 *
 * Extracted from generator.js for better maintainability
 */

import { logger } from '../core/config.js';
import { showAlert } from '../utils/translation-manager.js';
import { unifiedErrorHandler as errorHandler } from '../utils/unified-error-handler.js';

/** Shortest pause between two batches */
const BATCH_DELAY_MS = 2000;

/** Shortest time between two batch starts: the server allows 10 AI requests per minute */
const BATCH_INTERVAL_MS = 7000;

/**
 * AIBatchProcessor class handles batch processing of AI-generated questions
 * including Excel file conversion and multi-batch generation
 */
export class AIBatchProcessor {
    /**
     * @param {Object} generator - Reference to the main AIQuestionGenerator instance
     */
    constructor(generator) {
        this.generator = generator;
    }

    /**
     * Process all batches of a large Excel file, one after the other
     */
    async processBatchedGeneration() {
        const batchInfo = this.generator.batchInfo;
        if (!batchInfo) {
            logger.warn('processBatchedGeneration called without batch info');
            return;
        }

        const { totalBatches, totalQuestions } = batchInfo;
        const provider = document.getElementById('ai-provider')?.value || 'ollama';
        let added = 0;
        let keepFile = false;
        let batchStartedAt = 0;

        try {
            for (; batchInfo.currentBatch <= totalBatches; batchInfo.currentBatch++) {
                if (batchInfo.currentBatch > 1) {
                    // Add delay between batches to be respectful to APIs
                    const delay = Math.max(BATCH_DELAY_MS, batchStartedAt + BATCH_INTERVAL_MS - Date.now());
                    await new Promise(resolve => setTimeout(resolve, delay));
                }
                batchStartedAt = Date.now();
                const addedInBatch = await this.processBatch(batchInfo, provider);
                if (addedInBatch === null) return;
                added += addedInBatch;
            }

            this.playCompletionChime();
            this.generator.closeModalMethod();
            showAlert(`All ${totalBatches} batches completed! ${added} of ${totalQuestions} questions generated successfully.`, 'success');
        } catch (error) {
            logger.error(`Batch ${batchInfo.currentBatch} failed:`, error);
            if (!this.generator.showProviderError(provider, error)) {
                showAlert(`Batch ${batchInfo.currentBatch} failed: ${error.message}`);
            }
            // Nothing was generated yet: the user can enter a key or sign in and start again
            keepFile = Boolean(error.noKey) && batchInfo.currentBatch === 1;
        } finally {
            // Unless the user has already put in other content, drop the spreadsheet.
            // Its text goes too: it is only the first batch.
            if (this.generator.batchInfo === batchInfo && !keepFile) {
                this.generator.clearBatch();
                const content = document.getElementById('source-content');
                const fileInput = document.getElementById('content-file');
                if (content) content.value = '';
                if (fileInput) fileInput.value = '';
                this.generator.uiHelpers.detectContentType('');
            }
        }
    }

    /**
     * Generate the questions of the current batch and add them to the quiz
     * @param {Object} batchInfo - Batch info of the running file
     * @param {string} provider - Provider key
     * @returns {Promise<number|null>} - Number of questions added, null when the run has to stop
     */
    async processBatch(batchInfo, provider) {
        const { totalBatches, currentBatch, originalData, filename, batchSize, totalQuestions } = batchInfo;

        const statusText = document.getElementById('generation-status')?.querySelector('span');
        if (statusText) {
            statusText.textContent = `Processing batch ${currentBatch} of ${totalBatches}...`;
        }

        const batchStart = (currentBatch - 1) * batchSize;
        const batchEnd = Math.min(batchStart + batchSize, totalQuestions);
        const questionCount = batchEnd - batchStart;
        logger.debug(`Processing batch ${currentBatch}: questions ${batchStart + 1}-${batchEnd}`);

        const structuredText = this.generator.convertExcelToStructuredText(
            originalData,
            filename,
            batchStart,
            batchSize
        );

        logger.debug(`Batch ${currentBatch} structured text length:`, structuredText.length);

        // Get form values
        const difficulty = document.getElementById('difficulty-level')?.value || 'medium';
        const selectedTypes = ['multiple-choice']; // Default for Excel conversion

        // Build prompt and generate
        this.generator.requestedQuestionCount = questionCount;
        const prompt = this.generator.buildPrompt(structuredText, questionCount, difficulty, selectedTypes);

        const questions = await this.generateWithProvider(provider, prompt);

        if (!questions || questions.length === 0) {
            showAlert(`Batch ${currentBatch} generated no questions`, 'warning');
            return null;
        }

        const added = await this.generator.processGeneratedQuestions(questions, false);
        logger.debug(`Batch ${currentBatch} completed: ${added} of ${questionCount} questions added`);
        return added;
    }

    /**
     * Generate questions using the specified provider
     * Consolidates provider dispatch logic into a single method
     * @param {string} provider - Provider name ('ollama', 'openai', 'claude', 'gemini')
     * @param {string} prompt - The prompt to send
     * @returns {Promise<Array>} - Generated questions
     */
    async generateWithProvider(provider, prompt) {
        switch (provider) {
            case 'ollama':
                return await this.generator.generateWithOllama(prompt);
            case 'openai':
                return await this.generator.generateWithOpenAI(prompt);
            case 'claude':
                return await this.generator.generateWithClaude(prompt);
            case 'gemini':
                return await this.generator.generateWithGemini(prompt);
            default:
                throw new Error(`Unknown provider: ${provider}`);
        }
    }

    /**
     * Play completion chime when generation is complete
     * Creates a pleasant audio notification using Web Audio API
     */
    playCompletionChime() {
        // Create and play completion sound similar to Claude Code's hook chime
        errorHandler.safeExecute(
            () => {
                // Create a pleasant completion chime using Web Audio API
                const audioContext = new (window.AudioContext || window.webkitAudioContext)();

                // Create a sequence of pleasant tones
                const frequencies = [523.25, 659.25, 783.99]; // C5, E5, G5 - major chord
                const duration = 0.3;

                frequencies.forEach((frequency, index) => {
                    const oscillator = audioContext.createOscillator();
                    const gainNode = audioContext.createGain();

                    oscillator.connect(gainNode);
                    gainNode.connect(audioContext.destination);

                    oscillator.frequency.setValueAtTime(frequency, audioContext.currentTime + index * 0.15);
                    oscillator.type = 'sine';

                    gainNode.gain.setValueAtTime(0, audioContext.currentTime + index * 0.15);
                    gainNode.gain.linearRampToValueAtTime(0.1, audioContext.currentTime + index * 0.15 + 0.05);
                    gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + index * 0.15 + duration);

                    oscillator.start(audioContext.currentTime + index * 0.15);
                    oscillator.stop(audioContext.currentTime + index * 0.15 + duration);
                });

                logger.debug('Completion chime played');
            },
            { operation: 'audio-completion-chime' },
            // Fallback: try to play a system beep
            () => errorHandler.safeExecute(
                () => {
                    const utterance = new SpeechSynthesisUtterance('');
                    utterance.volume = 0;
                    speechSynthesis.speak(utterance);
                },
                { operation: 'audio-fallback-beep' }
            )
        );
    }
}
