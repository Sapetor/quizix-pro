/**
 * Results Service
 * Handles quiz results management and export
 * Extracted from server.js for better organization
 */

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { atomicWriteFile } = require('./atomic-write');
const { ScoringService } = require('./scoring-service');

// Result files read and parsed concurrently by listResults.
const LIST_BATCH_SIZE = 10;

/**
 * Hash a host token for storage beside a results file.
 *
 * Host tokens are crypto.randomUUID() values (122 random bits), so a plain
 * SHA-256 digest is enough to keep the raw token off disk — there is no
 * guessable input to brute-force. The password helper (PBKDF2, 100k
 * iterations) is for low-entropy secrets and would cost one full derivation
 * per stored file on every results listing.
 *
 * @param {string} token - Raw host token
 * @returns {string|null} Hex digest, or null for a missing/empty token
 */
function hashHostToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Constant-time comparison of a stored digest against a presented token.
 */
function hostTokenMatches(storedHash, token) {
    const candidate = hashHostToken(token);
    if (!storedHash || !candidate || storedHash.length !== candidate.length) return false;
    return crypto.timingSafeEqual(Buffer.from(storedHash), Buffer.from(candidate));
}

/**
 * Is this saved answer slot a response? Players who never reached a question
 * leave a null or a missing slot.
 */
