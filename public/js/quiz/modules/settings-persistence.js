/**
 * Quiz settings persistence
 *
 * Serialization of host-screen game settings to/from the DOM. Extracted from
 * quiz-manager.js as a move-and-delegate refactor: QuizManager keeps thin
 * `collectSettings`/`restoreSettings` methods that call these functions.
 */

import { dom } from '../../utils/dom.js';
import { logger } from '../../core/config.js';
import { toggleGlobalTime } from '../../utils/globals.js';
import { clampTimeLimit, clampDiscussionTime } from '../../utils/question-utils.js';
import {
    readScoringConfigFromDOM,
    DEFAULT_DIFFICULTY_MULTIPLIERS,
    DEFAULT_TIME_BONUS_ENABLED,
    DEFAULT_TIME_BONUS_THRESHOLD
} from '../../utils/scoring-config.js';

/**
 * Collect game settings from host screen UI elements
 */
export function collectSettings() {
    return {
        randomizeQuestions: dom.get('randomize-questions')?.checked ?? false,
        randomizeAnswers: dom.get('randomize-answers')?.checked ?? false,
        useGlobalTime: dom.get('use-global-time')?.checked ?? false,
        globalTimeLimit: clampTimeLimit(dom.get('global-time-limit')?.value, 20),
        manualAdvance: dom.get('manual-advancement')?.checked ?? true,
        showLeaderboardBetweenQuestions: dom.get('show-leaderboard-between')?.checked ?? true,
        consensusMode: dom.get('consensus-mode')?.checked ?? false,
        consensusThreshold: dom.get('consensus-threshold')?.value ?? '66',
        discussionTime: clampDiscussionTime(dom.get('discussion-time')?.value, 30),
        allowChat: dom.get('allow-chat')?.checked ?? false,
        // Saved to the quiz file: keep the threshold in raw seconds so it
        // round-trips with the seconds-based UI input (see restoreSettings).
        scoringConfig: readScoringConfigFromDOM(dom, { thresholdToMs: false })
    };
}

/**
 * Restore saved game settings to host screen UI elements
 */
export function restoreSettings(settings) {
    // null/undefined means "no restore requested" and leaves the UI alone.
    // A loaded quiz that carries no settings block must still reset the host UI,
    // so populateQuizBuilder passes {} — every field below falls back to its
    // default, which is what an imported quiz should start from.
    if (!settings) return;

    const setChecked = (id, val) => { const el = dom.get(id); if (el) el.checked = !!val; };
    const setValue = (id, val) => { const el = dom.get(id); if (el) el.value = val; };

    setChecked('randomize-questions', settings.randomizeQuestions);
    setChecked('randomize-answers', settings.randomizeAnswers);
    setChecked('use-global-time', settings.useGlobalTime);
    setValue('global-time-limit', settings.globalTimeLimit ?? 20);
    // Assigning .checked fires no change event, so apply the checkbox state to
    // the global time input and the per-question time inputs here.
    toggleGlobalTime();
    // Quizzes saved before manual advancement became the default carry no
    // `manualAdvance` key; they inherit the default rather than being
    // silently switched to auto-advance.
    setChecked('manual-advancement', settings.manualAdvance ?? true);
    // Quizzes saved before this toggle existed keep the old behaviour (shown).
    setChecked('show-leaderboard-between', settings.showLeaderboardBetweenQuestions ?? true);
    setChecked('consensus-mode', settings.consensusMode);
    setValue('consensus-threshold', settings.consensusThreshold ?? '66');
    setValue('discussion-time', settings.discussionTime ?? 30);
    setChecked('allow-chat', settings.allowChat);

    // Restore scoring config (backward-compatible: missing = defaults)
    const sc = settings.scoringConfig || {};
    setChecked('time-bonus-enabled', sc.timeBonusEnabled ?? DEFAULT_TIME_BONUS_ENABLED);
    setValue('time-bonus-threshold', sc.timeBonusThreshold ?? DEFAULT_TIME_BONUS_THRESHOLD);
    const dm = sc.difficultyMultipliers || {};
    setValue('easy-multiplier', dm.easy ?? DEFAULT_DIFFICULTY_MULTIPLIERS.easy);
    setValue('medium-multiplier', dm.medium ?? DEFAULT_DIFFICULTY_MULTIPLIERS.medium);
    setValue('hard-multiplier', dm.hard ?? DEFAULT_DIFFICULTY_MULTIPLIERS.hard);

    logger.debug('Game settings restored from quiz file');
}
