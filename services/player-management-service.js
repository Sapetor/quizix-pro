/**
 * PlayerManagementService
 *
 * Manages player lifecycle including:
 * - Player join/leave operations
 * - Player state tracking
 * - Disconnection handling
 * - Player reference cleanup
 */

const crypto = require('crypto');
const { shuffleWithMapping } = require('./game');

// Roster broadcasts are coalesced over this window. A Wi-Fi flap can drop
// dozens of phones in a couple of seconds; without this, each drop fans a
// full roster out to every socket in the room.
const PLAYER_LIST_BROADCAST_DEBOUNCE_MS = 250;

// Game states in which a roster broadcast still makes sense. The remaining states
// ('ended', 'finished', 'pending-migration') are teardown: the room is gone, the
// roster has been cleared, or a new game is being prepared over the top of it.
const LIVE_BROADCAST_STATES = new Set(['lobby', 'starting', 'question', 'revealing']);

class PlayerManagementService {
    constructor(logger, config) {
        this.logger = logger;
        this.config = config;
        this.players = new Map(); // Global player registry: socketId -> { gamePin, name }
        this.disconnectTimers = new Map(); // sessionToken -> timeoutId for grace period removal
        this.hostSessions = new Map();       // hostSessionId -> session object
        this.deviceToSession = new Map();    // deviceId -> hostSessionId
        this.sessionGraceTimers = new Map(); // hostSessionId -> timerId
        this.playerListBroadcastTimers = new Map(); // gamePin -> timeoutId for coalesced roster broadcast
    }

    /**
     * Broadcast the roster to a game room, coalescing bursts of changes into a
     * single emit per PLAYER_LIST_BROADCAST_DEBOUNCE_MS window. The roster is
     * built when the timer fires, so the broadcast always carries the freshest
     * state rather than the state at the time of the first change.
     * @param {string} pin - Game PIN
     * @param {Object} game - Game instance
     * @param {Object} io - Socket.IO instance
     */
    _broadcastPlayerList(pin, game, io) {
        if (this.playerListBroadcastTimers.has(pin)) return;

        const timerId = setTimeout(() => {
            this.playerListBroadcastTimers.delete(pin);
            // The game may have been torn down or migrated inside the window;
            // Game.cleanup() also empties the roster, so broadcasting here would blank
            // the list. Allowlist rather than denylist so any state added later defaults
            // to "do not broadcast" — the safe direction.
            // Read the state at flush time so a rematch (reset() -> lobby) still sends.
            if (!LIVE_BROADCAST_STATES.has(game.gameState)) {
                this.logger.debug(`Roster broadcast skipped: game ${pin} is ${game.gameState}`);
                return;
            }
            io.to(`game-${pin}`).emit('player-list-update', {
                players: this._getPlayerListForBroadcast(game)
            });
        }, PLAYER_LIST_BROADCAST_DEBOUNCE_MS);

        this.playerListBroadcastTimers.set(pin, timerId);
    }

    /**
     * Re-send the consensus proposal distribution after a roster change.
     * totalPlayers, consensusPercent and the names per answer are read from
     * game.players, so a leave, removal or rejoin changes them without a new
     * proposal.
     * @param {Object} game - Game instance
     * @param {Object} io - Socket.IO instance
     */
    _emitProposalUpdate(game, io) {
        if (!game.isConsensusMode || game.gameState !== 'question') return;
        if (typeof game.getProposalDistribution !== 'function') return;
        io.to(`game-${game.pin}`).emit('proposal-update', game.getProposalDistribution());
    }

    /**
     * Move a player who joins a running game (question or reveal) to the game
     * screen with the game's power-up and consensus settings.
     * @param {Object} socket - The joining player's socket
     * @param {Object} game - Game instance
     * @param {string} pin - Game PIN
     */
    _emitGameStarted(socket, game, pin) {
        if (game.gameState !== 'revealing' && game.gameState !== 'question') return;
        socket.emit('game-started', {
            gamePin: pin,
            questionCount: game.quiz.questions.length,
            manualAdvancement: game.manualAdvancement || false,
            powerUpsEnabled: game.powerUpsEnabled || false,
            consensusConfig: this._consensusConfigFor(game)
        });
    }

    /**
     * Consensus settings for the client, or null when the mode is off.
     * @param {Object} game - Game instance
     * @returns {{enabled: boolean, threshold: number, allowChat: boolean}|null}
     */
    _consensusConfigFor(game) {
        return game.isConsensusMode ? {
            enabled: true,
            threshold: game.consensusConfig.threshold,
            allowChat: game.consensusConfig.allowChat
        } : null;
    }

    /**
     * Send the host the live answer count after a roster change during a question.
     * Disconnected entries are not active; removed ones are not in game.players.
     * @param {Object} game - Game instance
     * @param {Object} io - Socket.IO instance
     */
    _emitAnswerCount(game, io) {
        if (game.gameState !== 'question' || !game.hostId) return;
        const activePlayers = Array.from(game.players.values()).filter(p => !p.disconnected);
        io.to(game.hostId).emit('answer-count-update', {
            answeredPlayers: activePlayers.filter(p => p.answers && p.answers[game.currentQuestion]).length,
            connectedPlayers: activePlayers.length,
            totalPlayers: game.players.size
        });
    }

