/**
 * Main QuizGame Application Class
 * Coordinating class that manages all game modules and core functionality
 */

import { TIMING, LIMITS, logger } from './config.js';
import { UIManager } from '../ui/ui-manager.js';
import { PreviewManager } from '../ui/preview-manager.js';
import { GameManager } from '../game/game-manager.js';
import { QuizManager } from '../quiz/quiz-manager.js';
import { SocketManager } from '../socket/socket-manager.js';
import { SettingsManager } from '../settings/settings-manager.js';
import { SoundManager } from '../audio/sound-manager.js';
import { MathRenderer } from '../utils/math-renderer.js';
// AI Generator will be lazy loaded when needed
import { addQuestion, applyGlobalTime, clampDiscussionTime, clampTimeLimit, randomizeAnswers, shuffleArray } from '../utils/question-utils.js';
import { translationManager, showErrorAlert } from '../utils/translation-manager.js';
import { toastNotifications } from '../utils/toast-notifications.js';
import { connectionStatus } from '../utils/connection-status.js';
import { APIHelper } from '../utils/api-helper.js';
import { imagePathResolver } from '../utils/image-path-resolver.js';
import { bindElement, dom, show, escapeHtmlPreservingLatex, isPhone } from '../utils/dom.js';
import { readScoringConfigFromDOM } from '../utils/scoring-config.js';
import { getItem, setItem, getJSON, setJSON } from '../utils/storage-utils.js';
import { PracticeModeManager } from '../practice/practice-mode-manager.js';
import { SocketEventBus } from '../events/socket-event-bus.js';
import { openModal, closeModal, createModalBindings, confirmModal } from '../utils/modal-utils.js';
import { initHeaderController, syncEditorBreadcrumbTitle, setMuteStudentsState, isMuteStudentsActive } from '../ui/header-controller.js';
import { initEventBindings } from './event-bindings.js';
// Results viewer will be lazy loaded when needed

export class QuizGame {
    constructor() {
        logger.debug('QuizGame constructor called');
        logger.info('Initializing QuizGame...');

        // Initialize socket connection with base path support for Kubernetes
        const basePath = document.querySelector('base')?.getAttribute('href') || '/';
        const cleanPath = basePath.replace(/\/$/, '');
        // Safari (non-Chrome) struggles with WebSocket upgrades; use polling-first for reliability
        const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
        this.socket = io({
            path: cleanPath + '/socket.io',
            transports: isSafari ? ['polling', 'websocket'] : ['websocket', 'polling'],
            // Without this, engine.io gives up if the FIRST transport fails instead of
            // falling back to the next one — a websocket blocked by a mobile carrier
            // proxy or the tunnel then leaves the phone permanently unable to join.
            // (Option added in engine.io-client 6.6; older clients ignore it.)
            tryAllTransports: true,
            reconnection: true,
            reconnectionAttempts: 10,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            timeout: 20000
        });

        // AbortController for cleanup of document-level event listeners
        this.abortController = new AbortController();

        // Initialize all managers with error handling
        try {
            this.settingsManager = new SettingsManager();
            logger.debug('SettingsManager initialized successfully');
        } catch (error) {
            logger.error('SettingsManager initialization failed:', error);
            // Create minimal fallback
            this.settingsManager = {
                toggleTheme: () => {
                    logger.debug('Fallback theme toggle from SettingsManager');
                    this.toggleTheme();
                },
                toggleFullscreen: () => logger.debug('Fullscreen toggle not available'),
                initializeEventListeners: () => { },
                getSetting: () => null
            };
            logger.warn('Using fallback SettingsManager');
        }

        this.soundManager = new SoundManager();
        this.uiManager = new UIManager();

        logger.debug('Creating MathRenderer');
        this.mathRenderer = new MathRenderer();
        logger.debug('MathRenderer created');

        this.previewManager = new PreviewManager(this.mathRenderer);
        this.gameManager = new GameManager(this.socket, this.uiManager, this.soundManager);
        this.quizManager = new QuizManager(this.uiManager);
        this.socketManager = new SocketManager(this.socket, this.gameManager, this.uiManager, this.soundManager, this);

        // Update GameManager with SocketManager reference
        this.gameManager.setSocketManager(this.socketManager);

        // Create SocketEventBus adapter for multiplayer mode
        this.socketEventBus = new SocketEventBus(this.socketManager, this.socket);

        // Initialize practice mode manager
        this.practiceModeManager = new PracticeModeManager(this.gameManager, this.uiManager, this);

        // Initialize connection status monitoring
        connectionStatus.setSocket(this.socket);
        this.aiGenerator = null; // Will be lazy loaded when needed

        // Initialize core functionality
        this.initializeEventListeners();
        this.initializeToolbar();
        this.initializeImageDragDrop();

        // Make preview manager globally accessible for onclick handlers
        window.game = this;

        // Expose QuizManager globally for inline onclick handlers
        window.quizManager = this.quizManager;

        // Wire up dependency injection for QuizManager
        this.quizManager.setLoadQuizHandler((filename) => this.loadQuiz(filename));
        this.quizManager.setStartPracticeModeHandler((filename) => this.startPracticeMode(filename));
        this.quizManager.setQuickStartHandler((filename) => this.quickStartQuiz(filename));
        this.quizManager.setPreviewManager(this.previewManager);
        this.quizManager.setAddQuestionFunction(() => this.addQuestion());

        // Wire up dependency injection for UIManager (fixes cache bug where preview doesn't initialize)
        this.uiManager.setPreviewManager(this.previewManager);
        this.uiManager.setSocketManager(this.socketManager);

        // Setup auto-save
        this.quizManager.setupAutoSave();

        // Load theme and settings
        this.settingsManager.initializeEventListeners();

        // Set default player name
        this.setDefaultPlayerName();

        // Initialize the new editorial header (brand lockup, overflow menu, icon state, breadcrumb)
        initHeaderController();
        window.headerController = { sync: syncEditorBreadcrumbTitle };

        // Check for reconnection data on page load
        this._checkForPendingRejoin();

        // Logger system initialized and ready

        logger.info('QuizGame initialized successfully');
    }
    /**
     * Handle image upload for quiz questions
     * @param {HTMLInputElement} inputElement - The file input element
     */
    async uploadImage(inputElement) {
        try {
            const file = inputElement.files[0];
            if (!file) {
                logger.debug('No file selected for upload');
                return;
            }

            logger.debug('Uploading image:', file.name, file.type, file.size);

            // Validate file type
            if (!file.type.startsWith('image/')) {
                showErrorAlert('please_select_image');
                return;
            }

            // Validate file size (5MB limit)
            const maxSize = 5 * 1024 * 1024; // 5MB
            if (file.size > maxSize) {
                showErrorAlert('image_too_large');
                return;
            }

            // Create FormData for upload
            const formData = new FormData();
            formData.append('image', file);

            // Show upload progress (optional UI feedback)
            const questionItem = inputElement.closest('.question-item');
            const imageUploadDiv = questionItem?.querySelector('.image-upload');
            if (imageUploadDiv) {
                imageUploadDiv.style.opacity = '0.5';
            }

            // Upload to server
            const response = await fetch(APIHelper.getApiUrl('upload'), {
                method: 'POST',
                body: formData
            });

            if (!response.ok) {
                throw new Error(`Upload failed: ${response.status} ${response.statusText}`);
            }

            const result = await response.json();
            logger.debug('Upload successful:', result);

            // Use centralized path resolver for consistent handling
            const storagePath = imagePathResolver.toStoragePath(result.url);
            const displayPath = imagePathResolver.toDisplayPath(storagePath);

            // Handle WebP version if available
            let webpStoragePath = null;
            let webpDisplayPath = null;
            if (result.webpUrl) {
                webpStoragePath = imagePathResolver.toStoragePath(result.webpUrl);
                webpDisplayPath = imagePathResolver.toDisplayPath(webpStoragePath);
                logger.debug('WebP version available:', webpStoragePath);
            }

            // Update the image preview
            this.updateImagePreview(inputElement, storagePath, displayPath, webpStoragePath, webpDisplayPath);

        } catch (error) {
            logger.error('Image upload failed:', error);
            showErrorAlert('image_upload_failed');

            // Reset the file input
            inputElement.value = '';

            // Restore UI state
            const questionItem = inputElement.closest('.question-item');
            const imageUploadDiv = questionItem?.querySelector('.image-upload');
            if (imageUploadDiv) {
                imageUploadDiv.style.opacity = '1';
            }
        }
    }

