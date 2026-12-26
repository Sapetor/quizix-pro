/**
 * Answer Format - Reading saved quiz answers
 *
 * Saved results store answers as option *indices* for option-based question
 * types, and put the correct answer in a different field per type. Everything
 * that displays a saved answer goes through here.
 *
 * MIRRORS the server-side formatting in `services/results-service.js`
 * (`_formatAnswerValue` / `_formatCorrectAnswer`), which produces the same
 * strings for CSV export. If you change the rules here, change them there too —
 * and vice versa. The split exists because this is an ES module and the server
 * is CommonJS; `tests/unit/results-analytics.dom.test.js` pins the pair.
 */

import { getTranslation, getTrueFalseText } from '../translation-manager.js';

// Ordering answers read as a sequence; every other multi-value answer is a set.
const ORDER_SEPARATOR = ' → ';

/**
 * Render a single answer component, resolving an option index to its text.
 * @param {*} value - Raw answer component
 * @param {Array} [options] - Question option list
 * @returns {string} Display string
 */
function formatAnswerComponent(value, options) {
    if (Number.isInteger(value) && Array.isArray(options) && value >= 0 && value < options.length) {
        return String(options[value]);
    }
    return String(value);
}

/**
 * Format a saved answer value for display, resolving option indices to text.
 * @param {*} value - Raw answer value (index, boolean, array of indices, or literal)
 * @param {Object} [question] - Question the answer belongs to
 * @returns {string} Human-readable answer label
 */
export function formatAnswerLabel(value, question) {
    if (value === undefined || value === null || value === '') {
        return getTranslation('no_answer');
    }

    const options = question?.options;

    if (Array.isArray(value)) {
        if (value.length === 0) return getTranslation('no_answer');
        const separator = question?.type === 'ordering' ? ORDER_SEPARATOR : ', ';
        // A multiple-correct answer is a set: one label whatever the stored order
        const items = question?.type === 'multiple-correct' ? [...value].sort((a, b) => a - b) : value;
        return items.map(item => formatAnswerComponent(item, options)).join(separator);
    }

    if (typeof value === 'boolean') {
        const tf = getTrueFalseText();
        return value ? tf.true : tf.false;
    }

    return formatAnswerComponent(value, options);
}

/**
 * Get the raw correct answer for a question, whichever field the type uses.
 * Ordering stores `correctOrder`, multiple-correct stores `correctAnswers`;
 * reading only `correctAnswer` leaves both types with no correct answer at all.
 * Mirrors `ScoringService.getCorrectAnswerKey()` (services/scoring-service.js).
 * @param {Object} question - Question data
 * @returns {*} Raw correct answer, or undefined when unknown
 */
export function getCorrectAnswerValue(question) {
    if (!question) return undefined;
    // Poll questions have no correct answer by design
    if (question.isPoll === true) return undefined;

    switch (question.type) {
        case 'multiple-correct':
            return question.correctIndices || question.correctAnswers;
        case 'ordering':
            return question.correctOrder;
        case 'multiple-choice':
            return question.correctIndex !== undefined ? question.correctIndex : question.correctAnswer;
        default:
            return question.correctAnswer;
    }
}

/**
 * Get the display label for a question's correct answer.
 * @param {Object} question - Question data
 * @returns {string} Correct answer label, or the translated "unknown" placeholder
 */
export function resolveCorrectAnswerLabel(question) {
    // "Unknown" would misread a poll as missing data rather than by design
    if (question?.isPoll === true) {
        return getTranslation('poll_no_correct_answer');
    }
    const value = getCorrectAnswerValue(question);
    if (value === undefined || value === null) {
        return getTranslation('unknown');
    }
    return formatAnswerLabel(value, question);
}

/**
 * Normalize one saved answer slot.
 *
 * With shuffled options `answer` is a position on that player's screen, and
 * `translatedAnswer` is the index in the quiz's own option order.
 *
 * A slot holds either a graded record ({ answer, isCorrect, points, timeMs }) or
 * nothing at all — players who never reached a question leave a `null`. The
 * verdict is whatever the server recorded during the game; nothing here re-grades
 * an answer (that is `QuestionTypeRegistry.scoreAnswer`'s job, at play time).
 *
 * Poll responses carry `isPoll: true` and no verdict at all. Every accuracy
 * statistic must exclude them — counting an ungraded response as `isCorrect:
 * false` would report a poll as a question the whole class got wrong.
 * @param {*} raw - Raw entry from player.answers
 * @returns {Object|null} Normalized record, or null when the slot holds no response
 */
