/**
 * AI Question Generator Module
 * Handles AI-powered question generation from various providers
 *
 * Refactored to use helper classes for better maintainability:
 * - AIQuestionPreview: Preview modal logic
 * - AIBatchProcessor: Batch processing logic
 * - AIUIHelpers: UI helper methods
 */

import { logger, AI, TIMING } from '../core/config.js';
import { translationManager } from '../utils/translation-manager.js';
import { secureStorage } from '../services/secure-storage-service.js';
import { APIHelper } from '../utils/api-helper.js';
import { unifiedErrorHandler as errorHandler } from '../utils/unified-error-handler.js';
import { dom, escapeHtml } from '../utils/dom.js';
import { setItem } from '../utils/storage-utils.js';
import {
    openModal,
    closeModal,
    lockBodyScroll,
    unlockBodyScroll,
    bindOverlayClose,
    bindEscapeClose,
    getModal
} from '../utils/modal-utils.js';

// Import prompt templates
import {
    buildMainPrompt,
    buildRetryPrompt,
    buildExcelConversionPrompt,
    buildFormattingInstructions,
    buildBloomInstructions,
    buildQuestionFormat
} from './prompts.js';

// Import extracted services
import { aiProviderService } from './ai-provider-service.js';
import { aiQuestionValidator } from './ai-question-validator.js';
import { excelQuestionParser } from './excel-question-parser.js';

// Import helper classes
import { AIQuestionPreview } from './ai-question-preview.js';
import { AIBatchProcessor } from './ai-batch-processor.js';
import { AIUIHelpers } from './ai-ui-helpers.js';

// Most questions in one request to a paid provider (numQuestions in services/validation-schemas.js)
const MAX_QUESTIONS_PER_REQUEST = 50;

export class AIQuestionGenerator {
    constructor() {
        this.isGenerating = false;
        this.eventHandlers = {};
        this.batchInfo = null;
        this.requestedQuestionCount = 1;
        this.requestedTypes = null; // null: spreadsheet questions, copied as they are
        this.detectedQuestionCount = null;

        // Dependency injection properties
        this._quizManager = null;
        this._addQuestionFn = null;

        // Initialize helper classes
        this.questionPreview = new AIQuestionPreview(this);
        this.batchProcessor = new AIBatchProcessor(this);
        this.uiHelpers = new AIUIHelpers(this);

        this.initializeEventListeners();
        this.initializeSecureStorage();
    }

    /**
     * Dependency injection: Set quiz manager reference
     * @param {Object} quizManager - QuizManager instance
     */
    setQuizManager(quizManager) {
        this._quizManager = quizManager;
    }

    /**
     * Dependency injection: Set addQuestion function
     * @param {Function} addQuestionFn - Function to add a new question
     */
    setAddQuestionFunction(addQuestionFn) {
        this._addQuestionFn = addQuestionFn;
    }

    /**
     * Get quiz manager with fallback to window.game
     * @returns {Object|null}
     */
    _getQuizManager() {
        return this._quizManager || window.game?.quizManager || null;
    }

    /**
     * Get addQuestion function with fallback to window.game
     * @returns {Function|null}
     */
    _getAddQuestionFn() {
        return this._addQuestionFn || window.game?.addQuestion || null;
    }

    /**
     * Initialize secure storage and migrate existing API keys
     */
    async initializeSecureStorage() {
        return await errorHandler.wrapAsyncOperation(async () => {
            if (!secureStorage.constructor.isSupported()) {
                logger.warn('Web Crypto API not supported - API keys will not be encrypted');
                return;
            }
            await secureStorage.migrateApiKeys();
            logger.debug('Secure storage initialized and API keys migrated');
        }, {
            errorType: errorHandler.errorTypes.SYSTEM,
            context: 'secure-storage-initialization',
            userMessage: null,
            retryable: false,
            fallback: null
        });
    }