    /**
     * Update image preview after successful upload
     * @param {HTMLInputElement} inputElement - The file input element
     * @param {string} storagePath - The portable storage path (e.g., /uploads/file.gif)
     * @param {string} displayPath - The environment-specific display path
     * @param {string|null} webpStoragePath - The WebP storage path (if available)
     * @param {string|null} webpDisplayPath - The WebP display path (if available)
     */
    updateImagePreview(inputElement, storagePath, displayPath, webpStoragePath = null, webpDisplayPath = null) {
        const questionItem = inputElement.closest('.question-item');
        if (!questionItem) {
            logger.error('Could not find question item for image preview');
            return;
        }

        const imagePreview = questionItem.querySelector('.image-preview');
        const imageElement = questionItem.querySelector('.question-image');

        if (!imagePreview || !imageElement) {
            logger.error('Could not find image preview elements');
            return;
        }

        // Use WebP for display if available (better compression), fallback to original
        const actualDisplayPath = webpDisplayPath || displayPath;
        imageElement.src = actualDisplayPath;

        // Store the portable storage paths for quiz saving
        // Store original path in dataset.url (backwards compatible)
        imageElement.dataset.url = storagePath;
        // Store WebP path separately if available
        if (webpStoragePath) {
            imageElement.dataset.webpUrl = webpStoragePath;
        }
        imageElement.alt = translationManager.getTranslationSync('question_image_alt') || 'Question Image';

        // Show the preview
        show(imagePreview, 'visible-block');

        // Restore UI state
        const imageUploadDiv = questionItem.querySelector('.image-upload');
        if (imageUploadDiv) {
            imageUploadDiv.style.opacity = '1';
        }

        // Trigger live preview update immediately
        if (this.previewManager) {
            setTimeout(() => {
                this.previewManager.updateSplitPreview();
            }, 100);
        }

        logger.debug('Image preview updated - Storage:', storagePath, 'WebP:', webpStoragePath, 'Display:', actualDisplayPath);
    }

