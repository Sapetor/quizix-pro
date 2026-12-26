/**
 * Game Class
 * Represents a single game instance with players, questions, and scoring.
 * Extracted from game-session-service.js for better separation of concerns.
 */

const { v4: uuidv4 } = require('uuid');
const { ScoringService } = require('./scoring-service');
const { getLimits } = require('../config/limits');
const { atomicWriteFile } = require('./atomic-write');
const { hashHostToken } = require('./results-service');

/**
 * Fisher-Yates shuffle - returns shuffled copy and index mapping
 * @param {Array} array - Array to shuffle
 * @returns {{shuffled: Array, mapping: number[]}} Shuffled array and original index mapping
 */
function shuffleWithMapping(array) {
    const indices = array.map((_, i) => i);
    const shuffled = [...array];

    // Fisher-Yates shuffle
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        [indices[i], indices[j]] = [indices[j], indices[i]];
    }

    // mapping[shuffledIndex] = originalIndex
    return { shuffled, mapping: indices };
}

// The only power-up keys a client may name. Without this allowlist the type
// string is used directly as a property key on player.powerUps, so "__proto__"
// resolves to Object.prototype and the handler writes used/available onto it.
const POWER_UP_TYPES = new Set(['fifty-fifty', 'extend-time', 'double-points']);

/**
 * Game class representing a single game session
 */
class Game {
    constructor(hostId, quiz, logger, config, limits = null) {
        this.id = uuidv4();
        this.pin = this.generatePin();
        this.hostId = hostId;
        // Signed-in owner of this game, set by the host-join handler from the
        // socket's verified session; null when the host is anonymous. Written
        // into the results file so ownership outlives this object.
        this.hostUserId = null;
        this.quiz = quiz;
        this.players = new Map();
        this.currentQuestion = -1;
        this.gameState = 'lobby';
        this.questionStartTime = null;
        this.leaderboard = [];
        this.questionTimer = null;
        this.advanceTimer = null;
        this.leaderboardTimer = null;
        this.startTimer = null;
        this.earlyEndTimer = null;
        this.answerCountTimer = null;
        // Monotonic counter bumped whenever the active roster shrinks. The answer-count
        // flush latches it when armed so it can tell a "everyone answered" gap closed by
        // an answer from one closed by a disconnect. Approximate is safe: a missed bump
        // only risks an early end, a spurious one only costs a full-length question.
        this.disconnectEpoch = 0;
        this.answerCountArmEpoch = 0;
        this.isAdvancing = false;
        this.endingQuestionEarly = false;
        this.startTime = null;
        this.endTime = null;
        this.createdAt = Date.now(); // Track game creation time for cleanup
        // Manual advancement is the default: without a stated preference the
        // game pauses after each question for the host. `??` not `||` — an
        // explicit false is an opt-out and must survive.
        this.manualAdvancement = quiz.manualAdvancement ?? true;
        this.powerUpsEnabled = quiz.powerUpsEnabled || false;
        // Intermediate (between-question) leaderboard. `??` not `||` — an
        // explicit false is an opt-out. The final leaderboard always shows.
        this.showLeaderboardBetweenQuestions = quiz.showLeaderboardBetweenQuestions ?? true;
        // Host override that silences game sounds on every PLAYER device.
        // Per-game-session only — never persisted, and reset on rematch.
        this.playersMuted = false;
        this.logger = logger;
        this.config = config;
        this.limits = limits || getLimits(); // Use injected limits or get from config

        // Scoring configuration (optional, per-game session)
        // Falls back to server defaults if not provided
        this.scoringConfig = quiz.scoringConfig || null;

        // Per-player answer option mapping for shuffled answers
        // Maps playerId -> array where mapping[shuffledIndex] = originalIndex
        this.answerMappings = new Map();

        // Players removed after grace period expiry — preserved for final leaderboard
        this.removedPlayers = [];

        // How each question that ran came to its end: { endedBy, openMs }
        this.questionLog = [];

        // Consensus mode properties
        this.isConsensusMode = quiz.consensusMode || false;
        this.consensusConfig = {
            threshold: parseInt(quiz.consensusThreshold || '66', 10),
            discussionTime: quiz.discussionTime || 30,
            allowChat: quiz.allowChat || false
        };
        this.teamScore = 0;
        // Proposals for current question: Map<playerId, answerIndex>
        this.proposals = new Map();
        // Discussion messages for current question
        this.discussionMessages = [];
        // Tracks whether consensus was locked for current question
        this.consensusLocked = false;

        // Guard against duplicate results saves for this game instance
        this.resultsSaved = false;
    }