export function normalizeAnswerRecord(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }

    return {
        value: raw.translatedAnswer ?? raw.answer,
        isCorrect: Boolean(raw.isCorrect),
        isPoll: raw.isPoll === true,
        points: raw.points || 0,
        partialScore: typeof raw.partialScore === 'number' ? raw.partialScore : null,
        timeMs: typeof raw.timeMs === 'number' ? raw.timeMs : null
    };
}

/**
 * Is the question at this index a poll? Older files flag it on the question but
 * not on the answers; files without question data only have the answers.
 * @param {Object} result - Result record ({ questions, results })
 * @param {number} index - Question index
 * @returns {boolean} True when the question is a poll
 */
export function isPollAt({ questions, results }, index) {
    return questions?.[index]?.isPoll === true ||
        results.some(player => player.answers?.[index]?.isPoll === true);
}

/**
 * The players a question was put to, whether they answered or not.
 *
 * Since schema 2 the file records who had each question on screen (`shown`) and
 * how the question ended. A question cut off by the end of the game counts only
 * for those who had answered. Older files record neither: there a question was
 * put to everybody once anybody answered it. MIRRORS `_askedPlayers` in
 * `services/results-service.js`; `tests/unit/item-analysis.dom.test.js` pins the pair.
 * @param {Object} result - Result record ({ questions, results })
 * @param {number} index - Question index
 * @returns {Object[]} Player records
 */
export function getAskedPlayers({ questions, results }, index) {
    const answered = player => normalizeAnswerRecord(player.answers?.[index]) !== null;
    const anybodyAnswered = results.some(answered);
    const aborted = questions?.[index]?.endedBy === 'aborted';
    return results.filter(player => answered(player) ||
        (!aborted && (player.shown ? player.shown.includes(index) : anybodyAnswered)));
}

/**
 * Indices of the questions with a success rate: every non-poll question that
 * was put to at least one player. MIRRORS `_gradedQuestionIndices` in
 * `services/results-service.js`; `tests/unit/results-success-rate.dom.test.js`
 * pins the pair.
 * @param {Object} result - Result record ({ questions, results })
 * @returns {number[]} Question indices
 */
export function getGradedQuestionIndices({ questions, results }) {
    if (!Array.isArray(results)) return [];

    const slots = Math.max(questions?.length || 0, ...results.map(player => player.answers?.length || 0));
    return Array.from({ length: slots }, (_, i) => i).filter(i =>
        !isPollAt({ questions, results }, i) && getAskedPlayers({ questions, results }, i).length > 0);
}

/**
 * Count for every player how many graded questions were put to them and how many
 * they got right. A question without an answer counts as wrong.
 * @param {Object} result - Result record ({ questions, results })
 * @returns {Map<Object, {graded: number, correct: number}>} Counts by player record
 */
export function countGradedAnswers(result) {
    const counts = new Map(result.results.map(player => [player, { graded: 0, correct: 0 }]));
    getGradedQuestionIndices(result).forEach(i => {
        getAskedPlayers(result, i).forEach(player => {
            counts.get(player).graded++;
            if (player.answers?.[i]?.isCorrect) counts.get(player).correct++;
        });
    });
    return counts;
}

/**
 * Success rate of a whole game: correct answers over all the times a graded
 * question was put to a player.
 * @param {Object} result - Result record ({ questions, results })
 * @returns {number} Unrounded percentage (0-100); 0 when nothing was graded
 */
export function getOverallSuccessRate(result) {
    let asked = 0;
    let correct = 0;
    getGradedQuestionIndices(result).forEach(i => {
        const players = getAskedPlayers(result, i);
        asked += players.length;
        correct += players.filter(player => player.answers?.[i]?.isCorrect).length;
    });
    return asked > 0 ? correct / asked * 100 : 0;
}
