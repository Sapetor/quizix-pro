/**
 * Question Utilities Module
 * Handles question creation and manipulation utilities
 *
 * Note: Extraction/population logic has been moved to QuestionTypeRegistry
 * This file now only contains utilities for question HTML generation and answer randomization
 */

import { logger, LIMITS } from '../core/config.js';

// Numbers the radio group of each question element. Never reused: a group name
// shared by two questions makes the browser uncheck one of the two answers.
let radioGroupId = 0;

export class QuestionUtils {
    /**
     * Generate HTML for a new question
     * @param {number} questionCount - The index of the question being created
     * @returns {string} - HTML string for the question
     */
    generateQuestionHTML(questionCount) {
        const radioGroup = `mc-correct-${radioGroupId++}`;
        return `
            <div class="question-header" onclick="toggleQuestionCollapse(this.parentElement)">
                <span class="collapse-indicator"></span>
                <h3><span data-translate="question">Question</span> ${questionCount + 1}</h3>
                <div class="collapsed-meta">
                    <span class="collapsed-type-badge">Multiple</span>
                    <span class="collapsed-difficulty-badge">M</span>
                </div>
                <div class="question-header-actions">
                    <button type="button" class="btn-icon btn-remove" onclick="event.stopPropagation(); removeQuestion(this)" title="Remove question" data-translate-title="remove_question_tooltip">✕</button>
                </div>
            </div>
            <div class="question-body">
            <div class="question-meta">
                <h4 class="question-meta-title" data-translate="question_settings">Question Settings</h4>
                <div class="qm-field qm-field--type">
                    <span class="qm-label ed-mono" data-translate="type_label">Type</span>
                    <select class="question-type" onchange="updateQuestionType(this)">
                        <option value="multiple-choice" data-translate="multiple_choice">Multiple Choice</option>
                        <option value="multiple-correct" data-translate="multiple_correct">Multi-Select</option>
                        <option value="true-false" data-translate="true_false">True/False</option>
                        <option value="numeric" data-translate="numeric_answer">Numeric Answer</option>
                        <option value="ordering" data-translate="ordering">Ordering</option>
                    </select>
                </div>

                <div class="qm-field qm-field--difficulty">
                    <span class="qm-label ed-mono" data-translate="difficulty_label">Difficulty</span>
                    <select class="question-difficulty">
                        <option value="easy" data-translate="easy">Easy</option>
                        <option value="medium" selected data-translate="medium">Medium</option>
                        <option value="hard" data-translate="hard">Hard</option>
                    </select>
                </div>

                <div class="qm-field qm-field--time time-limit-container">
                    <label>
                        <span class="qm-label" data-translate="time_seconds">Time (sec)</span>
                        <span class="qm-stepper">
                            <input type="number" class="question-time-limit ed-mono" min="5" max="300" value="20" onchange="updateTimeLimit(this)">
                            <span class="qm-step-btns">
                                <button type="button" class="qm-step" data-step="1" tabindex="-1" aria-hidden="true">▲</button>
                                <button type="button" class="qm-step" data-step="-1" tabindex="-1" aria-hidden="true">▼</button>
                            </span>
                        </span>
                    </label>
                </div>

                <div class="qm-field qm-field--points">
                    <span class="qm-label ed-mono" data-translate="points_label">Points</span>
                    <span class="question-points-display ed-mono">200</span>
                </div>

                <div class="concept-tags-container">
                    <label data-translate="concepts">Concepts</label>
                    <span class="concept-max ed-mono" data-translate="concepts_max">· max 5</span>
                    <div class="concept-tags-input">
                        <div class="concept-tags-list"></div>
                        <input type="text" class="concept-input" placeholder="Add concept..." data-translate-placeholder="add_concept" maxlength="30">
                    </div>
                    <div class="concept-hint" data-translate="concept_hint">Press Enter to add (max 5)</div>
                </div>
            </div>

            <div class="question-content">
                <div class="question-text-row">
                    <div class="question-text-card">
                        <textarea class="question-text" placeholder="Enter your question (supports LaTeX and code blocks)" data-translate-placeholder="enter_question_with_latex"></textarea>
                        <div class="qt-card-footer" aria-hidden="true">
                            <span class="qt-hint ed-mono tex2jax_ignore">LATEX $x^2$</span>
                            <span class="qt-count ed-mono">0</span>
                        </div>
                    </div>

                    <div class="image-upload">
                        <label data-translate="add_image">Add Image</label>
                        <span class="image-zone-label ed-mono" data-translate="image_label">Image</span>
                        <span class="image-drop-hint" data-translate="image_drop_hint">drag &amp; drop or click</span>
                        <input type="file" class="image-input" accept="image/*" onchange="uploadImage(this)">
                        <div class="image-preview" style="display: none;">
                            <img class="question-image" src="" alt="Question Image" style="max-width: 200px; max-height: 150px;">
                            <button type="button" class="remove-image" onclick="removeImage(this)" data-translate="remove_image">Remove Image</button>
                        </div>
                    </div>
                </div>

                <div class="video-section hidden">
                    <div class="video-tabs">
                        <button type="button" class="video-tab active" data-target="question">Question Animation</button>
                        <button type="button" class="video-tab" data-target="explanation">Explanation Animation</button>
                        <button type="button" class="manim-help-btn" title="Manim Tutorial">?</button>
                    </div>
                    <div class="video-panel" data-panel="question">
                        <div class="manim-ai-section">
                            <div class="manim-ai-description">
                                <label data-translate="manim_ai_describe">Describe your animation:</label>
                                <textarea class="manim-ai-input" rows="3" placeholder="e.g., Show a circle with radius 2 being drawn, then display its area formula" data-translate-placeholder="manim_ai_placeholder"></textarea>
                            </div>
                            <div class="manim-ai-actions">
                                <button type="button" class="generate-manim-btn" data-placement="question" data-translate="manim_ai_generate">Generate with AI</button>
                                <button type="button" class="regenerate-manim-btn hidden" data-placement="question" data-translate="manim_ai_regenerate">Regenerate</button>
                                <button type="button" class="manim-ai-config-toggle" title="AI Settings" data-translate-title="manim_ai_settings">⚙</button>
                                <span class="manim-ai-status hidden"></span>
                            </div>
                            <div class="manim-ai-config hidden">
                                <div class="manim-ai-config-row">
                                    <label data-translate="manim_ai_provider">Provider:</label>
                                    <select class="manim-ai-provider-select">
                                        <option value="ollama">Ollama (Local)</option>
                                        <option value="openai">OpenAI</option>
                                        <option value="claude">Claude</option>
                                        <option value="gemini">Gemini</option>
                                    </select>
                                </div>
                                <div class="manim-ai-config-row">
                                    <label data-translate="manim_ai_model">Model:</label>
                                    <select class="manim-ai-model-select"></select>
                                </div>
                                <div class="manim-ai-config-row manim-ai-key-row hidden">
                                    <label>API Key:</label>
                                    <span class="manim-ai-key-hint" data-translate="manim_ai_key_shared">(shared with question generator)</span>
                                </div>
                            </div>
                        </div>
                        <div class="manim-code-editor">
                            <label>Manim Code:</label>
                            <textarea class="manim-code question-manim-code" spellcheck="false" data-gramm="false" placeholder="from manim import *&#10;class MyScene(Scene):&#10;    def construct(self):&#10;        ..." rows="6"></textarea>
                            <div class="manim-actions">
                                <button type="button" class="render-manim-btn" data-placement="question">Render Animation</button>
                                <span class="render-status hidden"></span>
                            </div>
                        </div>
                        <div class="video-preview hidden">
                            <video class="question-video" controls preload="metadata"></video>
                            <button type="button" class="remove-video" data-placement="question">Remove Video</button>
                        </div>
                    </div>
                    <div class="video-panel hidden" data-panel="explanation">
                        <div class="manim-ai-section">
                            <div class="manim-ai-description">
                                <label data-translate="manim_ai_describe">Describe your animation:</label>
                                <textarea class="manim-ai-input" rows="3" placeholder="e.g., Show a circle with radius 2 being drawn, then display its area formula" data-translate-placeholder="manim_ai_placeholder"></textarea>
                            </div>
                            <div class="manim-ai-actions">
                                <button type="button" class="generate-manim-btn" data-placement="explanation" data-translate="manim_ai_generate">Generate with AI</button>
                                <button type="button" class="regenerate-manim-btn hidden" data-placement="explanation" data-translate="manim_ai_regenerate">Regenerate</button>
                                <button type="button" class="manim-ai-config-toggle" title="AI Settings" data-translate-title="manim_ai_settings">⚙</button>
                                <span class="manim-ai-status hidden"></span>
                            </div>
                            <div class="manim-ai-config hidden">
                                <div class="manim-ai-config-row">
                                    <label data-translate="manim_ai_provider">Provider:</label>
                                    <select class="manim-ai-provider-select">
                                        <option value="ollama">Ollama (Local)</option>
                                        <option value="openai">OpenAI</option>
                                        <option value="claude">Claude</option>
                                        <option value="gemini">Gemini</option>
                                    </select>
                                </div>
                                <div class="manim-ai-config-row">
                                    <label data-translate="manim_ai_model">Model:</label>
                                    <select class="manim-ai-model-select"></select>
                                </div>
                                <div class="manim-ai-config-row manim-ai-key-row hidden">
                                    <label>API Key:</label>
                                    <span class="manim-ai-key-hint" data-translate="manim_ai_key_shared">(shared with question generator)</span>
                                </div>
                            </div>
                        </div>
                        <div class="manim-code-editor">
                            <label>Manim Code:</label>
                            <textarea class="manim-code explanation-manim-code" spellcheck="false" data-gramm="false" placeholder="from manim import *&#10;class ExplainScene(Scene):&#10;    def construct(self):&#10;        ..." rows="6"></textarea>
                            <div class="manim-actions">
                                <button type="button" class="render-manim-btn" data-placement="explanation">Render Animation</button>
                                <span class="render-status hidden"></span>
                            </div>
                        </div>
                        <div class="video-preview hidden">
                            <video class="explanation-video" controls preload="metadata"></video>
                            <button type="button" class="remove-video" data-placement="explanation">Remove Video</button>
                        </div>
                    </div>
                </div>
            </div>
            
            <div class="answer-options multiple-choice-options">
                <div class="options-checkboxes">
                    <label class="option-wrapper" data-option="0">
                        <input type="radio" class="correct-option" name="${radioGroup}" data-option="0" checked>
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="triangle">▲</span>
                        <input type="text" class="option" placeholder="Option A" data-translate-placeholder="option_a">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="1">
                        <input type="radio" class="correct-option" name="${radioGroup}" data-option="1">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="diamond">◆</span>
                        <input type="text" class="option" placeholder="Option B" data-translate-placeholder="option_b">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="2">
                        <input type="radio" class="correct-option" name="${radioGroup}" data-option="2">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="circle">●</span>
                        <input type="text" class="option" placeholder="Option C" data-translate-placeholder="option_c">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="3">
                        <input type="radio" class="correct-option" name="${radioGroup}" data-option="3">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="square">■</span>
                        <input type="text" class="option" placeholder="Option D" data-translate-placeholder="option_d">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                </div>
            </div>

            <div class="answer-options multiple-correct-options" style="display: none;">
                <div class="options-checkboxes">
                    <label class="option-wrapper" data-option="0">
                        <input type="checkbox" class="correct-option" data-option="0">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="triangle">▲</span>
                        <input type="text" class="option" placeholder="Option A" data-translate-placeholder="option_a">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="1">
                        <input type="checkbox" class="correct-option" data-option="1">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="diamond">◆</span>
                        <input type="text" class="option" placeholder="Option B" data-translate-placeholder="option_b">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="2">
                        <input type="checkbox" class="correct-option" data-option="2">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="circle">●</span>
                        <input type="text" class="option" placeholder="Option C" data-translate-placeholder="option_c">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                    <label class="option-wrapper" data-option="3">
                        <input type="checkbox" class="correct-option" data-option="3">
                        <span class="opt-drag" aria-hidden="true"></span>
                        <span class="option-shape" data-shape="square">■</span>
                        <input type="text" class="option" placeholder="Option D" data-translate-placeholder="option_d">
                        <span class="opt-pill ed-mono"><span class="opt-pill-on" data-translate="correct_pill">✓ Correct</span><span class="opt-pill-off" data-translate="mark_correct_pill">Mark</span></span>
                    </label>
                </div>
            </div>

            <div class="answer-options true-false-options" style="display: none;">
                <span class="qm-label ed-mono tf-label" data-translate="correct_answer">Correct Answer</span>
                <select class="correct-answer">
                    <option value="true" data-translate="true">True</option>
                    <option value="false" data-translate="false">False</option>
                </select>
                <div class="tf-cards">
                    <button type="button" class="tf-card tf-card--true" data-tf="true">
                        <span class="tf-card-word ed-serif" data-translate="true">True</span>
                        <span class="tf-card-state tf-card-state--on ed-mono" data-translate="correct_pill">✓ Correct</span>
                        <span class="tf-card-state tf-card-state--off ed-mono" data-translate="mark_correct_pill">Mark</span>
                    </button>
                    <button type="button" class="tf-card tf-card--false" data-tf="false">
                        <span class="tf-card-word ed-serif" data-translate="false">False</span>
                        <span class="tf-card-state tf-card-state--on ed-mono" data-translate="correct_pill">✓ Correct</span>
                        <span class="tf-card-state tf-card-state--off ed-mono" data-translate="mark_correct_pill">Mark</span>
                    </button>
                </div>
                <label class="tf-poll-toggle">
                    <input type="checkbox" class="tf-poll">
                    <span class="tf-poll-label ed-mono" data-translate="poll_mode_label">Poll — no correct answer</span>
                </label>
                <p class="tf-poll-hint" data-translate="poll_mode_hint">Students answer True or False; nobody is marked right or wrong and no points are awarded.</p>
            </div>
            
            <div class="answer-options numeric-options" style="display: none;">
                <label data-translate="correct_answer">Correct Answer</label>
                <input type="number" class="numeric-answer" data-translate-placeholder="enter_numeric_answer" step="any" autocomplete="off" data-lpignore="true" data-1p-ignore>
                <label data-translate="tolerance">Tolerance</label>
                <input type="number" class="numeric-tolerance" placeholder="0.1" step="any" value="0.1">
            </div>

            <div class="answer-options ordering-options" style="display: none;">
                <div class="ordering-instruction" data-translate="ordering_instruction">Enter items in the correct order (top to bottom):</div>
                <div class="ordering-items">
                    <div class="ordering-item" data-order="0">
                        <span class="ordering-handle">☰</span>
                        <input type="text" class="ordering-option" data-option="0" placeholder="First item" data-translate-placeholder="ordering_item_1">
                        <span class="ordering-number">1</span>
                    </div>
                    <div class="ordering-item" data-order="1">
                        <span class="ordering-handle">☰</span>
                        <input type="text" class="ordering-option" data-option="1" placeholder="Second item" data-translate-placeholder="ordering_item_2">
                        <span class="ordering-number">2</span>
                    </div>
                    <div class="ordering-item" data-order="2">
                        <span class="ordering-handle">☰</span>
                        <input type="text" class="ordering-option" data-option="2" placeholder="Third item" data-translate-placeholder="ordering_item_3">
                        <span class="ordering-number">3</span>
                    </div>
                    <div class="ordering-item" data-order="3">
                        <span class="ordering-handle">☰</span>
                        <input type="text" class="ordering-option" data-option="3" placeholder="Fourth item" data-translate-placeholder="ordering_item_4">
                        <span class="ordering-number">4</span>
                    </div>
                </div>
            </div>

            <div class="explanation-section">
                <details>
                    <summary><span data-translate="explanation_optional">Explanation (optional)</span><span class="explanation-hint" data-translate="explanation_hint">shown after answering</span></summary>
                    <textarea class="question-explanation" placeholder="Explain why the correct answer is correct..." data-translate-placeholder="explanation_placeholder"></textarea>
                </details>
            </div>
            </div>
        `;
    }