    /**
     * Generate PIN (temporary method, will be replaced by service method)
     */
    generatePin() {
        return Math.floor(100000 + Math.random() * 900000).toString();
    }

    /**
     * Add a player to the game
     * @param {string} playerId - Socket ID of the player
     * @param {string} playerName - Player's name
     * @returns {Object} Result with success status and player data or error
     */
    addPlayer(playerId, playerName) {
        // Enforce player limit
        if (this.players.size >= this.limits.MAX_PLAYERS_PER_GAME) {
            return {
                success: false,
                error: `Game is full (max ${this.limits.MAX_PLAYERS_PER_GAME} players)`,
                messageKey: 'error_game_full'
            };
        }

        const playerData = {
            id: playerId,
            name: playerName,
            score: 0,
            answers: [],
            shown: [], // indices of the questions this player had on screen
            ...(this.powerUpsEnabled && { powerUps: this.createInitialPowerUpState() })
        };

        this.players.set(playerId, playerData);
        return { success: true, player: playerData };
    }

    /**
     * Create initial power-up state object
     * @returns {Object} Fresh power-up state
     */
    createInitialPowerUpState() {
        return {
            'fifty-fifty': { available: true, used: false },
            'extend-time': { available: true, used: false },
            'double-points': { available: true, used: false, active: false }
        };
    }

    /**
     * Remove a player from the game
     * @param {string} playerId - Socket ID of the player
     */
    removePlayer(playerId) {
        this.players.delete(playerId);
    }

    /**
     * Use a power-up for a player
     * @param {string} playerId - Socket ID of the player
     * @param {string} powerUpType - Type of power-up ('fifty-fifty', 'extend-time', 'double-points')
     * @returns {Object} Result with success and any additional data
     */
    usePowerUp(playerId, powerUpType) {
        if (!this.powerUpsEnabled) {
            return { success: false, error: 'Power-ups not enabled for this game', messageKey: 'error_powerup_not_enabled' };
        }

        if (!POWER_UP_TYPES.has(powerUpType)) {
            return { success: false, error: 'Unknown power-up type', messageKey: 'error_unknown_powerup' };
        }

        const player = this.players.get(playerId);
        if (!player?.powerUps) {
            return { success: false, error: 'Player not found or power-ups not initialized', messageKey: 'error_player_not_found' };
        }

        const powerUp = player.powerUps[powerUpType];
        if (!powerUp || powerUp.used) {
            return { success: false, error: powerUp ? 'Power-up already used' : 'Unknown power-up type', messageKey: powerUp ? 'error_powerup_already_used' : 'error_unknown_powerup' };
        }

        // These two act on the running question only; the same gate as answers.
        // double-points stays usable between questions and applies to the next one.
        if (powerUpType !== 'double-points' && (this.gameState !== 'question' || this.endingQuestionEarly)) {
            return { success: false, type: powerUpType, unspent: true, error: 'No question is running', messageKey: 'error_question_ended' };
        }

        powerUp.used = true;
        powerUp.available = false;

        const result = { success: true, type: powerUpType };

        if (powerUpType === 'fifty-fifty') {
            const question = this.quiz.questions[this.currentQuestion];
            if (question?.type === 'multiple-choice') {
                player.fiftyFifty = {
                    question: this.currentQuestion,
                    hidden: this.calculateHiddenOptions(question)
                };
                result.hiddenOptions = this.getHiddenOptions(playerId);
            }
        } else if (powerUpType === 'extend-time') {
            result.extraSeconds = 10;
        } else if (powerUpType === 'double-points') {
            powerUp.active = true;
        }

        this.logger.debug(`Player ${playerId} used power-up: ${powerUpType}`);
        return result;
    }

    /**
     * Options the player's 50-50 hid in the running question, as positions on
     * that player's screen. Kept on the server so that a page reload does not
     * bring them back.
     * @param {string} playerId - Socket ID of the player
     * @returns {number[]|undefined} Undefined when 50-50 was not used on this question
     */
    getHiddenOptions(playerId) {
        const fiftyFifty = this.players.get(playerId)?.fiftyFifty;
        if (fiftyFifty?.question !== this.currentQuestion) return undefined;

        // mapping[shuffledIndex] = originalIndex, so indexOf gives shuffled index.
        const mapping = this.answerMappings?.get(playerId);
        return mapping ? fiftyFifty.hidden.map(orig => mapping.indexOf(orig)) : fiftyFifty.hidden;
    }