    initializeEventListeners() {
        const modal = getModal('ai-generator-modal');
        const closeButton = dom.get('close-ai-generator');

        // Use modal-utils for overlay click and escape key handlers
        this.eventHandlers.modalClick = bindOverlayClose(modal, () => this.closeModalMethod());
        this.eventHandlers.keydown = bindEscapeClose(modal, () => this.closeModalMethod());

        this.eventHandlers.closeButtonClick = () => this.closeModalMethod();
        this.eventHandlers.providerChange = (e) => this.uiHelpers.handleProviderChange(e.target.value);
        this.eventHandlers.modelChange = (e) => {
            if (e.target.value) {
                setItem('ollama_selected_model', e.target.value);
            }
        };
        this.eventHandlers.cloudModelChange = () =>
            this.uiHelpers.updateCostEstimation(dom.get('source-content')?.value);
        this.eventHandlers.fileChange = (e) => this.uiHelpers.handleFileUpload(e.target.files[0]);
        this.eventHandlers.contentInput = (e) => {
            if (this.batchInfo) {
                this.clearBatch();
                // Lets the user pick the same file again
                const fileInput = dom.get('content-file');
                if (fileInput) fileInput.value = '';
            }
            this.uiHelpers.detectContentType(e.target.value);
        };
        this.eventHandlers.generateClick = () => this.generateQuestions();
        this.eventHandlers.cancelClick = () => this.closeModalMethod();
        this.eventHandlers.apiKeyBlur = async (e) => {
            await errorHandler.wrapAsyncOperation(async () => {
                const provider = dom.get('ai-provider')?.value;
                if (provider && e.target.value.trim()) {
                    const success = await secureStorage.setSecureItem(`api_key_${provider}`, e.target.value.trim());
                    if (success) {
                        logger.debug(`API key securely saved for provider: ${provider}`);
                    } else {
                        throw new Error(`Failed to save API key for provider: ${provider}`);
                    }
                }
            }, {
                errorType: errorHandler.errorTypes.SYSTEM,
                context: 'api-key-storage',
                userMessage: 'Failed to save API key securely. Please try again.',
                retryable: false
            });
        };
        this.eventHandlers.fetchUrlClick = () => this.uiHelpers.handleUrlFetch();

        // Attach listeners
        if (closeButton) {
            closeButton.addEventListener('click', this.eventHandlers.closeButtonClick);
        }

        const providerSelect = dom.get('ai-provider');
        if (providerSelect) {
            providerSelect.addEventListener('change', this.eventHandlers.providerChange);
        }

        const modelSelect = dom.get('ollama-model');
        if (modelSelect) {
            modelSelect.addEventListener('change', this.eventHandlers.modelChange);
        }

        for (const provider of ['claude', 'gemini']) {
            const { models } = aiProviderService.getProviderConfig(provider);
            const select = dom.get(`${provider}-model`);
            select?.replaceChildren(...models.map(({ id, name }) => new window.Option(name, id)));
            select?.addEventListener('change', this.eventHandlers.cloudModelChange);
        }

        this.eventHandlers.ollamaSaveConfig = () => this.uiHelpers.saveOllamaConfig();
        const ollamaSaveBtn = document.getElementById('ollama-save-config');
        if (ollamaSaveBtn) {
            ollamaSaveBtn.addEventListener('click', this.eventHandlers.ollamaSaveConfig);
        }

        const fileInput = dom.get('content-file');
        if (fileInput) {
            fileInput.addEventListener('change', this.eventHandlers.fileChange);
        }

        const contentTextarea = dom.get('source-content');
        if (contentTextarea) {
            contentTextarea.addEventListener('input', this.eventHandlers.contentInput);
        }

        const generateBtn = dom.get('generate-questions');
        if (generateBtn) {
            generateBtn.addEventListener('click', this.eventHandlers.generateClick);
        }

        const cancelBtn = dom.get('cancel-ai-generator');
        if (cancelBtn) {
            cancelBtn.addEventListener('click', this.eventHandlers.cancelClick);
        }

        const apiKeyInput = dom.get('ai-api-key');
        if (apiKeyInput) {
            apiKeyInput.addEventListener('blur', this.eventHandlers.apiKeyBlur);
        }

        const fetchUrlBtn = dom.get('fetch-url-btn');
        if (fetchUrlBtn) {
            fetchUrlBtn.addEventListener('click', this.eventHandlers.fetchUrlClick);
        }
    }