    /**
     * Initialize drag and drop for image upload zones
     */
    initializeImageDragDrop() {
        // Use event delegation on the host container
        const hostContainer = dom.get('host-container');
        if (!hostContainer) return;

        // Prevent default drag behaviors on document
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
            document.addEventListener(eventName, (e) => {
                e.preventDefault();
                e.stopPropagation();
            }, false);
        });

        // Handle drag events on image-upload zones
        hostContainer.addEventListener('dragenter', (e) => {
            const uploadZone = e.target.closest('.image-upload');
            if (uploadZone) {
                uploadZone.classList.add('drag-over');
            }
        });

        hostContainer.addEventListener('dragleave', (e) => {
            const uploadZone = e.target.closest('.image-upload');
            if (uploadZone && !uploadZone.contains(e.relatedTarget)) {
                uploadZone.classList.remove('drag-over');
            }
        });

        hostContainer.addEventListener('dragover', (e) => {
            const uploadZone = e.target.closest('.image-upload');
            if (uploadZone) {
                e.preventDefault();
                uploadZone.classList.add('drag-over');
            }
        });

        hostContainer.addEventListener('drop', async (e) => {
            const uploadZone = e.target.closest('.image-upload');
            if (!uploadZone) return;

            e.preventDefault();
            uploadZone.classList.remove('drag-over');

            const files = e.dataTransfer?.files;
            if (!files || files.length === 0) return;

            const file = files[0];
            if (!file.type.startsWith('image/')) {
                showErrorAlert('please_select_image');
                return;
            }

            // Find the file input and trigger upload
            const fileInput = uploadZone.querySelector('input[type="file"]');
            if (fileInput) {
                // Create a DataTransfer to set the files
                const dataTransfer = new DataTransfer();
                dataTransfer.items.add(file);
                fileInput.files = dataTransfer.files;

                // Trigger the upload
                this.uploadImage(fileInput);
            }
        });

        logger.debug('Image drag-drop initialized');
    }

    /**
     * Initialize main event listeners
     */
    initializeEventListeners() {
        // Controls migrated off inline HTML onclick/onchange attributes
        initEventBindings();

        // Screen navigation
        const openHostEditor = () => {
            this.uiManager.showScreen('host-screen');
            // showScreen sends phones to the join screen instead
            if (!isPhone()) this.quizManager.offerDraftRestore();
        };
        bindElement('host-btn', 'click', openHostEditor);
        // The onboarding tour opens the editor itself: ask before the first edit
        bindElement('host-screen', 'focusin', () => this.quizManager.offerDraftRestore());
        // Carry the PIN the hero card is already displaying into the join form.
        // landing.js publishes it as data-live-pin, and only for a real active
        // game — never for the decorative animated digits.
        bindElement('join-btn', 'click', (event) => {
            const livePin = event.currentTarget?.dataset?.livePin;
            const pinInput = dom.get('game-pin-input');
            if (livePin && pinInput && !pinInput.value) pinInput.value = livePin;
            // Carry the name typed on the hero card so the player doesn't retype it.
            const heroName = dom.get('lp-pin-name-input')?.value.trim();
            const nameInput = dom.get('player-name');
            if (heroName && nameInput && !nameInput.value) nameInput.value = heroName;
            this.uiManager.showScreen('join-screen');
        });

        // Landing outro CTA + footer links.
        bindElement('lp-outro-host', 'click', openHostEditor);
        bindElement('lp-foot-host', 'click', openHostEditor);
        bindElement('lp-foot-join', 'click', () => this.uiManager.showScreen('join-screen'));

        // Quick Start buttons
        bindElement('quick-start-btn', 'click', () => this.showQuickStartModal());
        bindElement('cancel-quick-start', 'click', () => this.hideQuickStartModal());

        bindElement('browse-games', 'click', () => this.uiManager.showGameBrowser());
        bindElement('refresh-games', 'click', () => this.uiManager.refreshActiveGames());
        bindElement('back-to-join', 'click', () => this.uiManager.showScreen('join-screen'));

        // Player lobby name edit buttons
        bindElement('edit-name-btn', 'click', () => this.socketManager.showNameEditMode());
        bindElement('save-name-btn', 'click', () => this.submitNameChange());
        bindElement('cancel-name-btn', 'click', () => this.socketManager.hideNameEditMode());

        // Handle keyboard shortcuts in name edit input
        const editNameInput = dom.get('edit-name-input');
        if (editNameInput) {
            editNameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.submitNameChange();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    this.socketManager.hideNameEditMode();
                }
            });
        }

        bindElement('return-to-main', 'click', () => this.resetAndReturnToMenu());
        bindElement('desktop-return-to-main', 'click', () => this.resetAndReturnToMenu());

        // Language selection
        document.querySelectorAll('[data-lang]').forEach(btn => {
            btn.addEventListener('click', () => {
                translationManager.setLanguage(btn.getAttribute('data-lang'));
            });
        });

        // Quiz building
        bindElement('add-question', 'click', () => this.addQuestion());
        bindElement('save-quiz', 'click', () => this.quizManager.saveQuiz());
        bindElement('load-quiz', 'click', () => this.quizManager.showLoadQuizModal());
        bindElement('cancel-load', 'click', () => this.quizManager.hideLoadQuizModal());
        bindElement('import-quiz', 'click', () => this.quizManager.importQuiz());
        bindElement('import-file-input', 'change', (e) => this.quizManager.handleFileImport(e));
        bindElement('preview-quiz', 'click', () => this.showQuizPreview());
        bindElement('cancel-preview', 'click', () => this.hideQuizPreview());
        bindElement('close-preview', 'click', () => this.hideQuizPreview());

        // Game controls
        bindElement('start-hosting', 'click', () => this.startHosting());
        bindElement('start-hosting-top', 'click', () => this.startHosting());
        bindElement('start-hosting-main', 'click', () => this.startHosting());
        bindElement('start-hosting-header-small', 'click', () => this.startHosting());
        bindElement('start-game', 'click', () => this.startGame());
        bindElement('next-question', 'click', (e) => {
            e.preventDefault();
            this.nextQuestion();
        });
        bindElement('join-game', 'click', () => this.joinGame());

        // Enter walks the join form the way the markup's enterkeyhint promises:
        // "next" on the PIN advances, "go" on the name submits. Advancing also
        // selects the name setDefaultPlayerName() prefilled, so typing replaces it.
        bindElement('game-pin-input', 'keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const nameInput = dom.get('player-name');
            if (!nameInput) return;
            nameInput.focus();
            nameInput.select();
        });
        bindElement('player-name', 'keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            this.joinGame();
        });

        bindElement('new-game', 'click', () => this.newGame());
        bindElement('rematch-game', 'click', () => this.triggerRematch());
        bindElement('play-again', 'click', () => this.handlePlayAgain());
        bindElement('exit-to-main', 'click', () => this.exitToMainMenu());

        // Statistics phase control buttons
        bindElement('next-question-stats', 'click', (e) => {
            e.preventDefault();
            this.nextQuestion();
        });
        bindElement('exit-to-main-stats', 'click', () => this.exitToMainMenu());
        bindElement('stop-quiz-btn', 'click', () => this.stopQuiz());
        bindElement('back-to-home-btn', 'click', () => this.backToHomeFromGame());
        bindElement('end-round-btn', 'click', () => this.forceEndQuestion());
        bindElement('mute-students-btn', 'click', () => this.toggleMuteStudents());

        // Auto-save setup
        bindElement('quiz-title', 'input', () => {
            clearTimeout(this.quizManager.autoSaveTimeout);
            this.quizManager.autoSaveTimeout = setTimeout(() => {
                this.quizManager.autoSaveQuiz();
            }, TIMING.AUTO_SAVE_DELAY);
        });

        // Global click handler for PIN copy (with abort signal for cleanup)
        document.addEventListener('click', (e) => {
            if (e.target.closest('#game-pin')) {
                this.copyPinToClipboard(e.target.closest('#game-pin'));
            }
        }, { signal: this.abortController.signal });

        // Note: #numeric-answer-input Enter and #submit-multiple click are bound by
        // PlayerInteractionManager.setupEventListeners(). Binding them here too ran
        // each submission twice, and on the validation-failure path the second run
        // cancelled the first error banner's removal timeout, leaving it on screen.

        // Theme toggle is now handled by SettingsManager.initializeEventListeners()
        // Removed conflicting fallback event listener
        bindElement('fullscreen-toggle', 'click', () => {
            if (this.settingsManager.toggleFullscreen) {
                this.settingsManager.toggleFullscreen();
            } else {
                this.toggleFullscreen();
            }
        });

        // Same toggle from the live-game controls cluster — the header
        // utilities (with #fullscreen-toggle) are hidden while in-host-game.
        bindElement('host-fullscreen-btn', 'click', () => {
            if (this.settingsManager.toggleFullscreen) {
                this.settingsManager.toggleFullscreen();
            } else {
                this.toggleFullscreen();
            }
        });
    }

    /**
     * Copy game PIN to clipboard
     */
    async copyPinToClipboard(pinElement) {
        try {
            const pinDigitsElement = pinElement.querySelector('.pin-digits');
            const pin = pinDigitsElement ? pinDigitsElement.textContent.trim() : pinElement.textContent.trim();

            if (pin && pin !== '------') {
                await navigator.clipboard.writeText(pin);

                // Show visual feedback on the digits element
                const targetElement = pinDigitsElement || pinElement;
                const originalText = targetElement.textContent;
                const originalBg = pinElement.style.backgroundColor;

                pinElement.style.backgroundColor = 'rgba(16, 185, 129, 0.2)';
                targetElement.textContent = translationManager.getTranslationSync('copied') || 'Copied!';

                // Show toast notification
                translationManager.showAlert('success', translationManager.getTranslationSync('pin_copied'));

                // Reset appearance after animation
                setTimeout(() => {
                    targetElement.textContent = originalText;
                    pinElement.style.backgroundColor = originalBg;
                }, 1500);
            }
        } catch (error) {
            logger.error('Failed to copy PIN to clipboard:', error);
            // Fallback: select text for manual copy
            if (window.getSelection) {
                const selection = window.getSelection();
                const range = document.createRange();
                const pinDigitsElement = pinElement.querySelector('.pin-digits');
                range.selectNodeContents(pinDigitsElement || pinElement);
                selection.removeAllRanges();
                selection.addRange(range);
            }
        }
    }

    /**
     * Add a new question to the quiz builder
     */
    addQuestion() {
        addQuestion();
        translationManager.translatePage();
    }

    /**
     * Add a new question and navigate to it
     */
    addQuestionAndScrollToIt() {
        this.addQuestion();

        // Wait for the DOM to update, then navigate to the new question
        setTimeout(() => {
            const hostContainer = dom.get('host-container');
            const isAlwaysPreview = hostContainer?.classList.contains('always-preview');

            if (isAlwaysPreview) {
                // In always-preview mode, use pagination navigation
                window.navigateToNewQuestion?.();
            } else {
                // In normal mode, scroll to the new question
                const questionItems = document.querySelectorAll('.question-item');
                if (questionItems.length > 0) {
                    const lastQuestion = questionItems[questionItems.length - 1];

                    lastQuestion.scrollIntoView({
                        behavior: 'smooth',
                        block: 'start',
                        inline: 'nearest'
                    });

                    // Add subtle highlight effect
                    lastQuestion.style.transition = 'background-color 0.5s ease';
                    lastQuestion.style.backgroundColor = 'rgba(37, 99, 235, 0.05)';

                    setTimeout(() => {
                        lastQuestion.style.backgroundColor = '';
                        setTimeout(() => {
                            lastQuestion.style.transition = '';
                        }, 500);
                    }, 1000);
                }
            }
        }, TIMING.DOM_UPDATE_DELAY);
    }

    /**
     * Start hosting a game
     */
    startHosting() {
        // Phones are join-and-play only. Checked before the debounce so the
        // flag is not consumed by a call that never hosts anything.
        if (isPhone()) {
            logger.info('Hosting is not available on a phone; routing to join');
            this.uiManager.showScreen('join-screen');
            return;
        }

        // Debounce to prevent multiple rapid calls
        if (this.startHostingCalled) {
            logger.debug('startHosting already in progress, ignoring');
            return;
        }
        this.startHostingCalled = true;

        // Reset the flag after debounce delay
        setTimeout(() => {
            this.startHostingCalled = false;
        }, TIMING.LEADERBOARD_DISPLAY_TIME);

        logger.info('startHosting called');
        const title = dom.get('quiz-title')?.value?.trim();
        logger.debug('Quiz title from input field:', title);
        if (!title) {
            showErrorAlert('please_enter_quiz_title');
            return;
        }

        if (this.quizManager.reportTextlessQuestions()) return;

        const questions = this.quizManager.collectQuestions();
        logger.debug('Collected questions:', questions);
        if (questions.length === 0) {
            showErrorAlert('please_add_one_question');
            return;
        }

        const validationErrors = this.quizManager.validateQuestions(questions);
        if (validationErrors.length > 0) {
            translationManager.showAlert('error', validationErrors.join('\n'));
            return;
        }

        // Get quiz settings
        const randomizeQuestions = dom.get('randomize-questions')?.checked;
        const shouldRandomizeAnswers = dom.get('randomize-answers')?.checked;
        const manualAdvancement = dom.get('manual-advancement')?.checked;
        const powerUpsEnabled = dom.get('enable-power-ups')?.checked || false;
        // Default on: missing checkbox must not silently disable the leaderboard
        const showLeaderboardBetweenQuestions = dom.get('show-leaderboard-between')?.checked ?? true;

        // Get scoring configuration for the live game session (threshold in ms)
        const scoringConfig = readScoringConfigFromDOM(dom);

        // Process questions
        let processedQuestions = [...questions];

        if (randomizeQuestions) {
            processedQuestions = shuffleArray(processedQuestions);
        }

        if (shouldRandomizeAnswers) {
            processedQuestions = randomizeAnswers(processedQuestions);
        }

        // The global time limit is already in each question's timeLimit:
        // collectQuestions resolves it through resolveTimeLimit.

        const quizData = {
            quiz: {
                title,
                questions: processedQuestions,
                manualAdvancement,
                powerUpsEnabled,
                showLeaderboardBetweenQuestions,
                randomizeQuestions,
                randomizeAnswers: shouldRandomizeAnswers,
                scoringConfig
            }
        };

        const settings = this.quizManager.collectSettings();
        if (settings.consensusMode) {
            quizData.quiz.consensusMode = true;
            quizData.quiz.consensusThreshold = settings.consensusThreshold;
            quizData.quiz.discussionTime = settings.discussionTime;
            quizData.quiz.allowChat = settings.allowChat;
        }

        // Create game through socket
        logger.debug('About to call createGame with data:', quizData);
        try {
            this.socketManager.createGame(quizData);
            logger.debug('createGame call completed successfully');
        } catch (error) {
            logger.error('Error calling createGame:', error);
        }
    }

    /**
     * Join a game
     */
    joinGame() {
        const pin = dom.get('game-pin-input')?.value?.trim();
        const name = dom.get('player-name')?.value?.trim();

        if (!pin || !name) {
            showErrorAlert('please_enter_pin_and_name');
            return;
        }

        if (pin.length !== 6 || !/^\d+$/.test(pin)) {
            showErrorAlert('pin_must_be_six_digits');
            return;
        }

        if (name.length > LIMITS.MAX_PLAYER_NAME_LENGTH) {
            showErrorAlert('name_max_twenty_chars');
            return;
        }

        // No connection gate here on purpose: a phone arriving from the QR code has
        // the PIN and name pre-filled, so the tap routinely lands before the socket
        // has finished connecting. socket.io buffers the join and flushes it on
        // 'connect'; SocketManager.joinGame() owns the response timeout and retry.
        setItem('quizix_player_name', name);
        this.socketManager.joinGame(pin, name);
    }

    /**
     * Submit player name change from lobby
     */
    submitNameChange() {
        const input = dom.get('edit-name-input');
        if (!input) return;

        const newName = input.value.trim();

        if (!newName) {
            showErrorAlert('name_is_required');
            return;
        }

        if (newName.length > LIMITS.MAX_PLAYER_NAME_LENGTH) {
            showErrorAlert('name_max_twenty_chars');
            return;
        }

        // Validate name content (Unicode-aware)
        if (!/^[\p{L}\p{N}\s\-_'.!?]+$/u.test(newName)) {
            showErrorAlert('name_invalid_characters');
            return;
        }

        setItem('quizix_player_name', newName);
        this.socketManager.changePlayerName(newName);
    }

    /**
     * Join game by PIN (called from game browser)
     */
    joinGameByPin(pin) {
        this.uiManager.joinGameByPin(pin);
    }

    /**
     * Start the game
     */
    startGame() {
        this.socketManager.startGame();
    }

    /**
     * Request next question (manual advancement)
     */
    nextQuestion() {
        logger.debug('CLIENT: Next Question button clicked!');

        // Debounce to prevent double calls
        if (this.nextQuestionCalled) {
            logger.debug('CLIENT: Debounced - ignoring click');
            return;
        }
        this.nextQuestionCalled = true;

        setTimeout(() => {
            this.nextQuestionCalled = false;
        }, TIMING.DEBOUNCE_DELAY);

        logger.debug('CLIENT: Calling socketManager.nextQuestion()');
        this.socketManager.nextQuestion();
    }

    /**
     * Reset game and return to main menu (shared logic for newGame and exitToMainMenu)
     */
    resetAndReturnToMenu() {
        // Abandon any join still waiting for a server answer, so its timeout does
        // not raise a "failed to join" alert over the main menu.
        this.socketManager?.cancelPendingJoin?.();

        // Notify server so the game is cleaned up or enters migration state
        if (this.socketManager?.socket) {
            const isHost = this.gameManager.stateManager?.getGameState()?.isHost;
            if (isHost) {
                // Store current PIN for migration (host may create a new game)
                const currentPin = this.gameManager.stateManager?.gamePin
                    || document.getElementById('game-pin')?.textContent?.trim();
                if (currentPin) {
                    localStorage.setItem('quizix_migration_pin', currentPin);
                }
                this.socketManager.socket.emit('host-starting-new-game');
            } else {
                this.socketManager.socket.emit('leave-game');
            }
        }

        this.gameManager.resetGameState();

        if (this.gameManager.timer) {
            clearInterval(this.gameManager.timer);
            this.gameManager.timer = null;
        }

        this.uiManager.showScreen('main-menu');
    }

    /**
     * Start a new game
     */
    newGame() {
        this.resetAndReturnToMenu();
    }

    /**
     * Exit current game and return to main menu
     */
    exitToMainMenu() {
        this.resetAndReturnToMenu();
        logger.debug('Exited game and returned to main menu');
    }

    /**
     * Force end the current question early (host only)
     */
    forceEndQuestion() {
        if (!this.socketManager?.socket) return;
        this.socketManager.socket.emit('force-end-question');

        // Latch the control: the server holds the reveal for ~1s, and an
        // unlatched button gives no feedback, so hosts click again and hit the
        // 2/s rate limiter. Restored on the next question-start (socket-manager).
        const btn = document.getElementById('end-round-btn');
        if (btn) {
            btn.disabled = true;
            btn.setAttribute('aria-busy', 'true');
            // Keep the label translation-managed: data-translate is what
            // translation-manager re-renders on a language switch.
            btn.setAttribute('data-translate', 'ending_round');
            btn.textContent = translationManager.getTranslationSync('ending_round');
        }
    }

    /**
     * Toggle "mute all students" (host only). Silences game sounds on every
     * connected PLAYER device; this device is unaffected and keeps using the
     * header sound toggle.
     */
    toggleMuteStudents() {
        if (!this.socketManager?.socket) return;

        const muted = !isMuteStudentsActive();
        this.socketManager.socket.emit('set-players-muted', { muted });
        // The server excludes the sender from the broadcast, so the host gets no
        // echo — render optimistically. Server state is authoritative for players
        // and is replayed to them on join/rejoin.
        setMuteStudentsState(muted);
    }

    /**
     * Stop the quiz early and show final results (host only)
     */
    async stopQuiz() {
        const message = translationManager.getTranslationSync('confirm_stop_quiz') || 'Stop the quiz and show results?';
        if (!await confirmModal(message, {
            confirmText: translationManager.getTranslationSync('confirm_ok') || 'OK',
            cancelText: translationManager.getTranslationSync('cancel') || 'Cancel'
        })) return;
        if (this.socketManager?.socket) {
            this.socketManager.socket.emit('stop-quiz');
        }
    }

    /**
     * Leave the game and return to home (host only).
     * Uses the migration path so players can follow to the next game.
     */
    async backToHomeFromGame() {
        const message = translationManager.getTranslationSync('confirm_back_to_home') || 'Leave the game? Players will wait for your next game.';
        if (!await confirmModal(message, {
            confirmText: translationManager.getTranslationSync('confirm_ok') || 'OK',
            cancelText: translationManager.getTranslationSync('cancel') || 'Cancel'
        })) return;
        this.resetAndReturnToMenu();
        logger.debug('Host left game via backToHome — migration path');
    }

    /**
     * Trigger rematch (host only) - emits socket event
     */
    triggerRematch() {
        logger.debug('Rematch triggered');
        if (this.socketManager?.socket) {
            this.socketManager.socket.emit('rematch-game');
        }
    }

    /**
     * Handle play again button - rematch for host, exit for players
     */
    handlePlayAgain() {
        const isHost = this.gameManager?.stateManager?.getGameState()?.isHost ?? false;
        if (isHost) {
            this.triggerRematch();
        } else {
            this.newGame();
        }
    }

    /**
     * Show quiz preview modal
     */
    showQuizPreview() {
        const questions = this.quizManager.collectQuestions();
        if (questions.length === 0) {
            showErrorAlert('please_add_one_question');
            return;
        }

        // The overlay is the element that carries visibility (its inner
        // #preview-modal is just the sheet) — opening the inner div leaves
        // the overlay display:none and nothing appears.
        const modal = dom.get('preview-modal-overlay');
        const previewContainer = dom.get('quiz-preview-container');

        if (!modal || !previewContainer) return;

        previewContainer.innerHTML = '';

        questions.forEach((question, index) => {
            const questionDiv = document.createElement('div');
            questionDiv.className = 'preview-question';

            let questionHTML = `
                <h3>${translationManager.getTranslationSync('question')} ${index + 1}</h3>
                <div class="preview-question-text">${this.mathRenderer.formatCodeBlocks(escapeHtmlPreservingLatex(question.question))}</div>
                <div class="preview-question-meta">
                    <span>${translationManager.getTranslationSync('type')}: ${translationManager.getTranslationSync(question.type)}</span>
                    <span>${translationManager.getTranslationSync('time')}: ${question.timeLimit || question.time || 30}s</span>
                </div>
            `;

            if (question.type === 'multiple-choice' || question.type === 'multiple-correct') {
                questionHTML += '<div class="preview-options">';
                question.options.forEach((option, optIndex) => {
                    const isCorrect = question.type === 'multiple-choice' ?
                        optIndex === question.correctAnswer :
                        (question.correctIndices || question.correctAnswers)?.includes(optIndex);

                    questionHTML += `
                        <div class="preview-option ${isCorrect ? 'correct' : ''}">
                            ${String.fromCharCode(65 + optIndex)}. ${this.mathRenderer.formatCodeBlocks(escapeHtmlPreservingLatex(option))}
                        </div>
                    `;
                });
                questionHTML += '</div>';
            } else if (question.type === 'true-false') {
                questionHTML += `
                    <div class="preview-options">
                        <div class="preview-option ${question.correctAnswer === true ? 'correct' : ''}">A. ${translationManager.getTranslationSync('true')}</div>
                        <div class="preview-option ${question.correctAnswer === false ? 'correct' : ''}">B. ${translationManager.getTranslationSync('false')}</div>
                    </div>
                `;
            } else if (question.type === 'numeric') {
                questionHTML += `
                    <div class="preview-answer">
                        ${translationManager.getTranslationSync('correct_answer')}: ${question.correctAnswer ?? ''}
                        ${question.tolerance ? ` (±${question.tolerance})` : ''}
                    </div>
                `;
            }

            questionDiv.innerHTML = questionHTML;
            previewContainer.appendChild(questionDiv);
        });

        // Render math in preview
        this.mathRenderer.renderMathJax(previewContainer);

        openModal(modal);
    }

    /**
     * Hide quiz preview modal
     */
    hideQuizPreview() {
        const modal = dom.get('preview-modal-overlay');
        if (modal) {
            closeModal(modal);
        }
    }

    /**
     * Initialize toolbar (both horizontal and vertical)
     */
    initializeToolbar() {
        // Horizontal toolbar buttons (in header)
        const toolbarButtons = [
            { id: 'toolbar-add-question', handler: () => this.addQuestionAndScrollToIt() },
            { id: 'toolbar-save', handler: () => this.quizManager.saveQuiz() },
            { id: 'header-save-quiz', handler: () => this.quizManager.saveQuiz() },
            { id: 'toolbar-load', handler: () => this.quizManager.showLoadQuizModal() },
            { id: 'toolbar-ai-gen', handler: () => this.openAIGeneratorModal() },
            { id: 'toolbar-import', handler: () => this.quizManager.importQuiz() },
            { id: 'toolbar-export', handler: () => this.quizManager.exportQuiz() },
            { id: 'toolbar-results', handler: () => this.openResultsViewer() },
            { id: 'toolbar-top', handler: () => this.scrollToTop() },
            { id: 'toolbar-bottom', handler: () => this.scrollToBottom() }
        ];

        // Vertical toolbar buttons (in left sidebar for always-preview mode)
        const verticalToolbarButtons = [
            { id: 'vtoolbar-save', handler: () => this.quizManager.saveQuiz() },
            { id: 'vtoolbar-load', handler: () => this.quizManager.showLoadQuizModal() },
            { id: 'vtoolbar-ai-gen', handler: () => this.openAIGeneratorModal() },
            { id: 'vtoolbar-import', handler: () => this.quizManager.importQuiz() },
            { id: 'vtoolbar-export', handler: () => this.quizManager.exportQuiz() },
            { id: 'vtoolbar-results', handler: () => this.openResultsViewer() }
        ];

        // Connect all toolbar buttons
        [...toolbarButtons, ...verticalToolbarButtons].forEach(({ id, handler }) => {
            const button = document.getElementById(id);
            if (button) {
                button.addEventListener('click', handler);
                logger.debug(`Connected toolbar button: ${id}`);
            }
        });

        // Initialize "More" dropdown menu
        const moreBtn = document.getElementById('vtoolbar-more');
        const moreMenu = document.getElementById('vtoolbar-more-menu');

        if (moreBtn && moreMenu) {
            moreBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const isHidden = moreMenu.classList.contains('hidden');

                if (isHidden) {
                    moreMenu.classList.remove('hidden');
                    moreBtn.setAttribute('aria-expanded', 'true');
                } else {
                    moreMenu.classList.add('hidden');
                    moreBtn.setAttribute('aria-expanded', 'false');
                }
            });

            // Close menu when clicking outside
            document.addEventListener('click', (e) => {
                if (!moreBtn.contains(e.target) && !moreMenu.contains(e.target)) {
                    moreMenu.classList.add('hidden');
                    moreBtn.setAttribute('aria-expanded', 'false');
                }
            });

            // Close menu when clicking an item inside it
            moreMenu.addEventListener('click', () => {
                moreMenu.classList.add('hidden');
                moreBtn.setAttribute('aria-expanded', 'false');
            });
        }
    }

    /**
     * Show screen (wrapper for UI manager)
     */
    showScreen(screenId) {
        this.uiManager.showScreen(screenId);
    }

    /**
     * Load quiz (wrapper for quiz manager)
     */
    loadQuiz(filename) {
        this.quizManager.loadQuiz(filename);
    }

    /**
     * Show the Quick Start modal with the quiz file browser
     */
    async showQuickStartModal() {
        // Quick Start creates a live game; hosting is not available on a phone.
        if (isPhone()) {
            logger.info('Quick Start is not available on a phone; routing to join');
            this.uiManager.showScreen('join-screen');
            return;
        }
        if (this._quickStartLoading) return;

        const modal = dom.get('quick-start-modal');
        if (!modal) return;

        const container = dom.get('quick-start-tree-container');
        if (!container) return;

        this._quickStartLoading = true;

        // Reset selection state
        this._quickStartSelectedFile = null;
        const settingsPanel = dom.get('quick-start-settings');
        if (settingsPanel) settingsPanel.classList.add('hidden');

        // Lazy-init a dedicated FolderTree for quick start
        if (!this._quickStartTree) {
            const { FolderTree } = await import('../ui/components/folder-tree.js');
            this._quickStartTree = new FolderTree(container, {
                onSelect: (type, id) => {
                    if (type === 'quiz') {
                        this._onQuickStartQuizSelected(id);
                    } else {
                        this._hideQuickStartSettings();
                    }
                },
                onDoubleClick: (type, id) => {
                    if (type === 'quiz') this.quickStartQuiz(id);
                },
                onContextMenu: () => {}
            });

            // Move settings panel into the tree body for positioning context
            const body = modal.querySelector('.quick-start-body');
            const settingsPanelEl = dom.get('quick-start-settings');
            if (body && settingsPanelEl) {
                body.appendChild(settingsPanelEl);
            }

            // Wire up launch button and global time toggle
            bindElement('quick-start-launch', 'click', () => {
                if (this._quickStartSelectedFile) {
                    this.quickStartQuiz(this._quickStartSelectedFile);
                }
            });
            const qsGlobalTime = dom.get('qs-use-global-time');
            if (qsGlobalTime) {
                qsGlobalTime.addEventListener('change', () => {
                    const timeRow = dom.get('qs-time-row');
                    if (timeRow) timeRow.classList.toggle('hidden', !qsGlobalTime.checked);
                });
            }
            const qsConsensus = dom.get('qs-consensus-mode');
            if (qsConsensus) {
                qsConsensus.addEventListener('change', () => {
                    const details = dom.get('qs-consensus-details');
                    if (details) details.classList.toggle('hidden', !qsConsensus.checked);
                });
            }
        }

        // Load tree data BEFORE opening modal to avoid empty flash
        try {
            const response = await fetch(APIHelper.getApiUrl('api/quiz-tree'));
            if (response.ok) {
                const treeData = await response.json();
                this._quickStartTree.setData(treeData);
            }
        } catch (error) {
            logger.error('Failed to load quiz tree for quick start:', error);
            this._quickStartLoading = false;
            return;
        }

        this._quickStartLoading = false;

        // Bind overlay click and escape key to close
        if (this._quickStartModalBindings) {
            this._quickStartModalBindings.cleanup();
        }
        this._quickStartModalBindings = createModalBindings(modal, () => this.hideQuickStartModal());

        openModal(modal);
    }

    /**
     * Handle quiz selection in quick start — show settings panel
     */
    async _onQuickStartQuizSelected(filename) {
        this._quickStartSelectedFile = filename;
        const stale = () => this._quickStartSelectedFile !== filename;
        let loadDone;
        this._quickStartLoad = { filename, pending: new Promise((r) => { loadDone = r; }) };

        try {
            let response = await APIHelper.fetchAPI(`api/quiz/${filename}`);
            if (response.status === 401) {
                // Password-protected: unlock, then read the settings with the token
                if (!(await this._ensureQuizUnlocked(filename))) {
                    if (!stale()) this._hideQuickStartSettings();
                    return;
                }
                if (stale()) return;
                response = await APIHelper.fetchAPI(`api/quiz/${filename}`);
            }
            if (stale()) return;
            if (!response.ok) {
                this._hideQuickStartSettings();
                return;
            }
            const data = await response.json();
            if (stale()) return;

            // Read settings from the new `settings` field, falling back to legacy top-level keys
            const s = data.settings || {};
            const get = (key, legacy, fallback) => s[key] ?? data[legacy] ?? fallback;

            // Populate settings panel from quiz file
            const setChecked = (id, val) => { const el = dom.get(id); if (el) el.checked = !!val; };
            const setValue = (id, val) => { const el = dom.get(id); if (el) el.value = val; };

            setChecked('qs-randomize-questions', get('randomizeQuestions', 'randomizeQuestions', false));
            setChecked('qs-randomize-answers', get('randomizeAnswers', 'randomizeAnswers', false));
            setChecked('qs-manual-advancement', get('manualAdvance', 'manualAdvancement', true));
            // Power-ups are a per-session choice; quiz files never store them.
            setChecked('qs-enable-power-ups', false);
            setChecked('qs-show-leaderboard-between',
                get('showLeaderboardBetweenQuestions', 'showLeaderboardBetweenQuestions', true));

            const useGlobal = get('useGlobalTime', 'sameTimeForAll', false);
            setChecked('qs-use-global-time', useGlobal);
            setValue('qs-global-time', get('globalTimeLimit', 'questionTime', 20));
            const timeRow = dom.get('qs-time-row');
            if (timeRow) timeRow.classList.toggle('hidden', !useGlobal);

            // Consensus settings
            const consensus = get('consensusMode', 'consensusMode', false);
            setChecked('qs-consensus-mode', consensus);
            setValue('qs-consensus-threshold', get('consensusThreshold', 'consensusThreshold', '66'));
            setValue('qs-discussion-time', get('discussionTime', 'discussionTime', 30));
            setChecked('qs-allow-chat', get('allowChat', 'allowChat', false));
            const consensusDetails = dom.get('qs-consensus-details');
            if (consensusDetails) consensusDetails.classList.toggle('hidden', !consensus);

            // Scoring config
            const sc = s.scoringConfig || {};
            setChecked('qs-time-bonus-enabled', sc.timeBonusEnabled ?? true);
            setValue('qs-time-bonus-threshold', sc.timeBonusThreshold ?? 0);
            const dm = sc.difficultyMultipliers || {};
            setValue('qs-easy-multiplier', dm.easy ?? 1);
            setValue('qs-medium-multiplier', dm.medium ?? 2);
            setValue('qs-hard-multiplier', dm.hard ?? 3);

            // Position floating settings panel next to selected quiz
            const settingsPanel = dom.get('quick-start-settings');
            if (settingsPanel) {
                settingsPanel.classList.remove('hidden');
                this._positionQuickStartSettings(filename, settingsPanel);
            }
        } catch (error) {
            logger.error('Failed to load quiz settings for quick start:', error);
            if (!stale()) this._hideQuickStartSettings();
        } finally {
            loadDone();
        }
    }

    /**
     * Position the floating settings panel near the selected quiz item
     */
    _positionQuickStartSettings(filename, panel) {
        const container = dom.get('quick-start-tree-container');
        if (!container) return;

        const selectedRow = container.querySelector(`.folder-tree-quiz[data-filename="${filename}"] > .folder-tree-row`);
        if (!selectedRow) return;

        const body = container.closest('.quick-start-body');
        if (!body) return;

        // Calculate position relative to the .quick-start-body container
        const bodyRect = body.getBoundingClientRect();
        const rowRect = selectedRow.getBoundingClientRect();

        const top = rowRect.bottom - bodyRect.top;
        const right = 0;

        panel.style.top = `${top + 4}px`;
        panel.style.right = `${right}px`;
        panel.style.left = '';

        // Ensure panel is visible within the modal
        requestAnimationFrame(() => {
            panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
    }

    /**
     * Hide the quick start settings panel
     */
    _hideQuickStartSettings() {
        this._quickStartSelectedFile = null;
        const settingsPanel = dom.get('quick-start-settings');
        if (settingsPanel) settingsPanel.classList.add('hidden');
    }

    /**
     * Hide the Quick Start modal
     */
    hideQuickStartModal() {
        const modal = dom.get('quick-start-modal');
        if (modal) closeModal(modal);
        if (this._quickStartModalBindings) {
            this._quickStartModalBindings.cleanup();
            this._quickStartModalBindings = null;
        }
    }

    /**
     * Read settings from the Quick Start panel UI
     */
    _collectQuickStartSettings() {
        return {
            randomizeQuestions: dom.get('qs-randomize-questions')?.checked ?? false,
            randomizeAnswers: dom.get('qs-randomize-answers')?.checked ?? false,
            manualAdvancement: dom.get('qs-manual-advancement')?.checked ?? true,
            sameTimeForAll: dom.get('qs-use-global-time')?.checked ?? false,
            questionTime: clampTimeLimit(dom.get('qs-global-time')?.value, 20),
            powerUpsEnabled: dom.get('qs-enable-power-ups')?.checked ?? false,
            showLeaderboardBetweenQuestions: dom.get('qs-show-leaderboard-between')?.checked ?? true,
            consensusMode: dom.get('qs-consensus-mode')?.checked ?? false,
            consensusThreshold: dom.get('qs-consensus-threshold')?.value ?? '66',
            discussionTime: clampDiscussionTime(dom.get('qs-discussion-time')?.value, 30),
            allowChat: dom.get('qs-allow-chat')?.checked ?? false,
            scoringConfig: readScoringConfigFromDOM(dom, { prefix: 'qs-' })
        };
    }

    /**
     * Make sure a password-protected quiz can be read: true at once when the
     * file is unprotected or a cached unlock token is still valid, otherwise
     * prompt until unlocked. False when cancelled or on any failure.
     */
    async _ensureQuizUnlocked(filename) {
        const cached = APIHelper.quizUnlockTokens.get(filename);
        if (cached && cached.expiresAt > Date.now()) return true;

        // One prompt per file: a double click calls this three times.
        if (!this._unlockInFlight) this._unlockInFlight = new Map();
        const inFlight = this._unlockInFlight.get(filename);
        if (inFlight) return inFlight;
        const run = this._promptQuizUnlock(filename);
        this._unlockInFlight.set(filename, run);
        try {
            return await run;
        } finally {
            this._unlockInFlight.delete(filename);
        }
    }

    async _promptQuizUnlock(filename) {
        try {
            const authResponse = await APIHelper.fetchAPI(`api/requires-auth/quiz/${filename}`);
            if (!authResponse.ok) return false;

            const { requiresAuth } = await authResponse.json();
            if (!requiresAuth) return true;

            if (!this._passwordModal) {
                const { PasswordModal } = await import('../ui/components/password-modal.js');
                this._passwordModal = new PasswordModal();
            }

            const displayName = filename.replace('.json', '');
            for (;;) {
                let password;
                try {
                    password = await this._passwordModal.promptPassword(displayName);
                } catch {
                    return false; // User cancelled
                }

                const unlockRes = await APIHelper.fetchAPI('api/unlock', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ itemId: filename, itemType: 'quiz', password })
                });

                if (unlockRes.ok) return true;
                if (unlockRes.status === 429) {
                    toastNotifications.show(
                        translationManager.getTranslationSync('too_many_attempts') || 'Too many attempts.',
                        'error'
                    );
                    return false;
                }
                if (unlockRes.status !== 401) return false;
                toastNotifications.show(
                    translationManager.getTranslationSync('incorrect_password') || 'Incorrect password',
                    'error'
                );
                // Loop continues, re-prompt
            }
        } catch (error) {
            logger.error('Quick start auth check failed:', error);
            return false;
        }
    }

    /**
     * Quick start a quiz: fetch it and go straight to the game lobby
     */
    async quickStartQuiz(filename) {
        // No modal, no fetch, no game creation on a phone.
        if (isPhone()) {
            logger.info('Quick Start is not available on a phone; routing to join');
            this.uiManager.showScreen('join-screen');
            return;
        }

        if (!(await this._ensureQuizUnlocked(filename))) return;

        // Let a pending settings load for this file fill the panel first
        const load = this._quickStartLoad;
        if (load && load.filename === filename) await load.pending;

        this.hideQuickStartModal();

        try {
            const response = await APIHelper.fetchAPI(`api/quiz/${filename}`);
            const data = await response.json();

            if (!response.ok || !data?.questions?.length) {
                showErrorAlert('failed_load_quiz');
                return;
            }

            // All settings come from the quick-start panel (pre-populated from quiz file)
            const panel = this._collectQuickStartSettings();

            const title = data.title || filename.replace('.json', '');
            let questions = [...data.questions];

            if (panel.randomizeQuestions) questions = shuffleArray(questions);
            if (panel.randomizeAnswers) questions = randomizeAnswers(questions);
            if (panel.sameTimeForAll) applyGlobalTime(questions, panel.questionTime);

            const quizData = {
                quiz: {
                    title,
                    questions,
                    manualAdvancement: panel.manualAdvancement,
                    powerUpsEnabled: panel.powerUpsEnabled,
                    showLeaderboardBetweenQuestions: panel.showLeaderboardBetweenQuestions,
                    randomizeQuestions: panel.randomizeQuestions,
                    randomizeAnswers: panel.randomizeAnswers,
                    sameTimeForAll: panel.sameTimeForAll,
                    questionTime: panel.questionTime,
                    scoringConfig: panel.scoringConfig
                }
            };

            if (panel.consensusMode) {
                quizData.quiz.consensusMode = true;
                quizData.quiz.consensusThreshold = panel.consensusThreshold;
                quizData.quiz.discussionTime = panel.discussionTime;
                quizData.quiz.allowChat = panel.allowChat;
            }

            this.socketManager.createGame(quizData);
        } catch (error) {
            logger.error('Quick start failed:', error);
            showErrorAlert('failed_load_quiz');
        }
    }

    /**
     * Start practice mode with a quiz
     * @param {string} filename - Quiz filename to practice
     */
    async startPracticeMode(filename) {
        logger.debug('Starting practice mode for:', filename);

        // Close the load quiz modal
        this.quizManager.hideLoadQuizModal();

        // Start practice mode
        const success = await this.practiceModeManager.startPracticeMode(filename);
        if (!success) {
            toastNotifications.show(
                translationManager.getTranslationSync('failed_start_practice') || 'Failed to start practice mode',
                'error'
            );
        }
    }

    /**
     * Get socket connection status
     */
    isConnected() {
        return this.socketManager.isConnected();
    }

    /**
     * Get current theme
     */
    getCurrentTheme() {
        return this.settingsManager.getSetting('theme');
    }

    /**
     * Get sound enabled status - delegates to SettingsManager which reads from SoundManager
     */
    isSoundEnabled() {
        return this.settingsManager.getSoundEnabled();
    }

    /**
     * Open AI Generator Modal
     */
    async openAIGeneratorModal() {
        logger.info('Opening AI Generator Modal');

        // Lazy load AI generator if not already loaded
        if (!this.aiGenerator) {
            try {
                logger.debug('Lazy loading AI Generator...');
                const { AIQuestionGenerator } = await import('../ai/generator.js');
                this.aiGenerator = new AIQuestionGenerator();

                // Wire up dependency injection for AIQuestionGenerator
                this.aiGenerator.setQuizManager(this.quizManager);
                this.aiGenerator.setAddQuestionFunction(() => this.addQuestion());

                logger.debug('AI Generator lazy loaded and initialized');
            } catch (error) {
                logger.error('Failed to lazy load AI Generator:', error);
                // Show fallback modal if available
                const modal = document.getElementById('ai-generator-modal');
                if (modal) {
                    openModal(modal);
                }
                return;
            }
        }

        // Use the AI generator's openModal method
        if (this.aiGenerator.openModal) {
            this.aiGenerator.openModal();
        } else {
            // Fallback: open modal directly
            logger.warn('AI Generator openModal method not available, using fallback');
            const modal = document.getElementById('ai-generator-modal');
            if (modal) {
                openModal(modal);
            }
        }
    }

    /**
     * Open Results Viewer with lazy loading
     */
    async openResultsViewer() {
        logger.info('Opening Results Viewer');

        try {
            // Lazy load results viewer if not already loaded
            if (!window.resultsViewer) {
                logger.debug('Lazy loading Results Viewer...');
                const { resultsViewer } = await import('../utils/results-viewer.js');
                window.resultsViewer = resultsViewer;
                logger.debug('Results Viewer lazy loaded and available globally');
            }

            // Open the results viewer modal
            window.resultsViewer.showModal();
            logger.debug('Results Viewer modal opened');

        } catch (error) {
            logger.error('Failed to lazy load Results Viewer:', error);
            // Show fallback error message
            showErrorAlert('results_viewer_failed');
        }
    }

    /**
     * Toggle preview mode (connected to PreviewManager)
     */
    togglePreviewMode() {
        logger.debug('Toggle preview mode called');
        if (this.previewManager) {
            this.previewManager.togglePreviewMode();
        } else {
            logger.debug('PreviewManager not available');
        }
    }

    /**
     * Fallback theme toggle
     */
    toggleTheme() {
        logger.info('Fallback theme toggle called');
        const body = document.body;
        const themeToggle = dom.get('theme-toggle');

        const currentTheme = body.getAttribute('data-theme') || 'light';
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';

        // Suppresses transitions for the swap frame (see index.html)
        window.applyThemeAttributes(newTheme);
        if (themeToggle) {
            // New SVG-based header: swap via data-icon-state (see header.css)
            themeToggle.dataset.iconState = newTheme;
            themeToggle.setAttribute('aria-pressed', newTheme === 'dark' ? 'true' : 'false');
        }
        // Save to quizSettings format for consistency with SettingsManager
        const savedSettings = getJSON('quizSettings', {});
        savedSettings.theme = newTheme;
        setJSON('quizSettings', savedSettings);
        logger.debug('Theme switched to:', newTheme);
    }

    /**
     * Fallback fullscreen toggle
     */
    toggleFullscreen() {
        logger.info('Fallback fullscreen toggle called');
        try {
            if (document.fullscreenElement) {
                document.exitFullscreen().catch(err => {
                    logger.warn('Could not exit fullscreen:', err);
                });
            } else {
                document.documentElement.requestFullscreen().catch(err => {
                    logger.warn('Could not enter fullscreen:', err);
                });
            }
        } catch (error) {
            logger.warn('Fullscreen not supported or not allowed:', error);
        }
    }

    /**
     * Scroll to top (wrapper for global function)
     */
    scrollToTop() {
        if (window.scrollToTop) {
            window.scrollToTop();
        }
    }

    /**
     * Scroll to bottom
     */
    scrollToBottom() {
        const hostContainer = document.querySelector('.host-container');
        const quizEditor = document.querySelector('.quiz-editor-section');
        const isPreviewMode = hostContainer?.classList.contains('split-screen');

        if (quizEditor) {
            if (isPreviewMode) {
                quizEditor.scrollTo({ top: quizEditor.scrollHeight, behavior: 'smooth' });
            } else {
                if (hostContainer && hostContainer.scrollHeight > hostContainer.clientHeight) {
                    hostContainer.scrollTo({ top: hostContainer.scrollHeight, behavior: 'smooth' });
                } else {
                    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
                }

                if (quizEditor.scrollHeight > quizEditor.clientHeight) {
                    quizEditor.scrollTo({ top: quizEditor.scrollHeight, behavior: 'smooth' });
                }
            }
        } else {
            window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
        }
    }

    // Test logger system removed - logger working correctly

    /**
     * Set default player name
     */
    setDefaultPlayerName() {
        const el = dom.get('player-name');
        if (!el || el.value) return;
        // Prefill the last name used on this device; a first visit (the common
        // case for a phone scanning the QR) still gets a random name so Join
        // works without typing.
        const stored = getItem('quizix_player_name', '');
        if (stored) {
            el.value = stored;
            return;
        }
        const playerNumber = Math.floor(Math.random() * LIMITS.MAX_PLAYER_NUMBER) + 1;
        el.value = `${translationManager.getTranslationSync('default_player_name') || 'Player'}${playerNumber}`;
    }

    /**
     * Check for pending rejoin data on page load.
     * If sessionStorage has reconnection info, attempt to rejoin once connected.
     */
    _checkForPendingRejoin() {
        if (!this.socketManager) return;

        const data = this.socketManager._getValidReconnectData();
        if (!data) return;

        logger.info('Found pending rejoin data, will attempt rejoin on connect:', { pin: data.pin });

        // Show rejoin banner as visual fallback while auto-rejoin is attempted
        this.socketManager._showRejoinBanner();

        // Wait for socket connection before attempting rejoin
        if (this.socket.connected) {
            this.socketManager._attemptRejoin();
        } else {
            this.socket.once('connect', () => {
                this.socketManager._attemptRejoin();
            });
        }
    }

    /**
     * Cleanup method for proper resource management
     */
    cleanup() {
        logger.debug('QuizGame cleanup started');

        // Abort all document-level event listeners
        if (this.abortController) {
            this.abortController.abort();
            logger.debug('AbortController aborted - document listeners removed');
        }

        // Clear any timers or intervals if needed
        if (this.gameManager && this.gameManager.timer) {
            clearInterval(this.gameManager.timer);
            this.gameManager.timer = null;
        }

        logger.debug('QuizGame cleanup completed');
    }
}