    /**
     * Calculate which options to hide for 50-50 power-up
     * @param {Object} question - Current question
     * @returns {number[]} Indices to hide
     */
    calculateHiddenOptions(question) {
        // Same field priority as scoring: many stored quizzes carry only
        // correctIndex, and reading correctAnswer alone left every option
        // eligible for hiding, the correct one included.
        const correctAnswer = ScoringService.getCorrectAnswerKey(question, 'multiple-choice');
        const optionsCount = question.options?.length || 4;
        const wrongIndices = [];

        for (let i = 0; i < optionsCount; i++) {
            if (i !== correctAnswer) wrongIndices.push(i);
        }

        const numToHide = Math.ceil(wrongIndices.length / 2);
        const shuffled = wrongIndices.sort(() => Math.random() - 0.5);
        return shuffled.slice(0, numToHide);
    }

    /**
     * Check if a player has double points active and consume it
     * @param {string} playerId - Socket ID of the player
     * @returns {number} Multiplier (1 or 2)
     */
    getAndConsumeDoublePoints(playerId) {
        const doublePoints = this.players.get(playerId)?.powerUps?.['double-points'];
        if (doublePoints?.active) {
            doublePoints.active = false;
            return 2;
        }
        return 1;
    }

    /**
     * Advance to the next question
     * @returns {boolean} True if there are more questions, false otherwise
     */
    nextQuestion() {
        const nextQuestionIndex = this.currentQuestion + 1;
        const hasMore = nextQuestionIndex < this.quiz.questions.length;

        this.logger.debug('nextQuestion() DEBUG:', {
            currentQuestion: this.currentQuestion,
            nextQuestionIndex: nextQuestionIndex,
            totalQuestions: this.quiz.questions.length,
            hasMore: hasMore,
            gamePin: this.pin
        });

        if (hasMore) {
            this.currentQuestion = nextQuestionIndex;
            this.gameState = 'question';
            // Clear (not just null) any pending timers so a stale question timer
            // cannot fire into the new question
            if (this.questionTimer) { clearTimeout(this.questionTimer); this.questionTimer = null; }
            if (this.advanceTimer) { clearTimeout(this.advanceTimer); this.advanceTimer = null; }
            if (this.leaderboardTimer) { clearTimeout(this.leaderboardTimer); this.leaderboardTimer = null; }
            if (this.answerCountTimer) { clearTimeout(this.answerCountTimer); this.answerCountTimer = null; }
            // The game-start delay timer also calls startQuestion. Leaving it armed
            // lets it fire into the question we just advanced to and advance again.
            if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
            this.logger.debug(`Advanced to question ${this.currentQuestion + 1}`);
        } else {
            this.logger.debug('NO MORE QUESTIONS - should end game');
        }

        return hasMore;
    }

    /**
     * Record that the running question is on a player's screen. The answers
     * cannot show it: a student who saw the question and gave no answer leaves
     * the same empty slot as one who joined later or was offline.
     * @param {Object} player - Player record
     */
    markShown(player) {
        if (!player.shown.includes(this.currentQuestion)) player.shown.push(this.currentQuestion);
    }

    /**
     * Record how and when the running question stopped taking answers. The first
     * call counts: an early end comes a second before the reveal.
     * @param {string} endedBy - 'timeout', 'all-answered', 'host' (End Round), or
     *        'aborted' when the game itself stopped
     */
    logQuestionEnd(endedBy) {
        if (this.gameState !== 'question' || this.questionLog[this.currentQuestion]) return;
        this.questionLog[this.currentQuestion] = { endedBy, openMs: Date.now() - this.questionStartTime };
    }

    /**
     * End the current question
     * @param {string} [endedBy] - See logQuestionEnd()
     */
    endQuestion(endedBy = 'aborted') {
        this.logQuestionEnd(endedBy);
        this.gameState = 'revealing';
        if (this.questionTimer) {
            clearTimeout(this.questionTimer);
            this.questionTimer = null;
        }
        if (this.advanceTimer) {
            clearTimeout(this.advanceTimer);
            this.advanceTimer = null;
        }
        if (this.answerCountTimer) {
            clearTimeout(this.answerCountTimer);
            this.answerCountTimer = null;
        }
    }

