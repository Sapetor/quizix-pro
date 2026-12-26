/**
 * Game lifecycle event handlers
 * Handles: host-join, start-game, rematch-game
 */

const { validateAndHandle } = require('../services/validation-schemas');

/**
 * Connection middleware that binds the signed-in user to a socket.
 *
 * The HTTP path does this per request (middleware/attach-user); sockets need
 * their own pass because a game is created over the socket and records
 * `hostUserId`, which is what lets that host read its own results from another
 * browser or after clearing site data. Same cookie reader, same verifier and
 * same user lookup as the HTTP path.
 *
 * It never rejects a connection: a missing, malformed, expired or
 * no-longer-valid cookie leaves `socket.data.user` null and the socket connects
 * as an anonymous host. Socket.IO re-runs it on every reconnection, so the
 * binding follows the new socket.
 */
function createSocketUserBinding({ sessionService, userService, logger }) {
    return function bindSocketUser(socket, next) {
        socket.data.user = null;
        try {
            const raw = sessionService.readCookieFromHeader(socket.handshake?.headers?.cookie);
            const session = raw ? sessionService.verifySession(raw) : null;
            const user = session ? userService.getUser(session.uid) : null;
            if (user) socket.data.user = user;
        } catch (err) {
            logger.warn('Socket user binding failed, continuing anonymously:', err.message);
        }
        next();
    };
}