    /**
     * Clean up all event listeners to prevent memory leaks
     */
    cleanup() {
        const modal = dom.get('ai-generator-modal');
        const closeButton = dom.get('close-ai-generator');
        const providerSelect = dom.get('ai-provider');
        const modelSelect = dom.get('ollama-model');
        const fileInput = dom.get('content-file');
        const contentTextarea = dom.get('source-content');
        const generateBtn = dom.get('generate-questions');
        const cancelBtn = dom.get('cancel-ai-generator');
        const apiKeyInput = dom.get('ai-api-key');
        const fetchUrlBtn = dom.get('fetch-url-btn');

        if (modal && this.eventHandlers.modalClick) {
            modal.removeEventListener('click', this.eventHandlers.modalClick);
        }
        if (closeButton && this.eventHandlers.closeButtonClick) {
            closeButton.removeEventListener('click', this.eventHandlers.closeButtonClick);
        }
        if (this.eventHandlers.keydown) {
            document.removeEventListener('keydown', this.eventHandlers.keydown);
        }
        if (providerSelect && this.eventHandlers.providerChange) {
            providerSelect.removeEventListener('change', this.eventHandlers.providerChange);
        }
        if (modelSelect && this.eventHandlers.modelChange) {
            modelSelect.removeEventListener('change', this.eventHandlers.modelChange);
        }
        for (const id of ['claude-model', 'gemini-model']) {
            dom.get(id)?.removeEventListener('change', this.eventHandlers.cloudModelChange);
        }
        const ollamaSaveBtn = document.getElementById('ollama-save-config');
        if (ollamaSaveBtn && this.eventHandlers.ollamaSaveConfig) {
            ollamaSaveBtn.removeEventListener('click', this.eventHandlers.ollamaSaveConfig);
        }
        if (fileInput && this.eventHandlers.fileChange) {
            fileInput.removeEventListener('change', this.eventHandlers.fileChange);
        }
        if (contentTextarea && this.eventHandlers.contentInput) {
            contentTextarea.removeEventListener('input', this.eventHandlers.contentInput);
        }
        if (generateBtn && this.eventHandlers.generateClick) {
            generateBtn.removeEventListener('click', this.eventHandlers.generateClick);
        }
        if (cancelBtn && this.eventHandlers.cancelClick) {
            cancelBtn.removeEventListener('click', this.eventHandlers.cancelClick);
        }
        if (apiKeyInput && this.eventHandlers.apiKeyBlur) {
            apiKeyInput.removeEventListener('blur', this.eventHandlers.apiKeyBlur);
        }
        if (fetchUrlBtn && this.eventHandlers.fetchUrlClick) {
            fetchUrlBtn.removeEventListener('click', this.eventHandlers.fetchUrlClick);
        }

        // Clean up helper classes
        this.questionPreview.cleanup();

        this.eventHandlers = {};
        logger.debug('AI Generator event listeners cleaned up');
    }

    /**
     * Truncate text at a word boundary to avoid cutting words mid-way
     */
    truncateAtWordBoundary(text, maxLength) {
        if (!text || text.length <= maxLength) return text;

        const truncated = text.substring(0, maxLength);
        const lastSpace = truncated.lastIndexOf(' ');
        const lastNewline = truncated.lastIndexOf('\n');
        const lastBreak = Math.max(lastSpace, lastNewline);

        if (lastBreak > maxLength - 200) {
            return text.substring(0, lastBreak) + '...';
        }
        return truncated + '...';
    }