    /**
     * Submit an answer for a player
     * @param {string} playerId - Socket ID of the player
     * @param {*} answer - Player's answer
     * @param {string} answerType - Type of answer
     * @returns {Object} `{ accepted: true, isCorrect, points, doublePointsUsed, breakdown }`
     *                   on success, otherwise `{ accepted: false, reason }` where reason is
     *                   'unknown-player' or 'duplicate' (the latter also carries the
     *                   previously stored answer as `result`).
     */
    submitAnswer(playerId, answer, answerType) {
        const player = this.players.get(playerId);
        if (!player) return { accepted: false, reason: 'unknown-player' };

        // Guard: prevent double-scoring if player already answered this question
        if (player.answers[this.currentQuestion]) {
            return {
                accepted: false,
                reason: 'duplicate',
                result: player.answers[this.currentQuestion]
            };
        }

        const question = this.quiz.questions[this.currentQuestion];
        const questionType = question.type || 'multiple-choice';

        // Translate shuffled answer indices back to original indices
        const translatedAnswer = this.translateShuffledAnswer(playerId, answer, questionType);

        // Poll questions award nothing, so consuming the power-up here would
        // burn it for no benefit — leave it banked for a scored question.
        const isPoll = question.isPoll === true;
        const doublePointsMultiplier = isPoll ? 1 : this.getAndConsumeDoublePoints(playerId);

        // Resolve question time limit in ms
        const questionTimeSec = question.timeLimit || question.time
            || this.config.TIMING?.DEFAULT_QUESTION_TIME || 20;
        const questionTimeLimitMs = questionTimeSec * 1000;

        // Use ScoringService for centralized scoring logic
        const scoringResult = ScoringService.calculateScore({
            answer: translatedAnswer,
            question,
            questionType,
            questionStartTime: this.questionStartTime,
            config: this.config,
            scoringConfig: this.scoringConfig,
            doublePointsMultiplier,
            questionTimeLimitMs
        });

        const answerData = {
            answer,
            // The raw `answer` is an index into this player's shuffled option order.
            // Reporting (host distribution chart, saved results) must aggregate the
            // canonical order instead, or every player's shuffle counts separately.
            translatedAnswer,
            isCorrect: scoringResult.isCorrect,
            points: scoringResult.points,
            timeMs: Date.now() - this.questionStartTime,
            doublePointsUsed: doublePointsMultiplier > 1,
            breakdown: scoringResult.breakdown
        };

        // Add partialScore for ordering questions (enables "partially correct" feedback)
        if (scoringResult.partialScore !== null) {
            answerData.partialScore = scoringResult.partialScore;
        }

        // Mark ungraded poll responses so saved results and analytics can exclude
        // them from accuracy without having to look the question up again.
        if (isPoll) {
            answerData.isPoll = true;
        }

        player.answers[this.currentQuestion] = answerData;
        player.score += scoringResult.points;

        return {
            accepted: true,
            isCorrect: scoringResult.isCorrect,
            points: scoringResult.points,
            doublePointsUsed: doublePointsMultiplier > 1,
            breakdown: scoringResult.breakdown
        };
    }

    // ==================== CONSENSUS MODE METHODS ====================

    /**
     * Submit or update a proposal for the current question
     * @param {string} playerId - Player's socket ID
     * @param {number} answer - Proposed answer index
     * @returns {Object} Updated proposal distribution
     */
    submitProposal(playerId, answer) {
        if (!this.isConsensusMode || this.consensusLocked) {
            return null;
        }

        // Proposals are keyed by the player object: a rejoin keeps the object
        // and only rewrites player.id, so the entry follows the player.
        const player = this.players.get(playerId);
        if (!player) return null;
        this._pruneStaleProposals();
        this.proposals.set(player, answer);
        return this.getProposalDistribution();
    }

    /**
     * Remove proposals whose player was removed from the game (for example
     * after the rejoin grace period). Disconnected players keep their entry.
     */
    _pruneStaleProposals() {
        for (const player of this.proposals.keys()) {
            if (this.players.get(player.id) !== player) this.proposals.delete(player);
        }
    }