function registerGameEvents(io, socket, options) {
    const { gameSessionService, playerManagementService, questionFlowService, checkRateLimit, logger } = options;

    socket.on('host-join', (data) => {
        if (!checkRateLimit(socket.id, 'host-join', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'host-join', data, logger);
            if (!validated) return;

            const { quiz } = validated;
            logger.debug(`host-join: "${quiz.title}" with ${quiz.questions.length} questions`);

            if (quiz.questions.length === 0) {
                socket.emit('error', { message: 'Quiz must have at least one question', messageKey: 'error_quiz_needs_questions' });
                return;
            }

            // Quick start's "Same Time for All": the schema strips a per-question
            // `time`, so the global value is applied to timeLimit here.
            if (quiz.sameTimeForAll && quiz.questionTime) {
                quiz.questions.forEach(q => { q.timeLimit = quiz.questionTime; });
            }

            // Check if host already has an existing game
            const existingGame = gameSessionService.findGameByHost(socket.id);
            if (existingGame) {
                existingGame.endQuestion();
                io.to(`game-${existingGame.pin}`).emit('game-ended', { reason: 'Host started new game', messageKey: 'error_host_new_game' });
                gameSessionService.deleteGame(existingGame.pin);
            }

            // Create new game
            const game = gameSessionService.createGame(socket.id, quiz);
            // Record the signed-in host (null when hosting anonymously). It is
            // written into the results file at game end and is the only access
            // path that survives changing browser or clearing site data.
            game.hostUserId = socket.data?.user?.id || null;

            // Create or reuse host session (pass hostSessionId from client for reconnect continuity)
            const session = playerManagementService.createOrGetSession(socket.id, validated.hostSessionId || null, validated.hostSessionToken || null);
            // The PIN this host session was running before this call. It is the
            // proof of ownership for a migration that started from a host disconnect.
            const previousSessionPin = session.currentGamePin;
            session.currentGamePin = game.pin;

            // Cancel any session grace timer (host returned and created new game)
            const graceTimerId = playerManagementService.sessionGraceTimers.get(session.hostSessionId);
            if (graceTimerId) {
                clearTimeout(graceTimerId);
                playerManagementService.sessionGraceTimers.delete(session.hostSessionId);
            }

            socket.join(`game-${game.pin}`);
            socket.emit('game-created', {
                pin: game.pin,
                gameId: game.id,
                title: quiz.title,
                hostSessionId: session.hostSessionId,
                hostSessionToken: session.hostSessionToken,
                hostToken: game.hostToken
            });

            // No payload: this reaches every connected socket, and GET
            // /api/active-games decides who may see PINs. Clients refetch it.
            socket.broadcast.emit('game-available');

            // Migrate players from previous game if applicable
            if (validated.previousPin) {
                const oldGame = gameSessionService.getGame(validated.previousPin);
                // A host that dropped never received a migration token, so a
                // disconnect-originated migration is authenticated by the host
                // session instead (createOrGetSession checked its token above).
                // Knowing the PIN alone must not move the players.
                const sessionValid = previousSessionPin === validated.previousPin;

                // Host back within the 30 s disconnect grace: do now what the grace
                // timer would do. Only when the old host socket is gone: a second
                // tab of the same browser sends the same credentials.
                if (oldGame && oldGame.hostDisconnected && sessionValid && oldGame.gameState !== 'pending-migration') {
                    gameSessionService.clearHostDisconnectTimer(oldGame.pin);
                    oldGame.migrationSource = 'disconnect';
                    gameSessionService.setPendingMigration(oldGame, io);
                    // Makes the clients stop the running question before player-joined
                    io.to(`game-${oldGame.pin}`).emit('host-preparing-new-game', { graceMs: 120000 });
                }

                if (oldGame && oldGame.gameState === 'pending-migration') {
                    const tokenValid = (oldGame.migrationSource === 'disconnect' && sessionValid)
                        || (validated.migrationToken && validated.migrationToken === oldGame.migrationToken);

                    if (tokenValid) {
                        const migratedCount = playerManagementService.migratePlayersToGame(oldGame, game, io);
                        gameSessionService.clearMigrationTimer(validated.previousPin);
                        gameSessionService.deleteGame(validated.previousPin);
                        logger.info(`Migrated ${migratedCount} players from ${validated.previousPin} to ${game.pin}`);
                    } else {
                        logger.warn(`Migration refused for game ${validated.previousPin}: sender is not its host`);
                    }
                }
            }

            // Auto-join waiting players from session room into the new game
            const sessionRoom = `session:${session.hostSessionId}`;
            const waitingSockets = io.sockets.adapter.rooms.get(sessionRoom);
            if (waitingSockets) {
                for (const sid of [...waitingSockets]) {
                    const waitingSocket = io.sockets.sockets.get(sid);
                    if (!waitingSocket) continue;

                    // Find device entry for this socket
                    let deviceId = null;
                    let playerName = null;
                    for (const [did, entry] of session.playerRegistry) {
                        if (entry.socketId === sid) {
                            deviceId = did;
                            playerName = entry.name;
                            break;
                        }
                    }
                    if (!deviceId || !playerName) continue;

                    waitingSocket.leave(sessionRoom);
                    playerManagementService.handlePlayerJoin(
                        sid, game.pin, playerName, game, waitingSocket, io, deviceId
                    );
                }
            }
        } catch (error) {
            logger.error('Error in host-join handler:', error);
            socket.emit('error', { message: 'Failed to create game', messageKey: 'error_failed_create_game' });
        }
    });

    socket.on('start-game', () => {
        if (!checkRateLimit(socket.id, 'start-game', 3, socket)) return;
        try {
            const game = gameSessionService.findGameByHost(socket.id);
            if (!game) {
                return;
            }

            gameSessionService.startGame(game, io);
        } catch (error) {
            logger.error('Error in start-game handler:', error);
            socket.emit('error', { message: 'Failed to start game', messageKey: 'error_failed_start_game' });
        }
    });

    // Handle stop-quiz - host ends the game early, shows final results
    socket.on('stop-quiz', () => {
        if (!checkRateLimit(socket.id, 'stop-quiz', 3, socket)) return;
        try {
            const game = gameSessionService.findGameByHost(socket.id);
            if (!game) return;
            if (game.gameState === 'finished') return;

            // If a question is actively running, end it first
            if (game.gameState === 'question') {
                game.endingQuestionEarly = false;
                if (game.earlyEndTimer) {
                    clearTimeout(game.earlyEndTimer);
                    game.earlyEndTimer = null;
                }

                game.endQuestion();

                const question = game.quiz.questions[game.currentQuestion];
                const correctAnswerData = questionFlowService.buildCorrectAnswerData(question);

                io.to(game.hostId).emit('question-timeout', correctAnswerData);
                io.to(game.hostId).emit('answer-statistics', game.getAnswerStatistics());
                questionFlowService.emitPlayerResults(game, io);
            }

            // Clear pending timers
            game.isAdvancing = false;
            if (game.advanceTimer) {
                clearTimeout(game.advanceTimer);
                game.advanceTimer = null;
            }
            if (game.leaderboardTimer) {
                clearTimeout(game.leaderboardTimer);
                game.leaderboardTimer = null;
            }

            gameSessionService.endGame(game, io);
            logger.info(`Game ${game.pin} stopped early by host`);
        } catch (error) {
            logger.error('Error in stop-quiz handler:', error);
            socket.emit('error', { message: 'Failed to stop quiz', messageKey: 'error_failed_stop_quiz' });
        }
    });

    // Handle rematch - reset game with same PIN, keep players, allow new joins
    socket.on('rematch-game', () => {
        if (!checkRateLimit(socket.id, 'rematch-game', 3, socket)) return;
        try {
            const game = gameSessionService.findGameByHost(socket.id);
            if (!game) {
                socket.emit('error', { message: 'Game not found', messageKey: 'error_game_not_found' });
                return;
            }

            // Only allow rematch if game has finished
            if (game.gameState !== 'finished') {
                socket.emit('error', { message: 'Can only rematch after game ends', messageKey: 'error_can_only_rematch' });
                return;
            }

            // Reset the game. createdAt restarts so cleanupStaleGames does not
            // age the rematch lobby from the first game's creation.
            game.reset();
            game.createdAt = Date.now();

            // A grace period that ran out after the game ended kept the player for
            // the final results. No timer is left to remove them from the lobby.
            for (const p of [...game.players.values()]) {
                if (p.disconnected && !playerManagementService.disconnectTimers.has(p.sessionToken)) {
                    game.removePlayer(p.id);
                }
            }

            // Get current player list for the lobby
            const playerList = Array.from(game.players.values()).map(p => ({
                id: p.id,
                name: p.name,
                disconnected: p.disconnected || false
            }));

            // Notify all clients in the game room that game has been reset
            io.to(`game-${game.pin}`).emit('game-reset', {
                pin: game.pin,
                title: game.quiz.title,
                players: playerList,
                questionCount: game.quiz.questions.length,
                hostSocketId: socket.id
            });

            // game.reset() cleared the host mute override; players keep their socket
            // connection across a rematch, so tell them explicitly rather than relying
            // on a rejoin to resync it.
            socket.to(`game-${game.pin}`).emit('players-muted', { muted: false });

            logger.info(`Game ${game.pin} reset for rematch by host`);
        } catch (error) {
            logger.error('Error in rematch-game handler:', error);
            socket.emit('error', { message: 'Failed to start rematch', messageKey: 'error_failed_rematch' });
        }
    });

    // Handle host starting a new game — transition current game to pending-migration
    socket.on('host-starting-new-game', () => {
        if (!checkRateLimit(socket.id, 'host-starting-new-game', 3, socket)) return;
        try {
            const game = gameSessionService.findGameByHost(socket.id);
            if (!game) return;

            // Transition to pending-migration
            const { pin, migrationToken } = gameSessionService.setPendingMigration(game, io);

            // Notify players only (socket.to excludes the sender/host)
            socket.to(`game-${pin}`).emit('host-preparing-new-game', { graceMs: 120000 });

            // Send migration token to host so they can include it in next host-join
            socket.emit('migration-token', { pin, migrationToken });

            // Remove host from old game room so they don't receive stale events
            socket.leave(`game-${pin}`);

            logger.info(`Host starting new game, game ${pin} in pending-migration`);
        } catch (error) {
            logger.error('Error in host-starting-new-game handler:', error);
        }
    });
}

module.exports = { registerGameEvents, createSocketUserBinding };