    /**
     * Shuffle an array using Fisher-Yates algorithm
     * @param {Array} array - Array to shuffle
     * @returns {Array} - Shuffled array
     */
    shuffleArray(array) {
        const shuffled = [...array];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        return shuffled;
    }

    /**
     * Randomize answer positions for multiple choice questions
     * @param {Array} questions - Array of questions
     * @returns {Array} - Questions with randomized answers
     */
    randomizeAnswers(questions) {
        return questions.map(question => {
            // Only randomize multiple-choice and multiple-correct questions
            if (question.type === 'multiple-choice' || question.type === 'multiple-correct') {
                if (!question.options || question.options.length < 2) {
                    return question; // Skip if not enough options
                }

                // Create array of indices and shuffle them
                const indices = question.options.map((_, index) => index);
                const shuffledIndices = this.shuffleArray(indices);

                // Create new options array based on shuffled indices
                const newOptions = shuffledIndices.map(oldIndex => question.options[oldIndex]);

                // Update correct answer mapping
                const newQuestion = { ...question, options: newOptions };

                if (question.type === 'multiple-choice') {
                    // Find where the original correct answer ended up
                    // Support both correctAnswer and correctIndex (server prefers correctIndex)
                    const oldCorrectIndex = question.correctIndex !== undefined
                        ? question.correctIndex
                        : question.correctAnswer;
                    const newCorrectIndex = shuffledIndices.indexOf(oldCorrectIndex);
                    // Update BOTH fields to ensure consistency with server
                    newQuestion.correctAnswer = newCorrectIndex;
                    newQuestion.correctIndex = newCorrectIndex;
                } else if (question.type === 'multiple-correct') {
                    // Map all correct answer indices to their new positions
                    // Support both correctAnswers and correctIndices (server prefers correctIndices)
                    const oldCorrectAnswers = question.correctIndices || question.correctAnswers || [];
                    const newCorrectAnswers = oldCorrectAnswers.map(oldIndex =>
                        shuffledIndices.indexOf(oldIndex)
                    ).sort();
                    // Update BOTH fields to ensure consistency with server
                    newQuestion.correctAnswers = newCorrectAnswers;
                    newQuestion.correctIndices = newCorrectAnswers;
                }

                return newQuestion;
            }

            // Return unchanged for true-false and numeric questions
            return question;
        });
    }
}