    /**
     * Get the current proposal distribution
     * @returns {Object} Distribution with counts, players, percentage, and leading answer
     */
    getProposalDistribution() {
        this._pruneStaleProposals();
        const distribution = {};
        const playersByAnswer = {};
        let totalProposals = 0;

        // Count proposals and track players per answer
        for (const [player, answer] of this.proposals) {
            if (!distribution[answer]) {
                distribution[answer] = 0;
                playersByAnswer[answer] = [];
            }
            distribution[answer]++;
            totalProposals++;

            playersByAnswer[answer].push(player.name);
        }

        // Find leading answer
        let leadingAnswer = null;
        let maxCount = 0;
        for (const [answer, count] of Object.entries(distribution)) {
            if (count > maxCount) {
                maxCount = count;
                leadingAnswer = parseInt(answer, 10);
            }
        }

        // Calculate consensus percentage for leading answer
        // Players still in the roster count, including those inside the rejoin
        // grace period, so the percentage clients see matches the lock result.
        const totalPlayers = this.players.size;
        const consensusPercent = totalPlayers > 0
            ? Math.round((maxCount / totalPlayers) * 100)
            : 0;

        return {
            proposals: Object.fromEntries(
                Object.entries(distribution).map(([answer, count]) => [
                    answer,
                    { count, players: playersByAnswer[answer] || [] }
                ])
            ),
            consensusPercent,
            leadingAnswer,
            totalProposals,
            totalPlayers
        };
    }

    /**
     * Check if consensus threshold has been reached
     * @returns {Object|null} Consensus result or null if not reached
     */
    checkConsensus() {
        if (!this.isConsensusMode) return null;

        const distribution = this.getProposalDistribution();
        const threshold = this.consensusConfig.threshold;

        if (distribution.consensusPercent >= threshold) {
            return {
                reached: true,
                answer: distribution.leadingAnswer,
                percentage: distribution.consensusPercent
            };
        }

        return { reached: false };
    }

    /**
     * Lock in the current consensus and calculate team points
     * @returns {Object} Consensus result with team points
     */
    lockConsensus() {
        if (!this.isConsensusMode || this.consensusLocked) {
            return null;
        }

        this.consensusLocked = true;
        const consensus = this.checkConsensus();
        const question = this.quiz.questions[this.currentQuestion];

        if (!consensus || !consensus.reached) {
            // No consensus reached - no points
            return {
                answer: null,
                percentage: 0,
                isCorrect: false,
                teamPoints: 0
            };
        }

        // Check if consensus answer is correct
        let correctAnswer = this.getCorrectAnswerKey(question);
        if (question.type === 'true-false') {
            // Proposals are indices: 0 is true, 1 is false
            correctAnswer = ['true', 'false'].indexOf(String(correctAnswer));
        }
        const isCorrect = !ScoringService.isPollQuestion(question) && consensus.answer === correctAnswer;

        // Calculate team points with consensus bonus (centralized in ScoringService)
        const teamPoints = ScoringService.calculateConsensusTeamPoints({
            isCorrect,
            consensusPercent: consensus.percentage,
            difficulty: question.difficulty,
            config: this.config
        });

        this.teamScore += teamPoints;

        return {
            answer: consensus.answer,
            percentage: consensus.percentage,
            isCorrect,
            teamPoints,
            totalTeamScore: this.teamScore
        };
    }

    /**
     * Reset consensus state for new question
     */
    resetConsensusForQuestion() {
        this.proposals.clear();
        this.discussionMessages = [];
        this.consensusLocked = false;
    }

    /**
     * Add a discussion message (quick response or chat)
     * @param {string} playerId - Player's socket ID
     * @param {string} type - Message type ('quick' or 'chat')
     * @param {string} content - Message content or quick response type
     * @param {string} targetPlayer - Optional target player for "agree" responses
     * @returns {Object} The created message
     */
    addDiscussionMessage(playerId, type, content, targetPlayer = null) {
        const player = this.players.get(playerId);
        if (!player) return null;

        const message = {
            id: Date.now().toString(),
            playerId,
            playerName: player.name,
            type,
            content,
            targetPlayer,
            timestamp: Date.now()
        };

        this.discussionMessages.push(message);

        // Keep only last 50 messages to prevent memory issues
        if (this.discussionMessages.length > 50) {
            this.discussionMessages.shift();
        }

        return message;
    }

    // ==================== END CONSENSUS MODE METHODS ====================