function isAnswerRecord(raw) {
    return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

/**
 * Error for a requester who may not see this result.
 */
function forbidden() {
    const err = new Error('You do not have access to these results');
    err.messageKey = 'error_access_forbidden';
    err.status = 403;
    return err;
}

class ResultsService {
    constructor(logger, resultsDir = 'results') {
        this.logger = logger;
        this.resultsDir = resultsDir;
    }

    /**
     * Validate results filename
     */
    validateFilename(filename) {
        return filename && filename.match(/^results_\d+_\d+\.json$/);
    }

    /**
     * Validate that a file path stays within the results directory
     * Prevents path traversal attacks
     * @param {string} filename - Filename to validate
     * @returns {string} - Safe resolved path
     * @throws {Error} - If path escapes results directory
     */
    validatePath(filename) {
        const resolvedBase = path.resolve(this.resultsDir);
        const resolvedPath = path.resolve(this.resultsDir, filename);

        if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
            const err = new Error('Invalid path: attempted directory traversal');
            err.messageKey = 'error_invalid_path';
            throw err;
        }

        return resolvedPath;
    }

    /**
     * May this requester read this result record?
     *
     * Access is bound to the game, not to the port: the signed-in user who
     * hosted it, or a caller holding the host token minted for that game
     * (anonymous hosting). Records written before ownership was tracked carry
     * neither field and stay readable by any signed-in user, so existing data
     * does not become unreachable.
     *
     * @param {Object} data - Parsed result record
     * @param {Object} requester - { userId, hostTokens }
     * @returns {boolean}
     */
    canAccess(data, requester = {}) {
        const userId = requester.userId || null;
        const hostTokens = requester.hostTokens || [];
        const ownerId = data?.hostUserId || null;
        const tokenHash = data?.hostTokenHash || null;

        if (ownerId && userId && ownerId === userId) return true;
        if (tokenHash && hostTokens.some(token => hostTokenMatches(tokenHash, token))) return true;
        if (!ownerId && !tokenHash) return !!userId;
        return false;
    }

    /**
     * Save quiz results
     * @param {Object} owner - { userId, hostToken } identifying who may read
     *                         this result back. The token is hashed, never stored raw.
     */
    async saveResults(quizTitle, gamePin, results, startTime, endTime, questions, owner = {}) {
        if (!quizTitle || !gamePin || !results) {
            const err = new Error('Invalid results data');
            err.messageKey = 'error_invalid_results_data';
            throw err;
        }

        // Prevent path traversal / arbitrary file write via unvalidated gamePin.
        // Legitimate game PINs are always 6 digits.
        if (!/^\d{6}$/.test(String(gamePin))) {
            const err = new Error('Invalid game PIN');
            err.messageKey = 'error_invalid_pin_format';
            throw err;
        }

        const filename = `results_${gamePin}_${Date.now()}.json`;
        const resultsData = {
            quizTitle,
            gamePin,
            results,
            startTime,
            endTime,
            saved: new Date().toISOString(),
            hostUserId: owner.userId || null,
            hostTokenHash: hashHostToken(owner.hostToken)
        };

        // Include questions data if provided for enhanced analytics
        if (questions && Array.isArray(questions) && questions.length > 0) {
            resultsData.questions = questions;
        }

        // Defense-in-depth: resolve through validatePath like the read/delete paths
        const filePath = this.validatePath(filename);
        await atomicWriteFile(filePath, JSON.stringify(resultsData, null, 2));

        this.logger.debug(`Results saved successfully: ${filename}`);

        return {
            success: true,
            filename
        };
    }

    /**
     * List all results
     */
    async listResults(requester = {}) {
        try {
            await fs.access(this.resultsDir);
        } catch {
            this.logger.debug('Results directory does not exist');
            return [];
        }

        const allFiles = await fs.readdir(this.resultsDir);
        const resultFiles = allFiles.filter(file => file.startsWith('results_') && file.endsWith('.json'));

        const readSummary = async (filename) => {
            try {
                const filePath = path.join(this.resultsDir, filename);
                const stats = await fs.stat(filePath);
                const content = await fs.readFile(filePath, 'utf8');
                const data = JSON.parse(content);

                if (!this.canAccess(data, requester)) return null;

                // Drop the heavy per-player `results` array from the listing
                // payload (unbounded growth); expose summary fields instead.
                return {
                    filename,
                    quizTitle: data.quizTitle || 'Untitled Quiz',
                    gamePin: data.gamePin,
                    participantCount: data.results?.length || 0,
                    averageScore: this._computeAverageScore(data.results, data.questions),
                    startTime: data.startTime,
                    endTime: data.endTime,
                    saved: data.saved || stats.mtime.toISOString(),
                    fileSize: stats.size
                };
            } catch (error) {
                this.logger.error(`Error reading result file ${filename}:`, error);
                return null;
            }
        };

        // Read in batches so peak memory is LIST_BATCH_SIZE parsed files, not
        // the whole directory.
        const summaries = [];
        for (let i = 0; i < resultFiles.length; i += LIST_BATCH_SIZE) {
            const batch = resultFiles.slice(i, i + LIST_BATCH_SIZE);
            summaries.push(...await Promise.all(batch.map(readSummary)));
        }

        const files = summaries
            .filter(result => result !== null)
            .sort((a, b) => new Date(b.saved) - new Date(a.saved));

        this.logger.debug(`Found ${files.length} result files`);
        return files;
    }

    /**
     * Is the question at this index a poll? Older files flag it on the question
     * but not on the answers; files without question data only have the answers.
     */
    _isPollAt(results, questions, index) {
        return ScoringService.isPollQuestion(questions?.[index]) ||
            results.some(player => player.answers?.[index]?.isPoll === true);
    }

    /**
     * The players a question was put to, whether they answered or not.
     * MIRRORS getAskedPlayers in public/js/utils/results-viewer/answer-format.js,
     * which explains the rules.
     */
    _askedPlayers(results, questions, index) {
        const answered = player => isAnswerRecord(player.answers?.[index]);
        const anybodyAnswered = results.some(answered);
        const aborted = questions?.[index]?.endedBy === 'aborted';
        return results.filter(player => answered(player) ||
            (!aborted && (player.shown ? player.shown.includes(index) : anybodyAnswered)));
    }

    /**
     * Indices of the questions with a success rate: every non-poll question that
     * was put to at least one player.
     * MIRRORS getGradedQuestionIndices in
     * public/js/utils/results-viewer/answer-format.js.
     */
    _gradedQuestionIndices(results, questions) {
        const slots = Math.max(questions?.length || 0, ...results.map(player => player.answers?.length || 0));
        return Array.from({ length: slots }, (_, i) => i).filter(i =>
            !this._isPollAt(results, questions, i) && this._askedPlayers(results, questions, i).length > 0);
    }

    /**
     * Success rate of a game: correct answers over all the times a graded
     * question was put to a player. A player who saw it and gave no answer
     * counts as wrong. Mirrors the client's getOverallSuccessRate.
     * @param {Array} results - Per-player result objects
     * @param {Array} [questions] - Saved question data, needed to recognise polls
     * @returns {number} Unrounded percentage (0-100); 0 when nothing was graded
     */
    _computeSuccessRate(results, questions) {
        if (!Array.isArray(results)) return 0;

        let asked = 0;
        let correct = 0;
        this._gradedQuestionIndices(results, questions).forEach(i => {
            const players = this._askedPlayers(results, questions, i);
            asked += players.length;
            correct += players.filter(player => player.answers?.[i]?.isCorrect).length;
        });
        return asked > 0 ? correct / asked * 100 : 0;
    }

    /**
     * The success rate rounded for the results list, so the listing UI keeps its
     * score badge without the heavy per-player `results` array.
     */
    _computeAverageScore(results, questions) {
        return Math.round(this._computeSuccessRate(results, questions));
    }

    /**
     * Delete a result file
     */
    async deleteResult(filename, requester = {}) {
        if (!this.validateFilename(filename)) {
            const err = new Error('Invalid filename format');
            err.messageKey = 'error_invalid_filename';
            throw err;
        }

        const filePath = this.validatePath(filename);

        try {
            await fs.access(filePath);
        } catch {
            const err = new Error('Result file not found');
            err.messageKey = 'error_result_not_found';
            throw err;
        }

        // Deleting is destructive, so it needs the same ownership proof as
        // reading. A corrupted file cannot be checked; treat it as ownerless.
        let data = {};
        try {
            data = JSON.parse(await fs.readFile(filePath, 'utf8'));
        } catch {
            this.logger.warn(`Result file ${filename} is unreadable; deleting requires a signed-in user`);
        }
        if (!this.canAccess(data, requester)) {
            throw forbidden();
        }

        await fs.unlink(filePath);
        this.logger.info(`Result file deleted: ${filename}`);

        return {
            success: true,
            message: 'Result deleted successfully'
        };
    }

    /**
     * Get a specific result file
     */
    async getResult(filename, requester = {}) {
        if (!this.validateFilename(filename)) {
            const err = new Error('Invalid filename format');
            err.messageKey = 'error_invalid_filename';
            throw err;
        }

        const filePath = this.validatePath(filename);

        try {
            await fs.access(filePath);
        } catch {
            const err = new Error('Result file not found');
            err.messageKey = 'error_result_not_found';
            throw err;
        }

        let data;
        try {
            const content = await fs.readFile(filePath, 'utf8');
            data = JSON.parse(content);
        } catch (parseError) {
            this.logger.error(`Failed to parse result file ${filename}:`, parseError);
            const err = new Error('Result file is corrupted or invalid JSON');
            err.messageKey = 'error_result_corrupted';
            throw err;
        }

        if (!this.canAccess(data, requester)) {
            throw forbidden();
        }

        return data;
    }

    /**
     * Export results in various formats
     */
    async exportResults(filename, format, exportType = 'analytics', requester = {}) {
        if (!this.validateFilename(filename)) {
            const err = new Error('Invalid filename format');
            err.messageKey = 'error_invalid_filename';
            throw err;
        }

        if (!['csv', 'json'].includes(format.toLowerCase())) {
            const err = new Error('Unsupported export format. Use csv or json.');
            err.messageKey = 'error_unsupported_format';
            throw err;
        }

        const csvBuilders = {
            analytics: this._generateAnalyticsCSV,
            simple: this._generateSimpleCSV,
            responses: this._generateResponsesCSV
        };
        if (!Object.hasOwn(csvBuilders, exportType)) {
            const err = new Error('Invalid export type. Use analytics, simple or responses.');
            err.messageKey = 'error_invalid_export_type';
            throw err;
        }

        const filePath = this.validatePath(filename);

        try {
            await fs.access(filePath);
        } catch {
            const err = new Error('Result file not found');
            err.messageKey = 'error_result_not_found';
            throw err;
        }

        let data;
        try {
            const content = await fs.readFile(filePath, 'utf8');
            data = JSON.parse(content);
        } catch (parseError) {
            this.logger.error(`Failed to parse result file for export ${filename}:`, parseError);
            const err = new Error('Result file is corrupted or invalid JSON');
            err.messageKey = 'error_result_corrupted';
            throw err;
        }

        if (!this.canAccess(data, requester)) {
            throw forbidden();
        }

        if (format.toLowerCase() === 'csv') {
            return {
                type: 'text/csv',
                filename: `quiz_results_${exportType}_${data.gamePin}.csv`,
                content: csvBuilders[exportType].call(this, data)
            };
        } else {
            return {
                type: 'application/json',
                filename: `quiz_results_${data.gamePin}.json`,
                content: JSON.stringify(data, null, 2)
            };
        }
    }

    /**
     * Generate simple player-centric CSV
     */
    _generateSimpleCSV(data) {
        let csv = '\ufeff'; // UTF-8 BOM for Excel compatibility
        csv += 'Player Name,Question #,Question Text,Player Answer,Correct Answer,Is Correct,Time (seconds),Points\n';

        const players = data.results || [];
        const questions = data.questions || [];

        players.forEach(player => {
            if (player.answers && Array.isArray(player.answers)) {
                player.answers.forEach((answer, qIndex) => {
                    if (answer) {
                        const question = questions[qIndex];
                        const questionText = question ? (question.text || question.question || `Question ${qIndex + 1}`) : `Question ${qIndex + 1}`;
                        const correctAnswer = this._formatCorrectAnswer(question);
                        const playerAnswer = this._formatAnswerValue(answer.translatedAnswer ?? answer.answer, question);

                        // A poll response is neither right nor wrong
                        const isPoll = this._isPollAt(players, questions, qIndex);
                        const isCorrectText = isPoll ? 'N/A' : (answer.isCorrect ? 'Yes' : 'No');
                        const timeSeconds = typeof answer.timeMs === 'number' ? Math.round(answer.timeMs / 1000) : '';
                        const points = answer.points || 0;

                        const row = [
                            this._sanitizeCsvValue(player.name || 'Anonymous'),
                            qIndex + 1,
                            this._sanitizeCsvValue(questionText),
                            this._sanitizeCsvValue(playerAnswer),
                            this._sanitizeCsvValue(correctAnswer),
                            `"${isCorrectText}"`,
                            timeSeconds,
                            points
                        ].join(',');

                        csv += row + '\n';
                    }
                });
            }
        });

        return csv;
    }

    /**
     * Generate the CSV for further analysis: one row for every time a question
     * was put to a player, answered or not. Values are unrounded, 1/0 instead of
     * words, and empty where nothing was recorded.
     */
    _generateResponsesCSV(data) {
        const players = data.results || [];
        const questions = data.questions || [];
        const text = value => this._sanitizeCsvValue(value);
        const flag = value => Number(Boolean(value));
        const number = value => Number.isFinite(value) ? value : '';

        const columns = [
            'quiz', 'pin', 'started', 'student', 'question_number', 'question', 'type', 'difficulty', 'concepts',
            'time_limit_s', 'correct_answer', 'answered', 'answer', 'correct', 'partial_score', 'points',
            'time_ms', 'double_points', 'fifty_fifty', 'question_ended_by', 'question_open_ms'
        ];
        const rows = [columns.join(',')];

        const slots = Math.max(questions.length, ...players.map(player => player.answers?.length || 0));
        for (let i = 0; i < slots; i++) {
            const question = questions[i];
            const isPoll = this._isPollAt(players, questions, i);
            this._askedPlayers(players, questions, i).forEach(player => {
                const answer = isAnswerRecord(player.answers?.[i]) ? player.answers[i] : null;
                rows.push([
                    text(data.quizTitle), text(data.gamePin), text(data.startTime), text(player.name),
                    i + 1, text(question?.text || question?.question), text(question?.type), text(question?.difficulty),
                    text((question?.concepts || []).join('; ')), number(question?.timeLimit),
                    isPoll ? '' : text(this._formatCorrectAnswer(question)),
                    flag(answer), answer ? text(this._formatAnswerValue(answer.translatedAnswer ?? answer.answer, question)) : '',
                    isPoll ? '' : flag(answer?.isCorrect), number(answer?.partialScore), number(answer?.points),
                    number(answer?.timeMs), answer ? flag(answer.doublePointsUsed) : '',
                    data.schemaVersion >= 2 ? flag(player.fiftyFiftyOn === i) : '',
                    text(question?.endedBy), number(question?.openMs)
                ].join(','));
            });
        }
        return `\ufeff${rows.join('\n')}\n`; // UTF-8 BOM for Excel compatibility
    }

    /**
     * Generate analytics question-centric CSV
     */
    _generateAnalyticsCSV(data) {
        if (!data.questions || data.questions.length === 0) {
            // Fallback to summary format if no question data
            return this._generateFallbackCSV(data);
        }

        let csv = '\ufeff'; // UTF-8 BOM for Excel compatibility
        const players = data.results || [];

        // Build header row
        const header = ['Question', 'Correct Answer', 'Difficulty'];

        // Add columns for each player (sanitize names to prevent injection)
        players.forEach(player => {
            const safeName = this._sanitizeHeaderName(player.name);
            header.push(`${safeName} Answer`);
            header.push(`${safeName} Time (s)`);
            header.push(`${safeName} Points`);
            header.push(`${safeName} Correct`);
        });

        // Add analytics columns
        header.push('Success Rate %');
        header.push('Avg Time (s)');
        header.push('Total Points Earned');
        header.push('Hardest For');
        header.push('Common Wrong Answer');

        csv += header.map(h => `"${h}"`).join(',') + '\n';

        // Generate question rows
        data.questions.forEach((question, qIndex) => {
            const questionText = question.text || question.question || '';
            const correctAnswer = this._formatCorrectAnswer(question);
            const isPoll = this._isPollAt(players, data.questions, qIndex);

            const row = [
                this._sanitizeCsvValue(questionText),
                this._sanitizeCsvValue(correctAnswer),
                this._sanitizeCsvValue(question.difficulty || 'medium')
            ];

            // Analytics tracking
            let correctCount = 0;
            let totalTime = 0;
            let timedCount = 0;
            const asked = this._askedPlayers(players, data.questions, qIndex);
            let totalPointsEarned = 0;
            const playerPerformances = [];
            const wrongAnswers = {};

            // Add player data columns
            players.forEach(player => {
                const playerAnswer = player.answers && player.answers[qIndex];

                if (isAnswerRecord(playerAnswer)) {
                    const displayAnswer = this._formatAnswerValue(playerAnswer.translatedAnswer ?? playerAnswer.answer, question);

                    row.push(this._sanitizeCsvValue(displayAnswer));
                    row.push(typeof playerAnswer.timeMs === 'number' ? Math.round(playerAnswer.timeMs / 1000) : '');
                    row.push(playerAnswer.points || 0);

                    // Handle partial credit for ordering questions
                    let resultSymbol;
                    if (isPoll) {
                        resultSymbol = '–'; // poll: no verdict
                    } else if (playerAnswer.isCorrect) {
                        resultSymbol = '✓';
                    } else if (playerAnswer.partialScore !== undefined && playerAnswer.partialScore > 0) {
                        // Show partial score percentage for ordering questions
                        resultSymbol = `~${Math.round(playerAnswer.partialScore * 100)}%`;
                    } else {
                        resultSymbol = '✗';
                    }
                    row.push(resultSymbol);

                    // Collect analytics
                    if (playerAnswer.isCorrect || (playerAnswer.partialScore && playerAnswer.partialScore === 1)) {
                        correctCount++;
                    } else {
                        wrongAnswers[displayAnswer] = (wrongAnswers[displayAnswer] || 0) + 1;
                    }

                    if (typeof playerAnswer.timeMs === 'number') {
                        totalTime += playerAnswer.timeMs / 1000;
                        timedCount++;
                    }
                    totalPointsEarned += playerAnswer.points || 0;

                    playerPerformances.push({
                        name: player.name,
                        time: playerAnswer.timeMs / 1000,
                        correct: playerAnswer.isCorrect,
                        points: playerAnswer.points
                    });
                } else {
                    const wasAsked = asked.includes(player);
                    row.push(wasAsked ? '"No Answer"' : '"Not Asked"');
                    row.push('');
                    row.push('0');
                    row.push(isPoll || !wasAsked ? '–' : '✗');

                    if (wasAsked) {
                        playerPerformances.push({
                            name: player.name,
                            time: 0,
                            correct: false,
                            points: 0
                        });
                    }
                }
            });

            // Calculate analytics. A poll or a question nobody was asked has no
            // success rate, no struggling player and no wrong answer.
            const isGraded = !isPoll && asked.length > 0;
            const successRate = isGraded ? `${(correctCount / asked.length * 100).toFixed(1)}%` : 'N/A';
            const avgTime = timedCount > 0 ? (totalTime / timedCount).toFixed(1) : '';

            // Find who struggled most
            const strugglers = playerPerformances
                .filter(p => !p.correct)
                .sort((a, b) => a.points - b.points || b.time - a.time);
            const hardestFor = !isGraded ? 'N/A' : strugglers.length > 0 ? strugglers[0].name : 'None';

            // Find most common wrong answer
            const wrongEntries = Object.entries(wrongAnswers);
            const mostCommonWrong = wrongEntries.length > 0
                ? wrongEntries.reduce((a, b) => a[1] > b[1] ? a : b)
                : null;
            const commonWrongText = isGraded && mostCommonWrong
                ? `"${mostCommonWrong[0]}" (${mostCommonWrong[1]} players)`
                : 'N/A';

            // Add analytics columns
            row.push(successRate);
            row.push(avgTime);
            row.push(totalPointsEarned);
            row.push(this._sanitizeCsvValue(hardestFor));
            row.push(this._sanitizeCsvValue(commonWrongText));

            csv += row.join(',') + '\n';
        });

        // Add summary
        csv += this._generateSummary(data, header.length);

        return csv;
    }

    /**
     * Generate summary rows for analytics CSV
     */
    _generateSummary(data, totalColumns) {
        const totalPlayers = data.results.length;
        const totalQuestions = data.questions.length;

        // Correctness, not points: scores carry difficulty multipliers and time
        // bonuses, so a points/(players x questions x 100) ratio routinely
        // reports rates well over 100%. Same computation as the score shown
        // beside this game in the results list.
        const overallSuccess = this._computeSuccessRate(data.results, data.questions).toFixed(1);

        const emptyCols = '"' + '","'.repeat(Math.max(0, totalColumns - 2)) + '"';

        // Sanitize all user-provided values to prevent CSV injection
        let summary = '\n';
        summary += `"=== GAME SUMMARY ===",${emptyCols}\n`;
        summary += `"Quiz Title",${this._sanitizeCsvValue(data.quizTitle || 'Untitled Quiz')},${emptyCols}\n`;
        summary += `"Game PIN",${this._sanitizeCsvValue(data.gamePin)},${emptyCols}\n`;
        summary += `"Total Players","${totalPlayers}",${emptyCols}\n`;
        summary += `"Total Questions","${totalQuestions}",${emptyCols}\n`;
        summary += `"Overall Success Rate","${overallSuccess}%",${emptyCols}\n`;
        summary += `"Game Duration",${this._sanitizeCsvValue((data.startTime || '') + ' to ' + (data.endTime || ''))},${emptyCols}\n`;

        return summary;
    }

    /**
     * Generate fallback CSV when no question data available
     */
    _generateFallbackCSV(data) {
        let csv = '\ufeff'; // UTF-8 BOM for Excel compatibility
        csv += 'Quiz Title,Game PIN,Player Name,Score,Start Time,End Time\n';

        data.results.forEach(player => {
            const row = [
                this._sanitizeCsvValue(data.quizTitle || 'Untitled Quiz'),
                this._sanitizeCsvValue(data.gamePin),
                this._sanitizeCsvValue(player.name),
                player.score || 0,
                this._sanitizeCsvValue(data.startTime || ''),
                this._sanitizeCsvValue(data.endTime || '')
            ].join(',');
            csv += row + '\n';
        });

        return csv;
    }

    /**
     * Format a saved answer value for export, resolving option indices to the
     * option text. Answers are stored as indices for option-based question
     * types, and "1" tells an educator nothing that "Paris" does.
     * @param {*} value - Raw answer value
     * @param {Object} [question] - Question the answer belongs to
     * @returns {string} Display string
     */
    _formatAnswerValue(value, question) {
        if (value === undefined || value === null || value === '') return 'No Answer';

        const options = question?.options;
        const component = (item) => (
            Number.isInteger(item) && Array.isArray(options) && item >= 0 && item < options.length
                ? String(options[item])
                : String(item)
        );

        if (Array.isArray(value)) {
            if (value.length === 0) return 'No Answer';
            const separator = question?.type === 'ordering' ? ' → ' : ', ';
            // A multiple-correct answer is a set: one label whatever the stored order
            const items = question?.type === 'multiple-correct' ? [...value].sort((a, b) => a - b) : value;
            return items.map(component).join(separator);
        }

        return component(value);
    }

    /**
     * Format a question's correct answer for export.
     * Which field holds it depends on the type (`correctOrder` for ordering,
     * `correctAnswers`/`correctIndices` for multiple-correct, ...), so the field
     * priority comes from ScoringService rather than being re-derived here.
     * @param {Object} [question] - Question data
     * @returns {string} Display string
     */
    _formatCorrectAnswer(question) {
        if (!question) return 'Unknown';
        // Poll questions have no correct answer; 'Unknown' would read as missing data
        if (ScoringService.isPollQuestion(question)) return 'N/A (poll)';

        const correct = ScoringService.getCorrectAnswerKey(question, question.type);
        const missing = correct === undefined || correct === null ||
            (Array.isArray(correct) && correct.length === 0);

        return missing ? 'Unknown' : this._formatAnswerValue(correct, question);
    }

    /**
     * Sanitize CSV value to prevent formula injection attacks
     * Uses multiple defense layers per OWASP recommendations
     * @param {string} value - Value to sanitize
     * @returns {string} - Sanitized and quoted CSV value
     */
    _sanitizeCsvValue(value) {
        if (value === null || value === undefined) return '""';
        let str = String(value);

        // Remove newlines and carriage returns (prevent row injection)
        str = str.replace(/[\r\n]+/g, ' ');

        // Escape existing double quotes
        str = str.replace(/"/g, '""');

        // Prepend single quote to values that could be interpreted as formulas
        // Covers: = + - @ and also tab, |, ! which some spreadsheets interpret
        if (/^[=+\-@\t\r|!]/.test(str)) {
            // Use tab prefix as additional protection (Excel-specific)
            // The single quote tells Excel to treat as text
            str = "'" + str;
        }

        return `"${str}"`;
    }

    /**
     * Sanitize a name for use in CSV headers (no quotes, just strip dangerous chars)
     * @param {string} name - Name to sanitize
     * @returns {string} - Sanitized name
     */
    _sanitizeHeaderName(name) {
        if (name === null || name === undefined) return 'Anonymous';
        let str = String(name);

        // Remove or escape characters that could be dangerous in headers
        if (/^[=+\-@\t\r]/.test(str)) {
            str = "'" + str;
        }

        // Also escape double quotes
        return str.replace(/"/g, "'");
    }
}

module.exports = { ResultsService, hashHostToken };