// Create global instance for backward compatibility
const questionUtils = new QuestionUtils();

/**
 * Integer value of a number input, kept in the range the server schema accepts
 * (services/validation-schemas.js). An input's min/max do not limit typed text.
 * @param {string} value - input value
 * @param {number} min
 * @param {number} max
 * @param {*} fallback - returned when the value is empty or not a number
 */
export function clampInt(value, min, max, fallback) {
    const number = parseInt(value, 10);
    return isNaN(number) ? fallback : Math.min(Math.max(number, min), max);
}

/** Question time in seconds, 5-300. */
export function clampTimeLimit(value, fallback) {
    return clampInt(value, LIMITS.MIN_TIME_LIMIT, LIMITS.MAX_TIME_LIMIT, fallback);
}

/** Consensus discussion time in seconds, 10-300. */
export function clampDiscussionTime(value, fallback) {
    return clampInt(value, LIMITS.MIN_DISCUSSION_TIME, LIMITS.MAX_DISCUSSION_TIME, fallback);
}

/**
 * Effective time limit (seconds) for a `.question-item`, honoring the
 * global-time setting. Single source of truth shared by the save path
 * (quiz-manager.extractQuestionData) and the sidebar/preview displays.
 * @param {Element} questionItem - a `.question-item` DOM node
 * @returns {number} seconds (default 30 when the field is empty/invalid)
 */