    /**
     * Get the correct answer key for a question based on its type
     * @param {Object} question - Question data
     * @returns {*} Correct answer key
     */
    getCorrectAnswerKey(question) {
        return ScoringService.getCorrectAnswerKey(question, question.type || 'multiple-choice');
    }

    /**
     * Translate shuffled answer indices back to original indices
     * @param {string} playerId - Player's socket ID
     * @param {*} answer - The player's answer (may be shuffled index)
     * @param {string} questionType - Type of question
     * @returns {*} Translated answer with original indices
     */
    translateShuffledAnswer(playerId, answer, questionType) {
        const mapping = this.answerMappings?.get(playerId);
        if (!mapping) return answer;

        if (questionType === 'multiple-choice' && typeof answer === 'number') {
            return mapping[answer];
        }
        if (questionType === 'multiple-correct' && Array.isArray(answer)) {
            return answer.map(idx => mapping[idx]);
        }
        return answer;
    }

    /**
     * Ranked list in the shape sent to clients: id, name and score only.
     * The player objects also hold sessionToken, deviceId, answers and power-up
     * state; a session token sent to the room lets any player rejoin as another.
     * Projected on read, so an entry's id still follows a rejoin, which rewrites
     * player.id on the same object.
     * @returns {Array<{id: string, name: string, score: number}>}
     */
    get leaderboard() {
        return this._rankedPlayers.map(({ id, name, score }) => ({ id, name, score }));
    }

    set leaderboard(players) {
        this._rankedPlayers = players;
    }

    /**
     * Update the leaderboard
     * Sorts by score (descending), then by total time (ascending) as tiebreaker
     *
     * NOTE: Intentionally includes disconnected players so their earned scores
     * are preserved in the final standings. This differs from getAnswerStatistics()
     * which excludes disconnected players (since they can't answer the current question).
     * The host may see fewer players in answer stats than in the leaderboard — this is
     * by design, not a bug.
     */
    updateLeaderboard() {
        // Combine active players and removed players (who disconnected and grace period expired)
        const allPlayers = [
            ...Array.from(this.players.values()),
            ...this.removedPlayers
        ];

        const playersWithTime = allPlayers.map(player => ({
            player,
            totalTime: Object.values(player.answers || {}).reduce((sum, ans) => sum + (ans.timeMs || 0), 0)
        }));
        this.leaderboard = playersWithTime
            .sort((a, b) => {
                // Primary sort: higher score wins
                if (b.player.score !== a.player.score) return b.player.score - a.player.score;
                // Tiebreaker: faster total response time wins
                return a.totalTime - b.totalTime;
            })
            .map(({ player }) => player);
    }

    /**
     * Get answer statistics for the current question
     * @returns {Object} Statistics object
     */
    getAnswerStatistics() {
        const question = this.quiz.questions[this.currentQuestion];
        // Only count active (non-disconnected) players
        const activePlayers = Array.from(this.players.values())
            .filter(p => !p.disconnected);

        if (!question) {
            return {
                totalPlayers: activePlayers.length,
                answeredPlayers: 0,
                answerCounts: {},
                questionType: 'multiple-choice'
            };
        }

        const stats = {
            totalPlayers: activePlayers.length,
            answeredPlayers: 0,
            answerCounts: {},
            questionType: question.type || 'multiple-choice'
        };

        if (question.type === 'multiple-choice' || question.type === 'multiple-correct') {
            question.options.forEach((_, index) => {
                stats.answerCounts[index] = 0;
            });
        } else if (question.type === 'true-false') {
            stats.answerCounts['true'] = 0;
            stats.answerCounts['false'] = 0;
        }
        // numeric and ordering types use dynamic keys, no pre-initialization needed

        activePlayers.forEach(player => {
            const playerAnswer = player.answers[this.currentQuestion];
            if (playerAnswer) {
                stats.answeredPlayers++;
                // Canonical (unshuffled) coordinates; older answers predate the field.
                const answer = playerAnswer.translatedAnswer ?? playerAnswer.answer;

                if (question.type === 'multiple-choice') {
                    if (stats.answerCounts[answer] !== undefined) {
                        stats.answerCounts[answer]++;
                    }
                } else if (question.type === 'multiple-correct') {
                    if (Array.isArray(answer)) {
                        answer.forEach(a => {
                            if (stats.answerCounts[a] !== undefined) {
                                stats.answerCounts[a]++;
                            }
                        });
                    }
                } else if (question.type === 'true-false') {
                    const normalizedAnswer = answer.toString().toLowerCase();
                    if (stats.answerCounts[normalizedAnswer] !== undefined) {
                        stats.answerCounts[normalizedAnswer]++;
                    }
                } else if (question.type === 'numeric') {
                    stats.answerCounts[answer.toString()] = (stats.answerCounts[answer.toString()] || 0) + 1;
                } else if (question.type === 'ordering') {
                    const orderKey = JSON.stringify(answer);
                    stats.answerCounts[orderKey] = (stats.answerCounts[orderKey] || 0) + 1;
                }
            }
        });

        // Add option count for dynamic display
        stats.optionCount = question.options?.length || 4;

        // Add scoring info for host breakdown display
        stats.scoringInfo = this.getScoringInfoForQuestion(question);

        return stats;
    }