    async generateQuestions() {
        logger.debug('generateQuestions called');

        if (this.isGenerating) {
            logger.debug('Generation already in progress, ignoring request');
            return;
        }

        this.isGenerating = true;

        let provider, content, questionCount, difficulty, selectedTypes;

        try {
            provider = dom.get('ai-provider')?.value;
            content = dom.get('source-content')?.value?.trim();
            questionCount = parseInt(dom.get('question-count')?.value) || 1;
            difficulty = dom.get('difficulty-level')?.value || 'medium';

            // A PDF or web page that was still loading can have replaced the spreadsheet's text
            if (this.batchInfo && !content?.startsWith('# Quiz Questions from Excel File:')) this.clearBatch();

            logger.debug('Form values:', { provider, content: content?.length, questionCount, difficulty });

            selectedTypes = [];
            if (dom.get('type-multiple-choice')?.checked) selectedTypes.push('multiple-choice');
            if (dom.get('type-true-false')?.checked) selectedTypes.push('true-false');
            if (dom.get('type-multiple-correct')?.checked) selectedTypes.push('multiple-correct');
            if (dom.get('type-numeric')?.checked) selectedTypes.push('numeric');
            if (dom.get('type-ordering')?.checked) selectedTypes.push('ordering');

            logger.debug('Selected question types:', selectedTypes);

            if (!provider) {
                this.showSimpleErrorPopup('No AI Provider Selected', 'Please select an AI provider to generate questions.\n\nAvailable options:\n- OpenAI (paid)\n- Claude (paid)\n- Gemini (paid)\n- Ollama (free, local)', '\uD83E\uDD16');
                this.isGenerating = false;
                return;
            }

            if (!content) {
                this.showSimpleErrorPopup('No Content Provided', 'Please enter source content for question generation.\n\nYou can provide:\n- Text passages to create questions about\n- Topics you want questions on\n- Educational content to quiz students about\n- Any material you want to turn into quiz questions', '\uD83D\uDCDD');
                this.isGenerating = false;
                return;
            }

            if (selectedTypes.length === 0) {
                this.showSimpleErrorPopup('No Question Types Selected', 'Please select at least one question type to generate.\n\nAvailable types:\n- Multiple Choice (4 options, 1 correct)\n- True/False (factual statements)\n- Multiple Correct (select all that apply)\n- Numeric (number-based answers)\n- Ordering (arrange items in sequence)');
                this.isGenerating = false;
                return;
            }

            // Spreadsheet batches send their own, smaller count; Ollama has no limit
            if (questionCount > MAX_QUESTIONS_PER_REQUEST && !this.batchInfo && aiProviderService.requiresApiKey(provider)) {
                this.showSimpleErrorPopup('Too Many Questions', `At most ${MAX_QUESTIONS_PER_REQUEST} questions can be generated at once.\n\nPlease enter a smaller number of questions and generate the rest in a second run.`);
                this.isGenerating = false;
                return;
            }

        } catch (error) {
            logger.error('Validation error:', error);
            this.showSimpleErrorPopup('Validation Error', `Form validation failed: ${error.message}\n\nPlease check your inputs and try again.`);
            this.isGenerating = false;
            return;
        }

        this.requestedQuestionCount = questionCount;

        const generateBtn = dom.get('generate-questions');
        const statusDiv = dom.get('generation-status');

        if (generateBtn) generateBtn.disabled = true;
        if (statusDiv) {
            // An earlier run can have left its batch or retry number here
            const statusText = statusDiv.querySelector('span');
            if (statusText) statusText.textContent = translationManager.getTranslationSync('generating_questions');
            statusDiv.classList.remove('hidden');
        }

        try {
            logger.debug('Starting question generation with provider:', provider);

            if (this.batchInfo) {
                logger.debug('Starting batched Excel processing');
                await this.batchProcessor.processBatchedGeneration();
                return;
            }

            const prompt = this.buildPrompt(content, questionCount, difficulty, selectedTypes);

            const maxRetries = 3;
            let questions = [];

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                try {
                    if (attempt > 1) {
                        const statusText = statusDiv?.querySelector('span');
                        if (statusText) {
                            statusText.textContent = `Retry attempt ${attempt}/${maxRetries}...`;
                        }
                        logger.debug(`Retry attempt ${attempt}/${maxRetries}`);
                    }

                    const currentPrompt = attempt === 1 ? prompt : this.buildRetryPrompt(content, questionCount, difficulty, selectedTypes, attempt);
                    questions = await this.batchProcessor.generateWithProvider(provider, currentPrompt);

                    if (questions && questions.length > 0) {
                        if (questions.length >= questionCount || attempt === maxRetries) {
                            if (attempt > 1) {
                                logger.debug(`Retry successful on attempt ${attempt}`);
                            }
                            break;
                        }
                        // Got some questions but fewer than requested — retry for full count
                        logger.debug(`Got ${questions.length}/${questionCount} questions, retrying for full count`);
                        await new Promise(resolve => setTimeout(resolve, TIMING.RETRY_DELAY));
                        continue;
                    }

                } catch (providerError) {
                    logger.debug(`Provider error on attempt ${attempt}:`, providerError.message);

                    if (this.showProviderError(provider, providerError)) return;

                    const isJsonError = providerError.message.includes('Invalid JSON') ||
                                       providerError.message.includes('JSON parsing') ||
                                       providerError.message.includes('Unexpected token');

                    if (isJsonError && attempt < maxRetries) {
                        logger.debug('JSON parsing failed, will retry with simplified prompt');
                        await new Promise(resolve => setTimeout(resolve, TIMING.RETRY_DELAY));
                        continue;
                    }

                    if (attempt === maxRetries) {
                        this.showSimpleErrorPopup('Generation Failed', `${providerError.message}\n\nPossible solutions:\n- Check your API key is correct\n- Verify your account has credits\n- Try with different content\n- Wait a moment and try again\n\n(Tried ${maxRetries} times)`);
                        return;
                    }
                }
            }

            logger.debug('Generation completed, questions:', questions?.length);

            if (questions && questions.length > 0) {
                if (questions.length > this.requestedQuestionCount) {
                    questions = questions.slice(0, this.requestedQuestionCount);
                }
                if (questions.length < questionCount) {
                    logger.warn(`Generated ${questions.length}/${questionCount} questions`);
                    this.showSimpleErrorPopup('Partial Results', `The AI generated ${questions.length} out of ${questionCount} requested questions.\n\nTip: Try again or use shorter/simpler content for better results.`, '\u26A0\uFE0F');
                }
                this.questionPreview.showQuestionPreview(questions);
                this.isGenerating = false;
            } else {
                logger.debug('No questions generated');
                this.showSimpleErrorPopup('No Questions Generated', 'The AI provider returned no questions.\n\nTry:\n- Providing more detailed content\n- Using different question types\n- Rephrasing your content\n- Checking if your content is suitable for quiz questions');
            }

        } finally {
            if (generateBtn) generateBtn.disabled = false;
            if (statusDiv) statusDiv.classList.add('hidden');
            this.isGenerating = false;
        }
    }

    /**
     * Show the popup for a provider error that a retry cannot fix
     * @param {string} provider - Provider key
     * @param {Error} error - Error from the provider service
     * @returns {boolean} False when nothing was shown and a retry may help
     */
    showProviderError(provider, error) {
        if (error.messageKey === 'error_api_key_required') {
            this.showApiKeyErrorPopup(provider, 'missing');
            return true;
        }
        if (error.messageKey === 'error_auth_required') {
            this.showApiKeyErrorPopup(provider, 'signin');
            return true;
        }

        switch (error.status) {
            case 400:
            case 401:
            case 403:
                this.showApiKeyErrorPopup(provider, 'invalid', error.message);
                return true;
            case 402:
                this.showApiKeyErrorPopup(provider, 'invalid', 'Account quota exceeded or billing issue - please check your account');
                return true;
            case 429:
                this.showApiKeyErrorPopup(provider, 'network', 'Rate limit exceeded - please try again in a few minutes');
                return true;
            default:
                return false;
        }
    }

    buildPrompt(content, questionCount, difficulty, selectedTypes) {
        if (!selectedTypes || !Array.isArray(selectedTypes)) {
            logger.warn('buildPrompt called with invalid selectedTypes:', selectedTypes);
            selectedTypes = ['multiple-choice'];
        }

        if (content.includes('# Quiz Questions from Excel File:') && content.includes('INSTRUCTIONS FOR AI:')) {
            this.requestedTypes = null;
            return this.buildExcelConversionPrompt(content);
        }

        this.requestedTypes = selectedTypes;
        const contentInfo = this.uiHelpers.detectContentType(content);
        this.lastContentInfo = contentInfo;
        const cognitiveLevel = dom.get('cognitive-level')?.value || 'mixed';

        return buildMainPrompt({
            content,
            questionCount,
            difficulty,
            selectedTypes,
            contentInfo,
            isFormattingExistingQuestions: contentInfo.hasExistingQuestions,
            cognitiveLevel
        });
    }

    buildRetryPrompt(content, questionCount, difficulty, selectedTypes, attemptNumber) {
        return buildRetryPrompt({
            content,
            questionCount,
            difficulty,
            selectedTypes,
            attemptNumber,
            truncateAtWordBoundary: this.truncateAtWordBoundary.bind(this)
        });
    }

    buildBloomInstructions(cognitiveLevel) {
        return buildBloomInstructions(cognitiveLevel);
    }

    buildExcelConversionPrompt(content) {
        return buildExcelConversionPrompt(content);
    }

    buildFormattingInstructions(contentInfo) {
        return buildFormattingInstructions(contentInfo);
    }

    // Provider generation methods
    async generateWithOllama(prompt) {
        const rawResponse = await aiProviderService.generateWithOllama(prompt, {
            format: this.requestedTypes
                ? buildQuestionFormat(this.requestedTypes, this.requestedQuestionCount || 1)
                : undefined
        });
        return this.parseAIResponse(rawResponse);
    }

    async generateWithOpenAI(prompt) {
        const rawResponse = await aiProviderService.generateWithOpenAI(prompt, {
            contentFlags: this.lastContentInfo ? {
                needsLatex: this.lastContentInfo.needsLatex,
                needsCodeBlocks: this.lastContentInfo.needsCodeBlocks,
                language: this.lastContentInfo.language
            } : null
        });
        return this.parseAIResponse(rawResponse);
    }

    async generateWithClaude(prompt) {
        logger.debug('generateWithClaude called');

        const modelSelect = dom.get('claude-model');
        const selectedModel = modelSelect?.value;

        const rawResponse = await aiProviderService.generateWithClaude(prompt, {
            model: selectedModel,
            numQuestions: this.requestedQuestionCount || 5,
            contentFlags: this.lastContentInfo ? {
                needsLatex: this.lastContentInfo.needsLatex,
                needsCodeBlocks: this.lastContentInfo.needsCodeBlocks,
                language: this.lastContentInfo.language
            } : null
        });

        return this.parseAIResponse(rawResponse);
    }

    async generateWithGemini(prompt) {
        logger.debug('generateWithGemini called');

        const modelSelect = dom.get('gemini-model');
        const selectedModel = modelSelect?.value;

        const rawResponse = await aiProviderService.generateWithGemini(prompt, {
            model: selectedModel,
            numQuestions: this.requestedQuestionCount || 5,
            contentFlags: this.lastContentInfo ? {
                needsLatex: this.lastContentInfo.needsLatex,
                needsCodeBlocks: this.lastContentInfo.needsCodeBlocks,
                language: this.lastContentInfo.language
            } : null
        });

        return this.parseAIResponse(rawResponse);
    }

    parseAIResponse(responseText) {
        aiQuestionValidator.setRequestedCount(this.requestedQuestionCount || 1);
        return aiQuestionValidator.parseAIResponse(responseText);
    }

    fixCommonJsonIssues(jsonText) {
        return aiQuestionValidator.fixCommonJsonIssues(jsonText);
    }

    extractQuestionsManually(responseText) {
        aiQuestionValidator.setRequestedCount(this.requestedQuestionCount || 1);
        return aiQuestionValidator.extractQuestionsManually(responseText);
    }

    // Delegate to UI helpers for content detection
    detectContentType(content) {
        return this.uiHelpers.detectContentType(content);
    }

    /**
     * Forget the uploaded spreadsheet, so that generation uses the content textarea
     */
    clearBatch() {
        this.batchInfo = null;
        excelQuestionParser.resetBatch();
    }

    // Excel processing delegates
    convertExcelToStructuredText(jsonData, filename, batchStart = 0, batchSize = null) {
        const provider = dom.get('ai-provider')?.value || 'ollama';
        const result = excelQuestionParser.convertToStructuredText(jsonData, filename, provider, batchStart, batchSize);
        this.batchInfo = excelQuestionParser.getBatchInfo();
        this.detectedQuestionCount = excelQuestionParser.getDetectedQuestionCount();
        return result;
    }

    detectExcelFormat(jsonData) {
        return excelQuestionParser.detectFormat(jsonData);
    }

    formatExcelDataWithDetection(jsonData, filename, batchStart = 0, batchSize = null) {
        return excelQuestionParser.formatDataWithDetection(jsonData, filename, batchStart, batchSize);
    }

    /**
     * Validate generated questions and add them to the quiz
     * @returns {Promise<number>} Number of questions added
     */
    async processGeneratedQuestions(questions, showAlerts = true) {
        logger.debug('ProcessGeneratedQuestions - Starting with questions:', questions.length);

        const quizManager = this._getQuizManager();
        if (quizManager) {
            let validCount = 0;
            let invalidCount = 0;

            for (let index = 0; index < questions.length; index++) {
                const questionData = questions[index];

                // Normalize type: AI uses underscores (multiple_choice), DOM uses hyphens (multiple-choice)
                if (questionData.type) {
                    questionData.type = questionData.type.replace(/_/g, '-');
                }

                logger.debug(`ProcessGeneratedQuestions - Processing question ${index + 1}:`, {
                    type: questionData.type,
                    hasQuestion: !!questionData.question,
                    hasOptions: !!questionData.options,
                    optionsLength: questionData.options?.length,
                    correctAnswer: questionData.correctAnswer,
                    correctAnswers: questionData.correctAnswers,
                    hasImageData: !!questionData.imageData,
                    imageType: questionData.imageType
                });

                if (questionData.imageData && questionData.imageType) {
                    logger.debug(`Rendering ${questionData.imageType} image for question ${index + 1}`);
                    await errorHandler.safeExecute(
                        async () => {
                            const imageUrl = await this.renderImageData(questionData.imageData, questionData.imageType);
                            if (imageUrl) {
                                questionData.image = imageUrl;
                                logger.debug(`Image rendered successfully: ${imageUrl.substring(0, 50)}...`);
                            }
                        },
                        { operation: 'render-question-image', questionIndex: index + 1, imageType: questionData.imageType }
                    );
                    delete questionData.imageData;
                    delete questionData.imageType;
                }

                // Strip any stray video fields from AI output (Manim is user-initiated only)
                delete questionData.videoData;
                delete questionData.videoType;
                delete questionData.videoPlacement;

                const validationResult = aiQuestionValidator.validateAndFixQuestion(questionData);
                if (validationResult.valid) {
                    logger.debug(`ProcessGeneratedQuestions - Question ${index + 1} is valid, adding to quiz`);

                    await quizManager.addGeneratedQuestion(questionData, showAlerts);

                    validCount++;
                } else {
                    logger.warn(`ProcessGeneratedQuestions - Question ${index + 1} is invalid, skipping:`, questionData);
                    invalidCount++;
                }
            }

            logger.debug('ProcessGeneratedQuestions - Summary:', {
                total: questions.length,
                valid: validCount,
                invalid: invalidCount
            });
            return validCount;

        } else {
            logger.warn('ProcessGeneratedQuestions - Window.game.quizManager not available, using fallback');
            const event = new CustomEvent('questionsGenerated', {
                detail: { questions }
            });
            document.dispatchEvent(event);
            return questions.length;
        }
    }

    async renderImageData(imageData, imageType) {
        logger.debug(`renderImageData called: type=${imageType}`);

        try {
            if (imageType === 'mermaid') {
                return await this.renderMermaidToSVG(imageData);
            } else if (imageType === 'svg') {
                return this.svgToDataURL(imageData);
            } else {
                logger.warn(`Unknown image type: ${imageType}`);
                return null;
            }
        } catch (error) {
            logger.error(`Image rendering failed for type ${imageType}:`, error);
            throw error;
        }
    }

    async renderMermaidToSVG(mermaidCode) {
        logger.debug('Rendering Mermaid diagram');

        const cleanCode = mermaidCode.replace(/```mermaid/g, '').replace(/```/g, '').trim();

        if (!window.mermaid) {
            logger.debug('Loading Mermaid library...');
            // Vendored single-file build (see public/libs/README.md); it defines
            // window.mermaid. Loaded by URL, relative to <base href>: the CSP's
            // script-src refuses an inline <script> body, module or not.
            await new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = 'libs/mermaid/mermaid.min.js';
                script.onload = resolve;
                script.onerror = () => reject(new Error('Failed to load Mermaid library'));
                document.head.appendChild(script);
            });
            window.mermaid.initialize({ startOnLoad: false, theme: 'default' });
        }

        const id = 'mermaid-' + Date.now();
        const { svg } = await window.mermaid.render(id, cleanCode);
        const dataUrl = this.svgToDataURL(svg);

        logger.debug('Mermaid diagram rendered successfully');
        return dataUrl;
    }

    svgToDataURL(svgCode) {
        if (!svgCode.includes('xmlns=')) {
            svgCode = svgCode.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
        }

        const encoded = btoa(encodeURIComponent(svgCode).replace(/%([0-9A-F]{2})/g,
            (_, p1) => String.fromCharCode(parseInt(p1, 16))));
        return 'data:image/svg+xml;base64,' + encoded;
    }

    async openModal() {
        const modal = getModal('ai-generator-modal');
        if (modal) {
            openModal(modal, { lockScroll: false });

            const providerSelect = dom.get('ai-provider');
            if (providerSelect) {
                providerSelect.value = 'ollama';
            }

            const apiKeySection = dom.get('api-key-section');
            if (apiKeySection) {
                apiKeySection.classList.add('hidden');
            }

            const apiKeyInput = dom.get('ai-api-key');
            if (apiKeyInput) {
                apiKeyInput.value = '';
                apiKeyInput.placeholder = 'Enter your API key';
            }

            const modelSelection = dom.get('model-selection');
            if (modelSelection) {
                modelSelection.classList.remove('hidden');
            }

            const claudeModelSelection = dom.get('claude-model-selection');
            if (claudeModelSelection) {
                claudeModelSelection.classList.add('hidden');
            }

            const geminiModelSelection = dom.get('gemini-model-selection');
            if (geminiModelSelection) {
                geminiModelSelection.classList.add('hidden');
            }

            const modelSelect = dom.get('ollama-model');
            if (modelSelect) {
                modelSelect.innerHTML = '<option value="">\u{1F504} Loading models...</option>';
                modelSelect.disabled = true;
            }

            const contentTextarea = dom.get('source-content');
            if (contentTextarea && !contentTextarea.value.trim()) {
                contentTextarea.placeholder = 'Enter your content here (e.g., a passage of text, topics to generate questions about, or paste from a document)...';
            }

            const questionCount = dom.get('question-count');
            if (questionCount) {
                questionCount.value = AI.DEFAULT_QUESTION_COUNT;
            }

            this.uiHelpers.updateOutputLanguageIndicator();

            setTimeout(async () => {
                await this.uiHelpers.loadOllamaModels();
            }, TIMING.DOM_UPDATE_DELAY);
        }
    }

    closeModalMethod() {
        const modal = getModal('ai-generator-modal');
        if (modal) {
            closeModal(modal, { unlockScroll: false });
        }
    }

    showApiKeyErrorPopup(provider, errorType = 'missing', specificMessage = '') {
        logger.debug('showApiKeyErrorPopup called', { provider, errorType, specificMessage });

        const providerName = aiProviderService.getProviderName(provider);
        let title, message, icon;

        if (specificMessage) {
            title = `${providerName} Error`;
            message = specificMessage;
            icon = '\u274C';
        } else if (errorType === 'missing') {
            title = 'API Key Required';
            message = `Please enter your API key for ${providerName}`;
            icon = '\uD83D\uDD11';
        } else if (errorType === 'signin') {
            title = 'Sign In Required';
            message = aiProviderService.requiresApiKey(provider)
                ? `Sign in to use the server's key for ${providerName}, or enter your own API key.`
                : `Sign in to use ${providerName} on this server.`;
            icon = '\uD83D\uDD11';
        } else {
            title = `${providerName} Error`;
            message = `There was an issue with ${providerName}. Please check your API key.`;
            icon = '\u274C';
        }

        this.showSimpleErrorPopup(title, message, icon);
    }

    showSimpleErrorPopup(title, message, icon) {
        logger.debug('showSimpleErrorPopup called', { title, message, icon });

        // Use document.getElementById directly (not dom.get) because these are
        // ephemeral elements — the dom cache returns stale removed elements
        // An open popup is closed through its button, which also unlocks scrolling
        document.getElementById('simple-error-ok')?.click();

        const safeIcon = escapeHtml(icon || '\u274C');
        const safeTitle = escapeHtml(title || 'Error');
        const safeMessage = escapeHtml(message || '').replace(/\n/g, '<br>');

        const modalHTML = `
            <div id="simple-error-modal" class="modal" style="display: flex !important; z-index: 20000 !important; background: rgba(0,0,0,0.7) !important;">
                <div class="modal-content" style="
                    max-width: 400px !important;
                    margin: auto !important;
                    background: white !important;
                    border-radius: 8px !important;
                    text-align: center !important;
                    padding: 30px !important;
                    border: 3px solid #dc2626 !important;
                ">
                    <div style="font-size: 3rem; margin-bottom: 15px;">${safeIcon}</div>
                    <h3 style="margin: 0 0 15px 0 !important; color: #dc2626 !important; font-size: 1.3rem;">${safeTitle}</h3>
                    <p style="margin: 0 0 25px 0 !important; color: #dc2626 !important; font-size: 16px !important; font-weight: 500 !important;">${safeMessage}</p>
                    <button id="simple-error-ok" style="
                        background: #dc2626 !important;
                        color: white !important;
                        border: none !important;
                        padding: 12px 30px !important;
                        border-radius: 6px !important;
                        font-size: 16px !important;
                        cursor: pointer !important;
                        font-weight: 600 !important;
                    ">OK</button>
                </div>
            </div>
        `;

        document.body.insertAdjacentHTML('beforeend', modalHTML);

        const modal = document.getElementById('simple-error-modal');
        const okBtn = document.getElementById('simple-error-ok');

        if (!modal) {
            logger.error('Failed to create error modal');
            alert(title + '\n\n' + message);
            return;
        }

        let closed = false;
        const closeModalFn = () => {
            if (closed) return;
            closed = true;
            document.removeEventListener('keydown', escapeHandler);
            modal.remove();
            unlockBodyScroll();
        };
        function escapeHandler(e) {
            if (e.key === 'Escape') closeModalFn();
        }

        if (okBtn) {
            okBtn.addEventListener('click', closeModalFn);
        }

        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeModalFn();
        });

        document.addEventListener('keydown', escapeHandler);

        lockBodyScroll();
        logger.debug('Simple error popup displayed');
    }
}