export function resolveTimeLimit(questionItem) {
    if (document.getElementById('use-global-time')?.checked) {
        const globalVal = clampTimeLimit(document.getElementById('global-time-limit')?.value, null);
        if (globalVal !== null) return globalVal;
    }
    return clampTimeLimit(questionItem?.querySelector('.question-time-limit')?.value, 30);
}

/**
 * Apply a single time limit to every question (Quick Start "same time for all").
 * The server schema reads `timeLimit`; a `time` key is stripped.
 * @param {Array<Object>} questions
 * @param {number} seconds
 */
export function applyGlobalTime(questions, seconds) {
    questions.forEach(q => { q.timeLimit = seconds; });
}

/**
 * Add a new question to the quiz builder
 */
export function addQuestion() {
    logger.debug('addQuestion called');
    const questionsContainer = document.getElementById('questions-container');
    if (!questionsContainer) {
        logger.error('Questions container not found');
        return;
    }

    const questionCount = questionsContainer.children.length;
    logger.debug(`Current question count before adding: ${questionCount}`);

    const questionDiv = document.createElement('div');
    questionDiv.className = 'question-item';
    questionDiv.setAttribute('data-question', questionCount);

    questionDiv.innerHTML = questionUtils.generateQuestionHTML(questionCount);

    questionsContainer.appendChild(questionDiv);

    const newQuestionCount = questionsContainer.children.length;
    logger.debug(`Question added, new count: ${newQuestionCount}`);

    // Trigger custom event
    const event = new CustomEvent('questionAdded', {
        detail: { questionCount: newQuestionCount }
    });
    document.dispatchEvent(event);

    // Navigate to the new question
    if (window.navigateToNewQuestion) {
        window.navigateToNewQuestion();
    }

    return questionDiv;
}

/**
 * Create a question element
 * @returns {HTMLElement} The created question element
 */
export function createQuestionElement() {
    const questionDiv = document.createElement('div');
    questionDiv.className = 'question-item';

    const questionCount = document.querySelectorAll('.question-item').length;
    questionDiv.setAttribute('data-question', questionCount);

    questionDiv.innerHTML = questionUtils.generateQuestionHTML(questionCount);

    // Note: Translation is handled by the caller to ensure proper timing

    return questionDiv;
}

/**
 * Shuffle array
 */
export function shuffleArray(array) {
    return questionUtils.shuffleArray(array);
}

/**
 * Randomize answers
 */
export function randomizeAnswers(questions) {
    return questionUtils.randomizeAnswers(questions);
}