    /**
     * Get scoring info for a question (for host breakdown display)
     * @param {Object} question - Question object
     * @returns {Object} Scoring info object
     */
    getScoringInfoForQuestion(question) {
        const difficultyMultiplier = ScoringService.getDifficultyMultiplier(
            question.difficulty,
            this.config.SCORING.DIFFICULTY_MULTIPLIERS,
            this.scoringConfig?.difficultyMultipliers
        );

        const timeBonusEnabled = this.scoringConfig?.timeBonusEnabled ?? true;
        const timeBonusThreshold = this.scoringConfig?.timeBonusThreshold ?? 0;
        const basePoints = this.config.SCORING.BASE_POINTS * difficultyMultiplier;

        return {
            basePoints,
            difficultyMultiplier,
            difficulty: question.difficulty || 'medium',
            timeBonusEnabled,
            timeBonusThreshold
        };
    }

    /**
     * Save game results to file
     * Note: Client-side also saves via REST API for redundancy
     */
    async saveResults() {
        // Idempotent per game instance: endGame, host-leave-after-finish, and
        // host-disconnect can all reach this; only write once (reset on rematch).
        if (this.resultsSaved) return;
        this.resultsSaved = true;
        try {
            const fs = require('fs').promises;
            const path = require('path');

            // Built before the first await: host-join deletes a migrated game, and
            // with it the player list, in the same tick.
            const results = {
                // 2: `shown` and `fiftyFiftyOn` per player; `tolerance`, `endedBy`
                // and `openMs` per question
                schemaVersion: 2,
                quizTitle: this.quiz.title || 'Untitled Quiz',
                gamePin: this.pin,
                // Same set as the final leaderboard: players removed after the
                // disconnect grace period keep the score and answers they earned.
                results: [...this.players.values(), ...this.removedPlayers].map(player => ({
                    name: player.name,
                    score: player.score,
                    answers: player.answers,
                    shown: player.shown,
                    fiftyFiftyOn: player.fiftyFifty?.question
                })),
                startTime: this.startTime,
                endTime: this.endTime,
                saved: new Date().toISOString(),
                // Who may read this file back once the game object is gone:
                // the signed-in host, or whoever holds the host token. The raw
                // token never touches disk.
                hostUserId: this.hostUserId || null,
                hostTokenHash: hashHostToken(this.hostToken),
                questions: this.quiz.questions.map((q, index) => ({
                    questionNumber: index + 1,
                    text: q.question || q.text,
                    type: q.type || 'multiple-choice',
                    options: q.options,
                    // correctIndex-only multiple-choice questions, as in the reveal payload
                    correctAnswer: q.correctAnswer ?? q.correctIndex,
                    // Same precedence as ScoringService.getCorrectAnswerKey
                    correctAnswers: q.correctIndices || q.correctAnswers,
                    correctOrder: q.correctOrder,
                    tolerance: q.tolerance ?? undefined,
                    isPoll: q.isPoll === true,
                    difficulty: q.difficulty || 'medium',
                    timeLimit: q.timeLimit || q.time,
                    concepts: q.concepts || [],
                    ...this.questionLog[index]
                }))
            };

            // Ensure results directory exists
            const resultsDir = 'results';
            await fs.mkdir(resultsDir, { recursive: true });

            const filename = `results_${this.pin}_${Date.now()}.json`;
            await atomicWriteFile(path.join(resultsDir, filename), JSON.stringify(results, null, 2));
            this.logger.info(`Results saved: ${filename}`);
        } catch (error) {
            this.logger.error('Error saving game results:', error);
        }
    }