    /**
     * Drop a pending coalesced roster broadcast (game ended or was cleaned up).
     * @param {string} pin - Game PIN
     */
    clearPendingPlayerListBroadcast(pin) {
        const timerId = this.playerListBroadcastTimers.get(pin);
        if (timerId) {
            clearTimeout(timerId);
            this.playerListBroadcastTimers.delete(pin);
        }
    }

    /**
   * Handle player joining a game
   * @param {string} socketId - Socket ID of the player
   * @param {string} pin - Game PIN
   * @param {string} name - Player name
   * @param {Object} game - Game instance
   * @param {Object} socket - Socket instance
   * @param {Object} io - Socket.IO instance
   * @returns {Object} Result object with success status and optional error message
   */
    handlePlayerJoin(socketId, pin, name, game, socket, io, deviceId = null, questionFlowService = null) {
    // Validate input
        if (!pin || !name || typeof pin !== 'string' || typeof name !== 'string') {
            return {
                success: false,
                error: 'PIN and name are required',
                messageKey: 'error_pin_name_required'
            };
        }

        // Validate name length
        if (name.length > this.config.LIMITS.MAX_PLAYER_NAME_LENGTH || name.trim().length === 0) {
            return {
                success: false,
                error: `Name must be 1-${this.config.LIMITS.MAX_PLAYER_NAME_LENGTH} characters`,
                messageKey: 'error_name_length'
            };
        }

        // Validate name content - allow alphanumeric, spaces, and common special chars
        // Prevents XSS and other injection attacks
        if (!/^[\p{L}\p{N}\s\-_'.!?]+$/u.test(name)) {
            return {
                success: false,
                error: 'Name contains invalid characters',
                messageKey: 'error_name_invalid_chars'
            };
        }

        // Check if game exists
        if (!game) {
            return {
                success: false,
                error: 'Game not found',
                messageKey: 'error_game_not_found'
            };
        }

        // Check if game is in a joinable state (lobby or between questions)
        if (game.gameState !== 'lobby' && game.gameState !== 'revealing' && game.gameState !== 'question') {
            return {
                success: false,
                error: 'Game already started',
                messageKey: 'error_game_already_started'
            };
        }

        // Game.addPlayer overwrites the entry under a socket id, so a second join
        // from the same socket mid-game would reset the score, answers and
        // power-ups. In the lobby the replacement is harmless and is what a player
        // who left via "Return to Menu" without leave-game gets on re-joining.
        // Checked per game: the global registry can hold a stale entry from a
        // previous game, and the host-join migration loop joins those sockets.
        if (game.gameState !== 'lobby' && game.players.has(socketId)) {
            return {
                success: false,
                error: 'Already joined this game',
                messageKey: 'error_failed_join'
            };
        }

        // A returning device must resume its own disconnected or removed entry.
        // Without this, the join added a second row at score 0 while the scored
        // row stayed in game.players or removedPlayers, so the final leaderboard
        // and the saved results showed the name twice, and a leaver could answer
        // the current question again.
        const returning = this._findResumablePlayer(game, name, deviceId);
        if (returning && game.gameState === 'lobby') {
            // Nothing to resume before the game starts: the new join replaces the
            // entry, so a student who reopened the page to fix the name gets it.
            clearTimeout(this.disconnectTimers.get(returning.sessionToken));
            this.disconnectTimers.delete(returning.sessionToken);
            game.removePlayer(returning.id);
        } else if (returning) {
            // A removed record goes back under its old id as a disconnected entry,
            // so handlePlayerRejoin moves it, its answer mapping and its proposal
            // to this socket and resyncs the question state.
            const removedIndex = game.removedPlayers.indexOf(returning);
            if (removedIndex !== -1) {
                // The slot was freed on removal and may have been taken since.
                if (game.players.size >= game.limits.MAX_PLAYERS_PER_GAME) {
                    return {
                        success: false,
                        error: `Game is full (max ${game.limits.MAX_PLAYERS_PER_GAME} players)`,
                        messageKey: 'error_game_full'
                    };
                }
                game.removedPlayers.splice(removedIndex, 1);
                delete returning.removedAt;
                game.players.set(returning.id, returning);
            }
            // The client reset its game state on leave. Sent first, because
            // game-started clears the question display that question-start fills.
            this._emitGameStarted(socket, game, pin);
            return this.handlePlayerRejoin(
                socketId, pin, returning.sessionToken, game, socket, io, questionFlowService
            );
        }

        // Same case-insensitive duplicate check handlePlayerNameChange applies.
        // Two students on the same name are indistinguishable on the roster,
        // leaderboard and export. A removed player's name stays taken, so another
        // student cannot take over that score by typing the name. This socket's
        // own lobby entry does not count: the client resends player-join when the
        // answer is slow.
        const trimmedName = name.trim();
        const otherPlayers = [...game.players.values()].filter(p => p.id !== socketId);
        const nameTaken = [...otherPlayers, ...game.removedPlayers]
            .some(p => p.name.toLowerCase() === trimmedName.toLowerCase());
        if (nameTaken) {
            return {
                success: false,
                error: 'Name is already taken',
                messageKey: 'error_name_already_taken'
            };
        }

        // A lobby re-join replaces the entry; free its slot so a full lobby accepts it
        game.players.delete(socketId);

        // Add player to game (returns result object with success/error)
        const addResult = game.addPlayer(socketId, name);
        if (!addResult.success) {
            return {
                success: false,
                error: addResult.error,
                messageKey: addResult.messageKey
            };
        }

        // Generate session token for reconnection
        const sessionToken = crypto.randomUUID();
        const player = game.players.get(socketId);
        if (player) {
            player.sessionToken = sessionToken;
            if (deviceId) {
                player.deviceId = deviceId;
            }
            // An entry created during a question gets extend-time and 50-50 from
            // the next question (checked in use-power-up). Otherwise leave-game
            // followed by player-join gave fresh power-ups on every cycle.
            if (game.gameState === 'question') {
                player.joinedQuestionStart = game.questionStartTime;
            }
        }

        this.players.set(socketId, { gamePin: pin, name });

        // Register device in host session if deviceId provided
        if (deviceId) {
            const session = this.getSessionByHostSocket(game.hostId);
            if (session) {
                this.registerDevice(session.hostSessionId, deviceId, name, socketId);
            }
        }

        // Find hostSessionId for response
        const session = this.getSessionByHostSocket(game.hostId);
        const hostSessionId = session ? session.hostSessionId : null;

        // Join socket room
        socket.join(`game-${pin}`);

        // Get current player list
        const currentPlayers = this._getPlayerListForBroadcast(game);

        // Emit success to joining player (includes sessionToken for reconnection)
        socket.emit('player-joined', {
            gamePin: pin,
            playerName: name,
            players: currentPlayers,
            sessionToken,
            hostSessionId
        });

        // Late joiners inherit the host's current mute-all state. Always sent (not
        // only when muted) so a client whose in-memory override is stale gets reset.
        socket.emit('players-muted', { muted: !!game.playersMuted });

        // Broadcast updated player list to all players in the game
        this._broadcastPlayerList(pin, game, io);

        // If joining mid-game, transition player to game screen
        this._emitGameStarted(socket, game, pin);

        if (game.gameState === 'question') {
            // Send current question data so the new player can participate immediately
            const question = game.quiz.questions[game.currentQuestion];
            if (question) {
                const timeLimit = question.timeLimit || question.time || 20;
                const questionType = question.type || 'multiple-choice';

                const baseQuestionData = {
                    questionNumber: game.currentQuestion + 1,
                    totalQuestions: game.quiz.questions.length,
                    question: question.question,
                    type: questionType,
                    image: question.image || '',
                    video: question.video || '',
                    timeLimit: timeLimit
                };

                // Handle answer shuffling for the new player
                const shouldShuffle = game.quiz.randomizeAnswers && !game.isConsensusMode &&
                    (questionType === 'multiple-choice' || questionType === 'multiple-correct') &&
                    question.options && question.options.length > 1;

                let options;
                if (shouldShuffle) {
                    const { shuffled, mapping } = shuffleWithMapping(question.options);
                    game.answerMappings.set(socketId, mapping);
                    options = shuffled;
                } else {
                    options = question.options;
                }

                // questionEndsAt is the authoritative deadline (extend-time moves it)
                const endsAt = game.questionEndsAt || ((game.questionStartTime || Date.now()) + timeLimit * 1000);
                const remainingTimeMs = Math.max(0, endsAt - Date.now());

                socket.emit('question-start', {
                    ...baseQuestionData,
                    options,
                    remainingTimeMs,
                    alreadyAnswered: false
                });
                game.markShown(game.players.get(socketId));
            }

            // Update host answer count since total player count changed
            this._emitAnswerCount(game, io);
        }

        this.logger.info(`Player ${name} joined game ${pin} (${currentPlayers.length} players)`);

        return {
            success: true,
            playerCount: currentPlayers.length
        };
    }

    /**
     * Find the disconnected or removed entry a joining device should resume, if any.
     * The device binding wins; the name is only used when neither the request nor
     * the candidate carries one, so a name typed by somebody else can never claim
     * a bound player's score. Disconnected entries are checked before removed ones.
     * A removed record whose old socket id is back on the roster (that socket
     * joined again under another name) cannot be restored under that id.
     * @param {Object} game - Game instance
     * @param {string} name - Name supplied by the joining client
     * @param {string|null} deviceId - Device binding supplied by the joining client
     * @returns {Object|null} The player entry to resume, or null
     */
    _findResumablePlayer(game, name, deviceId) {
        const candidates = [
            ...Array.from(game.players.values()).filter(p => p.disconnected),
            ...game.removedPlayers.filter(p => !game.players.has(p.id))
        ].filter(p => p.sessionToken);

        if (deviceId) {
            return candidates.find(p => p.deviceId === deviceId) || null;
        }

        const trimmedName = String(name).trim().toLowerCase();
        return candidates.find(p => !p.deviceId && p.name.toLowerCase() === trimmedName) || null;
    }

    /**
   * Handle player disconnection
   * @param {string} socketId - Socket ID of the disconnected player
   * @param {Object} game - Game instance (if player was in a game)
   * @param {Object} io - Socket.IO instance
   */
    handlePlayerDisconnect(socketId, game, io, intentional = false) {
        const playerData = this.players.get(socketId);

        if (playerData && game) {
            const gamePlayer = game.players.get(socketId);

            // The active roster is about to shrink (either branch below). Bump before
            // branching so a pending answer-count flush can tell that "everyone
            // answered" was reached by a departure rather than by an answer, and
            // decline to end the question early. See QuestionFlowService.flushAnswerCount.
            game.disconnectEpoch++;

            // If the disconnect is not intentional, mark player as disconnected
            // instead of removing them, in the lobby too
            if (!intentional && gamePlayer && gamePlayer.sessionToken) {
                gamePlayer.disconnected = true;
                gamePlayer.disconnectedAt = Date.now();
                gamePlayer.oldSocketId = socketId;

                // Update session playerRegistry: mark device as disconnected
                if (gamePlayer.deviceId) {
                    const sessionId = this.deviceToSession.get(gamePlayer.deviceId);
                    if (sessionId) {
                        const hostSession = this.hostSessions.get(sessionId);
                        if (hostSession) {
                            const entry = hostSession.playerRegistry.get(gamePlayer.deviceId);
                            if (entry) entry.socketId = null;
                        }
                    }
                }

                const sessionToken = gamePlayer.sessionToken;

                // Set grace period timer (2 minutes) — after which, truly remove them
                const gracePeriodMs = 2 * 60 * 1000;
                const timerId = setTimeout(() => {
                    this._finalizePlayerRemoval(sessionToken, game, io);
                }, gracePeriodMs);
                this.disconnectTimers.set(sessionToken, timerId);

                // Broadcast updated player list (with disconnected flag)
                this._broadcastPlayerList(playerData.gamePin, game, io);

                // Emit player-disconnected event for audio feedback.
                // The roster travels on player-list-update only — do not duplicate it here.
                io.to(`game-${playerData.gamePin}`).emit('player-disconnected', {
                    playerName: playerData.name
                });

                this.logger.info(`Player ${playerData.name} marked as disconnected in game ${playerData.gamePin} (grace period started)`);
            } else {
                // Lobby leave: delete the entry. Intentional leave from a running
                // game: keep the whole record in removedPlayers, so it stays in the
                // results, its name stays taken and a later join resumes it. A
                // consensus proposal from a player no longer in the game must not count.
                if (gamePlayer && game.gameState !== 'lobby') {
                    gamePlayer.disconnected = true;
                    gamePlayer.removedAt = Date.now();
                    game.removedPlayers.push(gamePlayer);
                }
                game.removePlayer(socketId);
                game.proposals?.delete(socketId);

                this._broadcastPlayerList(playerData.gamePin, game, io);

                io.to(`game-${playerData.gamePin}`).emit('player-disconnected', {
                    playerName: playerData.name
                });

                this.logger.info(`Player ${playerData.name} removed from game ${playerData.gamePin}`);
            }

            this._emitAnswerCount(game, io);
            this._emitProposalUpdate(game, io);
        }

        // Remove from global player registry
        this.players.delete(socketId);
    }

    /**
     * Finalize removal of a disconnected player after grace period expires
     * @param {string} sessionToken - The player's session token
     * @param {Object} game - Game instance
     * @param {Object} io - Socket.IO instance
     */
    _finalizePlayerRemoval(sessionToken, game, io) {
        this.disconnectTimers.delete(sessionToken);

        if (!game || game.gameState === 'ended' || game.gameState === 'finished') return;

        // Find the player by session token
        for (const [playerId, player] of game.players) {
            if (player.sessionToken === sessionToken && player.disconnected) {
                // Keep the whole record for the final leaderboard, the results and
                // a later join from the same device (see _findResumablePlayer).
                // Without a question on screen (dropped in the lobby, or a timer
                // from a finished game that expires in the rematch lobby) there is
                // no score to keep and the name must stay free.
                if (player.shown?.length > 0) {
                    player.removedAt = Date.now();
                    game.removedPlayers.push(player);
                }

                // Keep device in session for future game rejoins (don't unregisterDevice)
                if (player.deviceId) {
                    const sessionId = this.deviceToSession.get(player.deviceId);
                    if (sessionId) {
                        const hostSession = this.hostSessions.get(sessionId);
                        if (hostSession) {
                            const entry = hostSession.playerRegistry.get(player.deviceId);
                            if (entry) entry.socketId = null;
                        }
                    }
                }

                game.removePlayer(playerId);
                game.proposals?.delete(playerId);
                this.players.delete(playerId);

                this._broadcastPlayerList(game.pin, game, io);
                this._emitProposalUpdate(game, io);

                this.logger.info(`Player ${player.name} removed after grace period expired in game ${game.pin}`);
                break;
            }
        }
    }

    /**
     * Handle player rejoin via session token
     * @param {string} newSocketId - New socket ID of the reconnecting player
     * @param {string} pin - Game PIN
     * @param {string} sessionToken - Session token from previous connection
     * @param {Object} game - Game instance
     * @param {Object} socket - Socket instance
     * @param {Object} io - Socket.IO instance
     * @param {Object} questionFlowService - QuestionFlowService instance for building reveal data
     * @returns {Object} Result object with success status
     */
    handlePlayerRejoin(newSocketId, pin, sessionToken, game, socket, io, questionFlowService) {
        if (!pin || !sessionToken) {
            return { success: false, error: 'PIN and session token are required' };
        }

        if (!game) {
            return { success: false, error: 'Game not found', messageKey: 'error_game_not_found' };
        }

        // Find the player by session token.
        // First try disconnected players (normal case: server already detected disconnect).
        // Then try still-connected players (race condition: client reconnected before
        // server's pingTimeout detected the old socket is dead).
        let foundPlayerId = null;
        let foundPlayer = null;
        let wasStillConnected = false;
        for (const [playerId, player] of game.players) {
            if (player.sessionToken === sessionToken && player.disconnected) {
                foundPlayerId = playerId;
                foundPlayer = player;
                break;
            }
        }

        if (!foundPlayer) {
            // Race condition: client reconnected faster than server's pingTimeout.
            // The old socket is dead but server hasn't fired 'disconnect' yet.
            for (const [playerId, player] of game.players) {
                if (player.sessionToken === sessionToken && playerId !== newSocketId) {
                    foundPlayerId = playerId;
                    foundPlayer = player;
                    wasStillConnected = true;
                    break;
                }
            }
        }

        if (!foundPlayer) {
            return { success: false, error: 'Session not found or expired', messageKey: 'rejoin_failed' };
        }

        // If old socket still appears connected, force-disconnect it so the
        // eventual server-side 'disconnect' event is a no-op (player already gone
        // from game.players under the old ID).
        if (wasStillConnected) {
            // Delete from global registry BEFORE force-disconnecting, so the
            // synchronous 'disconnect' event handler finds no player data and is a no-op.
            this.players.delete(foundPlayerId);
            const oldSocket = io.sockets.sockets.get(foundPlayerId);
            if (oldSocket) {
                oldSocket.disconnect(true);
            }
            this.logger.info(`Rejoin race condition: force-disconnected stale socket ${foundPlayerId} for player ${foundPlayer.name}`);
        }

        // Clear the grace period timer (exists only if server had detected disconnect)
        const timerId = this.disconnectTimers.get(sessionToken);
        if (timerId) {
            clearTimeout(timerId);
            this.disconnectTimers.delete(sessionToken);
        }

        // Reassign player data to new socket ID
        game.players.delete(foundPlayerId);
        foundPlayer.id = newSocketId;
        foundPlayer.disconnected = false;
        foundPlayer.disconnectedAt = null;
        delete foundPlayer.oldSocketId;
        game.players.set(newSocketId, foundPlayer);

        // Update answer mappings if they exist
        if (game.answerMappings.has(foundPlayerId)) {
            const mapping = game.answerMappings.get(foundPlayerId);
            game.answerMappings.delete(foundPlayerId);
            game.answerMappings.set(newSocketId, mapping);
        }

        // Proposals are keyed by socket id too. Left under the old id, the name
        // drops out of the distribution and a new proposal is counted twice.
        if (game.proposals?.has(foundPlayerId)) {
            const proposal = game.proposals.get(foundPlayerId);
            game.proposals.delete(foundPlayerId);
            game.proposals.set(newSocketId, proposal);
        }

        // Update global player registry
        this.players.set(newSocketId, { gamePin: pin, name: foundPlayer.name });

        // Join socket room
        socket.join(`game-${pin}`);

        // Emit rejoin success with current game state
        socket.emit('rejoin-success', {
            playerName: foundPlayer.name,
            score: foundPlayer.score,
            currentQuestion: game.currentQuestion,
            gameStatus: game.gameState,
            sessionToken: sessionToken,
            gamePin: pin,
            // This player's own power-up state, so the client does not offer used ones
            powerUps: foundPlayer.powerUps || null,
            // A reloaded page never got game-started, which carries this
            consensusConfig: this._consensusConfigFor(game)
        });
        // A reloaded page shows a team score of 0 until the next lock otherwise
        if (game.isConsensusMode) {
            socket.emit('team-score-update', { teamScore: game.teamScore });
        }

        // Resync the host mute-all override after a reconnect (see handlePlayerJoin).
        socket.emit('players-muted', { muted: !!game.playersMuted });

        // Send current question/reveal data so the player can participate
        if (game.gameState === 'question') {
            const question = game.quiz.questions[game.currentQuestion];
            if (question) {
                const timeLimit = question.timeLimit || question.time || 20;
                const questionType = question.type || 'multiple-choice';

                const baseQuestionData = {
                    questionNumber: game.currentQuestion + 1,
                    totalQuestions: game.quiz.questions.length,
                    question: question.question,
                    type: questionType,
                    image: question.image || '',
                    video: question.video || '',
                    timeLimit: timeLimit
                };

                // Determine answer options (handle shuffling)
                const shouldShuffle = game.quiz.randomizeAnswers && !game.isConsensusMode &&
                    (questionType === 'multiple-choice' || questionType === 'multiple-correct') &&
                    question.options && question.options.length > 1;

                let options;
                if (shouldShuffle) {
                    if (game.answerMappings.has(newSocketId)) {
                        // Mapping was migrated from old socket — reconstruct shuffled options
                        const mapping = game.answerMappings.get(newSocketId);
                        options = mapping.map(originalIdx => question.options[originalIdx]);
                    } else {
                        // No mapping (missed question start) — create fresh shuffle
                        const { shuffled, mapping } = shuffleWithMapping(question.options);
                        game.answerMappings.set(newSocketId, mapping);
                        options = shuffled;
                    }
                } else {
                    options = question.options;
                }

                // questionEndsAt is the authoritative deadline (extend-time moves it)
                const endsAt = game.questionEndsAt || ((game.questionStartTime || Date.now()) + timeLimit * 1000);
                const remainingTimeMs = Math.max(0, endsAt - Date.now());
                const alreadyAnswered = !!foundPlayer.answers[game.currentQuestion];

                socket.emit('question-start', {
                    ...baseQuestionData,
                    options,
                    remainingTimeMs,
                    alreadyAnswered,
                    hiddenOptions: game.getHiddenOptions(newSocketId)
                });
                game.markShown(foundPlayer);
            }
        } else if (game.gameState === 'revealing' && questionFlowService) {
            const question = game.quiz.questions[game.currentQuestion];
            if (question) {
                const correctAnswerData = questionFlowService.buildCorrectAnswerData(question);
                socket.emit('question-timeout', correctAnswerData);

                // Same canonical -> displayed mapping as emitPlayerResults; the
                // mapping was moved to newSocketId above.
                const mapping = game.answerMappings.get(newSocketId);
                let correctAnswer = correctAnswerData.correctAnswer;
                let correctAnswers = correctAnswerData.correctAnswers;
                if (mapping) {
                    if (correctAnswerData.questionType === 'multiple-choice' && typeof correctAnswer === 'number') {
                        correctAnswer = mapping.indexOf(correctAnswer);
                    }
                    if (correctAnswerData.questionType === 'multiple-correct' && Array.isArray(correctAnswers)) {
                        correctAnswers = correctAnswers.map(idx => mapping.indexOf(idx));
                    }
                }

                const playerAnswer = foundPlayer.answers[game.currentQuestion];
                socket.emit('player-result', {
                    isPoll: correctAnswerData.isPoll === true,
                    isCorrect: playerAnswer ? playerAnswer.isCorrect : false,
                    points: playerAnswer ? playerAnswer.points : 0,
                    totalScore: foundPlayer.score,
                    explanation: question.explanation || null,
                    questionType: correctAnswerData.questionType,
                    correctAnswer,
                    correctAnswers,
                    partialScore: playerAnswer ? playerAnswer.partialScore : undefined
                });
            }
        }

        // If game already finished, send final results immediately
        if (game.gameState === 'finished' && game.leaderboard) {
            socket.emit('game-end', {
                finalLeaderboard: game.leaderboard
            });
            this.logger.info(`Sent final results to late-rejoining player ${foundPlayer.name} in game ${pin}`);
        }

        // Broadcast updated player list
        this._broadcastPlayerList(pin, game, io);
        this._emitAnswerCount(game, io);
        this._emitProposalUpdate(game, io);

        this.logger.info(`Player ${foundPlayer.name} rejoined game ${pin} (score: ${foundPlayer.score})`);

        return { success: true, playerName: foundPlayer.name };
    }

    /**
     * Build player list for broadcast, including disconnected status
     * @param {Object} game - Game instance
     * @returns {Array} Player list for client consumption
     */
    _getPlayerListForBroadcast(game) {
        return Array.from(game.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            disconnected: p.disconnected || false
        }));
    }

    /**
   * Handle host disconnection
   * @param {Object} game - Game instance
   * @param {Object} io - Socket.IO instance
   */
    handleHostDisconnect(game, io) {
        this.logger.info(`Host disconnected from game ${game.pin}`);

        // End any active question
        game.endQuestion();

        // Save results if game was in progress
        if (game.gameState === 'question' || game.gameState === 'finished') {
            game.endTime = new Date().toISOString();
            game.saveResults();
        }

        // Notify all players that game ended
        io.to(`game-${game.pin}`).emit('game-ended', {
            reason: 'Host disconnected'
        });

        this.releaseGamePlayers(game);

        // Clean up game resources
        game.cleanup();
    }

    /**
     * Drop every server-side reference to a game's players: the pending roster
     * broadcast, each player's disconnect grace timer, and their entries in the
     * global registry. Must run on every path that tears a game down, or the
     * timers keep firing and the registry grows for the life of the process.
     * @param {Object} game - Game instance
     */
    releaseGamePlayers(game) {
        this.clearPendingPlayerListBroadcast(game.pin);

        for (const player of game.players.values()) {
            if (player.sessionToken && this.disconnectTimers.has(player.sessionToken)) {
                clearTimeout(this.disconnectTimers.get(player.sessionToken));
                this.disconnectTimers.delete(player.sessionToken);
            }
        }

        for (const playerId of game.players.keys()) {
            this.players.delete(playerId);
        }
    }

    /**
     * Handle player name change while in lobby
     * @param {string} socketId - Socket ID of the player
     * @param {string} newName - New player name
     * @param {Object} game - Game instance
     * @param {Object} socket - Socket instance
     * @param {Object} io - Socket.IO instance
     * @returns {Object} Result object with success status
     */
    handlePlayerNameChange(socketId, newName, game, socket, io) {
        // Validate input
        if (!newName || typeof newName !== 'string') {
            return { success: false, error: 'Name is required', messageKey: 'error_name_required' };
        }

        const trimmedName = newName.trim();

        // Validate name length
        if (trimmedName.length === 0 || trimmedName.length > this.config.LIMITS.MAX_PLAYER_NAME_LENGTH) {
            return {
                success: false,
                error: `Name must be 1-${this.config.LIMITS.MAX_PLAYER_NAME_LENGTH} characters`,
                messageKey: 'error_name_length'
            };
        }

        // Validate name content - allow alphanumeric, spaces, and common special chars
        if (!/^[\p{L}\p{N}\s\-_'.!?]+$/u.test(trimmedName)) {
            return { success: false, error: 'Name contains invalid characters', messageKey: 'error_name_invalid_chars' };
        }

        // Check if game exists
        if (!game) {
            return { success: false, error: 'Game not found', messageKey: 'error_game_not_found' };
        }

        // Check if game is still in lobby
        if (game.gameState !== 'lobby') {
            return { success: false, error: 'Cannot change name after game has started', messageKey: 'error_name_change_started' };
        }

        // Get current player data from registry
        const playerData = this.players.get(socketId);
        if (!playerData) {
            return { success: false, error: 'Player not found', messageKey: 'error_player_not_found' };
        }

        const oldName = playerData.name;

        // Check if name is the same
        if (oldName === trimmedName) {
            return { success: true, oldName, newName: trimmedName };
        }

        // Check for duplicate names in the same game, removed players included
        const duplicatePlayer = [...game.players.values(), ...game.removedPlayers].find(
            p => p.name.toLowerCase() === trimmedName.toLowerCase() && p.id !== socketId
        );
        if (duplicatePlayer) {
            return { success: false, error: 'Name is already taken', messageKey: 'error_name_already_taken' };
        }

        // Update player name in game's players Map
        const gamePlayer = game.players.get(socketId);
        if (gamePlayer) {
            gamePlayer.name = trimmedName;
        }

        // Update in global player registry
        playerData.name = trimmedName;

        // Emit success to the player who changed their name
        socket.emit('name-changed', {
            success: true,
            oldName: oldName,
            newName: trimmedName
        });

        // Broadcast updated player list to all players in the game
        this._broadcastPlayerList(playerData.gamePin, game, io);

        this.logger.info(`Player changed name from "${oldName}" to "${trimmedName}" in game ${playerData.gamePin}`);

        return { success: true, oldName, newName: trimmedName };
    }

    /**
     * Migrate players from an old game (pending-migration) to a new game.
     * Moves connected players, assigns fresh scores and session tokens.
     * @param {Object} oldGame - Old game instance (pending-migration)
     * @param {Object} newGame - New game instance
     * @param {Object} io - Socket.IO instance
     * @returns {number} Number of players migrated
     */
    migratePlayersToGame(oldGame, newGame, io) {
        let migratedCount = 0;
        const newPlayers = [];

        for (const [playerId, player] of oldGame.players) {
            // Skip disconnected players
            if (player.disconnected) continue;

            // Get the actual socket — skip if not available
            const socket = io.sockets.sockets.get(playerId);
            if (!socket) continue;

            // Leave old room, join new room
            socket.leave(`game-${oldGame.pin}`);
            socket.join(`game-${newGame.pin}`);

            // Add player to new game (fresh score)
            const addResult = newGame.addPlayer(playerId, player.name);
            if (!addResult.success) {
                this.logger.warn(`Failed to migrate player ${player.name}: ${addResult.error}`);
                continue;
            }

            // Generate new session token
            const sessionToken = crypto.randomUUID();
            const newPlayer = newGame.players.get(playerId);
            if (newPlayer) {
                newPlayer.sessionToken = sessionToken;
                // Preserve deviceId from old player
                if (player.deviceId) {
                    newPlayer.deviceId = player.deviceId;
                }
            }

            // Update player tracking map
            this.players.set(playerId, { gamePin: newGame.pin, name: player.name });

            // Collect for player list
            newPlayers.push({ id: playerId, name: player.name });

            // Find hostSessionId for the new game
            const session = this.getSessionByHostSocket(newGame.hostId);
            const hostSessionId = session ? session.hostSessionId : null;

            // Notify the player
            socket.emit('player-joined', {
                gamePin: newGame.pin,
                playerName: player.name,
                players: newPlayers,
                sessionToken,
                hostSessionId
            });

            // Clears a mute-all left over from the old game (see handlePlayerJoin)
            socket.emit('players-muted', { muted: !!newGame.playersMuted });

            migratedCount++;
        }

        // The host emptied its list on game-created, and each player-joined above
        // carried only the players moved so far.
        this._broadcastPlayerList(newGame.pin, newGame, io);

        // Clear any pending roster broadcast + disconnect grace timers from old game
        this.clearPendingPlayerListBroadcast(oldGame.pin);
        for (const [playerId, player] of oldGame.players) {
            if (player.sessionToken && this.disconnectTimers) {
                const timerId = this.disconnectTimers.get(player.sessionToken);
                if (timerId) {
                    clearTimeout(timerId);
                    this.disconnectTimers.delete(player.sessionToken);
                }
            }
        }

        this.logger.info(`Migrated ${migratedCount} players from game ${oldGame.pin} to ${newGame.pin}`);
        return migratedCount;
    }

    /**
     * Create or retrieve an existing host session.
     * If hostSessionId is provided (host reconnected/refreshed), looks up by ID first.
     * Otherwise falls back to socket ID lookup, then creates new.
     * @param {string} hostSocketId - Host's current socket ID
     * @param {string|null} hostSessionId - Optional existing session ID from client storage
     * @returns {Object} The host session object
     */
    createOrGetSession(hostSocketId, hostSessionId = null, hostSessionToken = null) {
        // Try by hostSessionId first (handles reconnect/refresh with new socket)
        if (hostSessionId) {
            const existing = this.hostSessions.get(hostSessionId);
            if (existing && (existing.hostSocketId === hostSocketId ||
                (hostSessionToken && existing.hostSessionToken === hostSessionToken))) {
                existing.hostSocketId = hostSocketId; // Update to new socket
                return existing;
            }
        }

        // Try by current socket ID
        const bySocket = this.getSessionByHostSocket(hostSocketId);
        if (bySocket) return bySocket;

        // Create new session
        const newId = crypto.randomUUID();
        const session = {
            hostSessionId: newId,
            hostSessionToken: crypto.randomUUID(),
            hostSocketId,
            currentGamePin: null,
            playerRegistry: new Map()
        };
        this.hostSessions.set(newId, session);
        this.logger.info(`Created host session ${newId} for host ${hostSocketId}`);
        return session;
    }

    /**
     * Find a host session by the host's socket ID.
     * @param {string} hostSocketId
     * @returns {Object|undefined}
     */
    getSessionByHostSocket(hostSocketId) {
        for (const session of this.hostSessions.values()) {
            if (session.hostSocketId === hostSocketId) return session;
        }
        return undefined;
    }

    /**
     * Register a device in a host session's playerRegistry.
     * If the device is already in a different session, removes it from the old one first.
     * @param {string} hostSessionId
     * @param {string} deviceId
     * @param {string} name - Player name
     * @param {string|null} socketId - Current socket ID (null if disconnected)
     */
    registerDevice(hostSessionId, deviceId, name, socketId) {
        // Remove from old session if switching hosts
        const oldSessionId = this.deviceToSession.get(deviceId);
        if (oldSessionId && oldSessionId !== hostSessionId) {
            const oldSession = this.hostSessions.get(oldSessionId);
            if (oldSession) {
                oldSession.playerRegistry.delete(deviceId);
                this.logger.debug(`Removed device ${deviceId} from old session ${oldSessionId}`);
            }
        }

        const session = this.hostSessions.get(hostSessionId);
        if (!session) return;

        session.playerRegistry.set(deviceId, { name, socketId });
        this.deviceToSession.set(deviceId, hostSessionId);
    }

    /**
     * Remove a device from its session's playerRegistry and the reverse lookup.
     * @param {string} deviceId
     */
    unregisterDevice(deviceId) {
        const hostSessionId = this.deviceToSession.get(deviceId);
        if (hostSessionId) {
            const session = this.hostSessions.get(hostSessionId);
            if (session) {
                session.playerRegistry.delete(deviceId);
            }
            this.deviceToSession.delete(deviceId);
        }
    }

    /**
     * Destroy a host session and clean up all device references.
     * @param {string} hostSessionId
     */
    destroySession(hostSessionId) {
        const session = this.hostSessions.get(hostSessionId);
        if (!session) return;

        // Clean up reverse lookup for all devices in this session
        for (const deviceId of session.playerRegistry.keys()) {
            this.deviceToSession.delete(deviceId);
        }

        // Clear any grace timer
        const timerId = this.sessionGraceTimers.get(hostSessionId);
        if (timerId) {
            clearTimeout(timerId);
            this.sessionGraceTimers.delete(hostSessionId);
        }

        this.hostSessions.delete(hostSessionId);
        this.logger.info(`Destroyed host session ${hostSessionId}`);
    }

    /**
     * Get count of disconnected (expected but not connected) players in a session.
     * @param {string} hostSessionId
     * @returns {number}
     */
    getDisconnectedCount(hostSessionId) {
        const session = this.hostSessions.get(hostSessionId);
        if (!session) return 0;
        let count = 0;
        for (const entry of session.playerRegistry.values()) {
            if (entry.socketId === null) count++;
        }
        return count;
    }

    /**
   * Get player data by socket ID
   * @param {string} socketId - Socket ID
   * @returns {Object|undefined} Player data or undefined
   */
    getPlayer(socketId) {
        return this.players.get(socketId);
    }

    /**
   * Get all players
   * @returns {Map} All players
   */
    getAllPlayers() {
        return this.players;
    }

    /**
   * Remove player from registry
   * @param {string} socketId - Socket ID
   */
    removePlayer(socketId) {
        this.players.delete(socketId);
    }

    /**
   * Get player count for a game
   * @param {Object} game - Game instance
   * @returns {number} Number of players
   */
    getPlayerCount(game) {
        return game.players.size;
    }

    /**
   * Get player list for a game
   * @param {Object} game - Game instance
   * @returns {Array} Array of player objects
   */
    getPlayerList(game) {
        return Array.from(game.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            score: p.score
        }));
    }
}

module.exports = { PlayerManagementService };