    /**
     * Calculate personal concept mastery for a specific player
     * @param {string} playerId - Socket ID of the player
     * @returns {Object} Concept mastery data for this player
     */
    calculatePlayerConceptMastery(playerId) {
        const player = this.players.get(playerId);
        if (!player || !player.answers) {
            return { concepts: [], hasConcepts: false };
        }

        const conceptStats = {};

        // Analyze each question's concepts and player's performance
        this.quiz.questions.forEach((question, qIndex) => {
            const concepts = question.concepts || [];
            if (concepts.length === 0) return;
            // Poll questions carry no verdict — counting them would drag mastery down
            if (question.isPoll === true) return;
            const answer = player.answers[qIndex];
            // Nor do questions this player never had on screen
            if (!answer && !player.shown.includes(qIndex)) return;
            const isCorrect = answer?.isCorrect || false;

            concepts.forEach(concept => {
                if (!conceptStats[concept]) {
                    conceptStats[concept] = {
                        name: concept,
                        total: 0,
                        correct: 0
                    };
                }
                conceptStats[concept].total++;
                if (isCorrect) conceptStats[concept].correct++;
            });
        });

        // Calculate mastery percentages and sort
        const conceptList = Object.values(conceptStats)
            .map(c => ({
                name: c.name,
                mastery: c.total > 0 ? Math.round((c.correct / c.total) * 100) : 0,
                correct: c.correct,
                total: c.total
            }))
            .sort((a, b) => a.mastery - b.mastery); // Weakest first

        return {
            concepts: conceptList,
            hasConcepts: conceptList.length > 0
        };
    }

    /**
     * Clear all active timers to prevent memory leaks
     * Called during game cleanup and when game is deleted
     */
    clearTimers() {
        if (this.questionTimer) {
            clearTimeout(this.questionTimer);
            this.questionTimer = null;
        }
        if (this.advanceTimer) {
            clearTimeout(this.advanceTimer);
            this.advanceTimer = null;
        }
        if (this.earlyEndTimer) {
            clearTimeout(this.earlyEndTimer);
            this.earlyEndTimer = null;
        }
        if (this.startTimer) {
            clearTimeout(this.startTimer);
            this.startTimer = null;
        }
        if (this.leaderboardTimer) {
            clearTimeout(this.leaderboardTimer);
            this.leaderboardTimer = null;
        }
        if (this.answerCountTimer) {
            clearTimeout(this.answerCountTimer);
            this.answerCountTimer = null;
        }
    }

    /**
     * Reset game for rematch - keeps PIN, quiz, and players but resets scores
     * Players remain in the game room, new players can join
     */
    reset() {
        this.logger.debug(`Resetting game ${this.pin} for rematch`);

        // Clear all timers
        this.clearTimers();

        // Reset game progress
        this.currentQuestion = -1;
        this.gameState = 'lobby';
        this.questionStartTime = null;
        this.leaderboard = [];
        this.removedPlayers = [];
        this.questionLog = [];
        this.isAdvancing = false;
        this.endingQuestionEarly = false;
        this.startTime = null;
        this.endTime = null;
        this.answerMappings.clear();
        this.resultsSaved = false;
        this.playersMuted = false;

        // Reset each player's score and answers but keep them in the game
        this.players.forEach((player) => {
            player.score = 0;
            player.answers = [];
            player.shown = [];
            delete player.fiftyFifty;
            // Reset power-ups if enabled
            if (this.powerUpsEnabled && player.powerUps) {
                player.powerUps = this.createInitialPowerUpState();
            }
        });

        // Reset consensus mode state
        if (this.isConsensusMode) {
            this.teamScore = 0;
            this.proposals.clear();
            this.discussionMessages = [];
            this.consensusLocked = false;
        }

        this.logger.info(`Game ${this.pin} reset for rematch with ${this.players.size} players`);
    }

    /**
     * Clean up game resources and remove stale player references
     */
    cleanup() {
        this.logger.debug(`Cleaning up game ${this.pin} with ${this.players.size} players`);

        // Clear all timers to prevent memory leaks
        this.clearTimers();

        // Clear internal player references
        this.players.clear();

        // Clear other game state
        this.leaderboard = [];
        this.removedPlayers = [];
        this.gameState = 'ended';

        this.logger.debug(`Game ${this.pin} cleanup completed`);
    }
}

module.exports = { Game, shuffleWithMapping };
