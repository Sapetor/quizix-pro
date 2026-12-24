/**
 * Player management event handlers
 * Handles: player-join, player-change-name, leave-game, disconnect
 */

const { validateAndHandle } = require('../services/validation-schemas');

function registerPlayerEvents(io, socket, options) {
    const { gameSessionService, playerManagementService, questionFlowService, checkRateLimit, logger } = options;

    socket.on('player-join', (data) => {
        if (!checkRateLimit(socket.id, 'player-join', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'player-join', data, logger);
            if (!validated) return;

            const { pin, name, deviceId } = validated;
            const game = gameSessionService.getGame(pin);

            const result = playerManagementService.handlePlayerJoin(
                socket.id,
                pin,
                name,
                game,
                socket,
                io,
                deviceId,
                questionFlowService
            );

            if (!result.success) {
                socket.emit('error', { message: result.error, messageKey: result.messageKey || 'error_failed_join' });
            }
        } catch (error) {
            logger.error('Error in player-join handler:', error);
            socket.emit('error', { message: 'Failed to join game', messageKey: 'error_failed_join' });
        }
    });

    socket.on('player-change-name', (data) => {
        if (!checkRateLimit(socket.id, 'player-change-name', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'player-change-name', data, logger);
            if (!validated) return;

            const { newName } = validated;
            const playerData = playerManagementService.getPlayer(socket.id);

            if (!playerData) {
                socket.emit('error', { message: 'Player not found', messageKey: 'error_player_not_found' });
                return;
            }

            const game = gameSessionService.getGame(playerData.gamePin);

            const result = playerManagementService.handlePlayerNameChange(
                socket.id,
                newName,
                game,
                socket,
                io
            );

            if (!result.success) {
                socket.emit('error', { message: result.error, messageKey: result.messageKey || 'error_failed_change_name' });
            }
        } catch (error) {
            logger.error('Error in player-change-name handler:', error);
            socket.emit('error', { message: 'Failed to change name', messageKey: 'error_failed_change_name' });
        }
    });

    // Handle player rejoin via session token
    socket.on('player-rejoin', (data) => {
        if (!checkRateLimit(socket.id, 'player-rejoin', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'player-rejoin', data, logger);
            if (!validated) {
                // The client waits on rejoin-failed to fall back to a fresh join;
                // validateAndHandle's 'error' alone would leave it hanging.
                socket.emit('rejoin-failed', { message: 'Invalid request data' });
                return;
            }

            const { pin, sessionToken } = validated;
            const game = gameSessionService.getGame(pin);

            const result = playerManagementService.handlePlayerRejoin(
                socket.id,
                pin,
                sessionToken,
                game,
                socket,
                io,
                questionFlowService
            );

            if (!result.success) {
                socket.emit('rejoin-failed', { message: result.error, messageKey: result.messageKey });
            }
        } catch (error) {
            logger.error('Error in player-rejoin handler:', error);
            socket.emit('rejoin-failed', { message: 'Failed to rejoin game' });
        }
    });

    // Handle intentional leave (player clicks leave button)
    socket.on('leave-game', () => {
        try {
            const playerData = playerManagementService.getPlayer(socket.id);
            if (playerData) {
                const game = gameSessionService.getGame(playerData.gamePin);
                playerManagementService.handlePlayerDisconnect(socket.id, game, io, true);
                // Otherwise question-start and the like still reach this socket
                // and put the player back on the game screen
                socket.leave(`game-${playerData.gamePin}`);
                logger.info(`Player ${playerData.name} left game ${playerData.gamePin} intentionally`);
            }
        } catch (error) {
            logger.error('Error handling leave-game:', error);
        }
    });

    // Handle host reconnection after disconnect
    socket.on('host-rejoin', (data) => {
        if (!checkRateLimit(socket.id, 'host-rejoin', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'host-rejoin', data, logger);
            if (!validated) return;

            // hostDisconnected is not required: socket.io's reconnect opens the new
            // socket before the server sees the old one close. The token below is
            // the authentication. A game in pending-migration has ended its question
            // and will be deleted when the window closes; the host recovers it with
            // host-join and previousPin instead.
            const game = gameSessionService.getGame(validated.pin);
            if (!game || game.gameState === 'pending-migration') {
                socket.emit('error', { message: 'Game not found or not in reconnect state' });
                return;
            }

            // Authenticate the host via the secret reconnect token issued at game
            // creation — prevents any player who knows the PIN from hijacking the game.
            if (validated.token !== game.hostToken) {
                socket.emit('error', { message: 'Not authorized to rejoin as host', messageKey: 'error_not_authorized_host' });
                return;
            }

            // Restore host
            game.hostDisconnected = false;
            game.hostDisconnectedAt = null;
            const oldHostId = game.hostId;
            game.hostId = socket.id;
            gameSessionService.clearHostDisconnectTimer(game.pin);
            gameSessionService.updateHostId(oldHostId, socket.id, game.pin);

            // Update host session socket ID
            const session = playerManagementService.getSessionByHostSocket(oldHostId);
            if (session) {
                session.hostSocketId = socket.id;
            }

            socket.join(`game-${game.pin}`);

            // Notify players
            io.to(`game-${game.pin}`).emit('host-reconnected');

            // Send current game state back to host
            socket.emit('host-rejoin-success', {
                pin: game.pin,
                gameState: game.gameState,
                currentQuestion: game.currentQuestion,
                players: Array.from(game.players.values()).map(p => ({
                    id: p.id, name: p.name, score: p.score,
                    disconnected: p.disconnected || false
                })),
                leaderboard: game.leaderboard,
                quizTitle: game.quiz.title
            });

            // host-rejoin-success only switches screens. If a question is still
            // running, replay the standard question-start (+ current answer count)
            // to this socket so the existing client handlers rebuild the question,
            // the statistics block and the End Round control. The client's
            // startTimer() clears any previous interval, so replaying is safe.
            const currentQ = game.gameState === 'question'
                ? game.quiz?.questions?.[game.currentQuestion]
                : null;
            if (currentQ) {
                const timeLimit = currentQ.timeLimit || currentQ.time || 20;
                // questionEndsAt is the authoritative deadline (extend-time moves it)
                const endsAt = game.questionEndsAt || ((game.questionStartTime || Date.now()) + timeLimit * 1000);

                socket.emit('question-start', {
                    questionNumber: game.currentQuestion + 1,
                    totalQuestions: game.quiz.questions.length,
                    question: currentQ.question,
                    type: currentQ.type || 'multiple-choice',
                    image: currentQ.image || '',
                    video: currentQ.video || '',
                    timeLimit,
                    // Host always sees the canonical (unshuffled) option order
                    options: currentQ.options,
                    remainingTimeMs: Math.max(0, endsAt - Date.now())
                });

                const activePlayers = Array.from(game.players.values()).filter(p => !p.disconnected);
                socket.emit('answer-count-update', {
                    answeredPlayers: activePlayers.filter(p => p.answers && p.answers[game.currentQuestion]).length,
                    connectedPlayers: activePlayers.length,
                    totalPlayers: game.players.size
                });
            } else if (game.gameState === 'revealing') {
                // The reveal's show-next-button went to the dead socket. In
                // manual-advancement mode (the default) nothing else ever re-sends it,
                // so the game cannot proceed and players sit on the reveal.
                const revealedQ = game.quiz?.questions?.[game.currentQuestion];
                if (revealedQ) {
                    socket.emit('question-timeout', questionFlowService.buildCorrectAnswerData(revealedQ));
                    socket.emit('answer-statistics', game.getAnswerStatistics());
                }

                // isAdvancing is still true while the reveal dwell runs; that pending
                // timer emits show-next-button to the new hostId on its own. Only
                // re-send it once the dwell has already passed.
                if (game.manualAdvancement && !game.isAdvancing) {
                    const total = game.quiz?.questions?.length || 0;
                    socket.emit('show-next-button', {
                        isLastQuestion: (game.currentQuestion + 1) >= total
                    });
                }
            } else if (game.gameState === 'finished' && game.leaderboard) {
                // host-rejoin-success moves the host to the game screen; the final
                // results went to the dead socket, so send them again.
                socket.emit('game-end', { finalLeaderboard: game.leaderboard });
            }

            logger.info(`Host reconnected to game ${game.pin}`);
        } catch (error) {
            logger.error('Error in host-rejoin handler:', error);
            socket.emit('error', { message: 'Failed to rejoin as host' });
        }
    });

    // Handle session check from returning device
    socket.on('session-check', (data) => {
        if (!checkRateLimit(socket.id, 'session-check', 3, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'session-check', data, logger);
            if (!validated) return;

            const { deviceId, hostSessionId } = validated;
            const session = playerManagementService.hostSessions.get(hostSessionId);

            if (!session || !session.playerRegistry.has(deviceId)) {
                socket.emit('session-invalid');
                return;
            }

            const entry = session.playerRegistry.get(deviceId);
            entry.socketId = socket.id;

            if (session.currentGamePin) {
                // Active game exists — auto-join the player
                const game = gameSessionService.getGame(session.currentGamePin);
                if (game && (game.gameState === 'lobby' || game.gameState === 'revealing' || game.gameState === 'question')) {
                    const result = playerManagementService.handlePlayerJoin(
                        socket.id, session.currentGamePin, entry.name, game, socket, io, deviceId, questionFlowService
                    );
                    if (!result.success) {
                        socket.join(`session:${hostSessionId}`);
                        socket.emit('session-waiting', { hostSessionId });
                    }
                } else {
                    socket.join(`session:${hostSessionId}`);
                    socket.emit('session-waiting', { hostSessionId });
                }
            } else {
                // No active game — waiting room
                socket.join(`session:${hostSessionId}`);
                socket.emit('session-waiting', { hostSessionId });
            }
        } catch (error) {
            logger.error('Error in session-check handler:', error);
            socket.emit('session-invalid');
        }
    });

    // Handle player leaving session voluntarily
    socket.on('leave-session', (data) => {
        if (!checkRateLimit(socket.id, 'leave-session', 5, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'leave-session', data, logger);
            if (!validated) return;

            const { deviceId, hostSessionId } = validated;
            playerManagementService.unregisterDevice(deviceId);
            socket.leave(`session:${hostSessionId}`);
            logger.info(`Device ${deviceId} left session ${hostSessionId}`);
        } catch (error) {
            logger.error('Error in leave-session handler:', error);
        }
    });

    // Handle host releasing all session players
    socket.on('release-session', (data) => {
        if (!checkRateLimit(socket.id, 'release-session', 3, socket)) return;
        try {
            const validated = validateAndHandle(socket, 'release-session', data, logger);
            if (!validated) return;

            const { hostSessionId } = validated;
            const session = playerManagementService.hostSessions.get(hostSessionId);

            if (!session || session.hostSocketId !== socket.id) {
                socket.emit('error', { message: 'Not authorized to release this session' });
                return;
            }

            // Make all sockets leave the session room before destroying
            const roomName = `session:${hostSessionId}`;
            const socketsInRoom = io.sockets.adapter.rooms.get(roomName);
            if (socketsInRoom) {
                for (const sid of [...socketsInRoom]) {
                    const s = io.sockets.sockets.get(sid);
                    if (s) {
                        s.emit('session-released');
                        s.leave(roomName);
                    }
                }
            }

            playerManagementService.destroySession(hostSessionId);
            logger.info(`Host released all players from session ${hostSessionId}`);
        } catch (error) {
            logger.error('Error in release-session handler:', error);
        }
    });

    // Handle timer resync request from player (e.g., after phone unlock)
    socket.on('request-time-sync', () => {
        if (!checkRateLimit(socket.id, 'request-time-sync', 3, socket)) return;
        try {
            const playerData = playerManagementService.getPlayer(socket.id);
            if (!playerData) return;

            const game = gameSessionService.getGame(playerData.gamePin);
            if (!game || game.gameState !== 'question') return;

            const question = game.quiz.questions[game.currentQuestion];
            const timeLimit = question.timeLimit || question.time || 20;
            // questionEndsAt is the authoritative deadline (extend-time moves it)
            const endsAt = game.questionEndsAt || ((game.questionStartTime || Date.now()) + timeLimit * 1000);
            const remainingMs = Math.max(0, endsAt - Date.now());

            socket.emit('time-sync', { remainingMs });
        } catch (error) {
            logger.error('Error in request-time-sync:', error);
        }
    });

    // A host session whose host socket closed: with captured devices keep it for
    // 2 minutes so the host can come back (host-join cancels the timer), without
    // them destroy it. A returning host gets a fresh session from host-join.
    function releaseHostSession(session) {
        if (!session) return;
        if (session.playerRegistry.size === 0) {
            playerManagementService.destroySession(session.hostSessionId);
            return;
        }
        session.currentGamePin = null;
        const sessionId = session.hostSessionId;
        const timerId = setTimeout(() => {
            playerManagementService.sessionGraceTimers.delete(sessionId);
            const roomName = `session:${sessionId}`;
            const socketsInRoom = io.sockets.adapter.rooms.get(roomName);
            if (socketsInRoom) {
                for (const sid of [...socketsInRoom]) {
                    const s = io.sockets.sockets.get(sid);
                    if (s) {
                        s.emit('session-released');
                        s.leave(roomName);
                    }
                }
            }
            playerManagementService.destroySession(sessionId);
            logger.info(`Session ${sessionId} destroyed after host disconnect grace period`);
        }, 2 * 60 * 1000);
        playerManagementService.sessionGraceTimers.set(sessionId, timerId);
    }

    socket.on('disconnect', () => {
        try {
            // Handle player disconnect (non-intentional — grace period for active games)
            const playerData = playerManagementService.getPlayer(socket.id);
            if (playerData) {
                const game = gameSessionService.getGame(playerData.gamePin);
                playerManagementService.handlePlayerDisconnect(socket.id, game, io, false);
            }

            // Handle host disconnect
            const hostedGame = gameSessionService.findGameByHost(socket.id);
            if (hostedGame) {
                // Grace period for host: 30s before killing the game (only during active games)
                if (hostedGame.gameState !== 'lobby') {
                    hostedGame.hostDisconnectedAt = Date.now();
                    hostedGame.hostDisconnected = true;

                    // Notify players that host is temporarily disconnected
                    io.to(`game-${hostedGame.pin}`).emit('host-disconnected', {
                        graceMs: 30000
                    });

                    const timerId = setTimeout(() => {
                        gameSessionService.clearHostDisconnectTimer(hostedGame.pin);
                        // Only act if host hasn't reconnected
                        if (hostedGame.hostDisconnected) {
                            // Instead of deleting, transition to pending-migration
                            // so players can be migrated if host creates a new game
                            hostedGame.migrationSource = 'disconnect';
                            // Nothing else tears this game down: without the expiry
                            // callback the players' grace timers, their global-registry
                            // entries and the host session all leak for the life of
                            // the process (getSessionByHostSocket is a linear scan run
                            // twice per join, so joins get slower with every leak).
                            gameSessionService.setPendingMigration(hostedGame, io, (expiredGame) => {
                                playerManagementService.releaseGamePlayers(expiredGame);
                                const hostSession = playerManagementService.getSessionByHostSocket(socket.id);
                                if (hostSession) {
                                    playerManagementService.destroySession(hostSession.hostSessionId);
                                }
                            });

                            // Notify players that host is preparing a new game
                            io.to(`game-${hostedGame.pin}`).emit('host-preparing-new-game', { graceMs: 120000 });

                            logger.info(`Game ${hostedGame.pin} transitioned to pending-migration after host disconnect`);
                        }
                    }, 30000);
                    gameSessionService.setHostDisconnectTimer(hostedGame.pin, timerId);

                    logger.info(`Host disconnected from game ${hostedGame.pin} — 30s grace period started`);
                } else {
                    // In lobby: release the host session (grace timer when it has
                    // captured devices) and delete the game.
                    releaseHostSession(playerManagementService.getSessionByHostSocket(socket.id));

                    // Still clean up the game immediately
                    playerManagementService.handleHostDisconnect(hostedGame, io);
                    gameSessionService.deleteGame(hostedGame.pin);
                }
            } else {
                // host-starting-new-game cleared the game's hostId, so a host that
                // went back to the menu hosts no game but still owns its session.
                // host-join, host-rejoin and createOrGetSession move hostSocketId to
                // a new socket, so this only matches a session nobody took over.
                releaseHostSession(playerManagementService.getSessionByHostSocket(socket.id));
            }

            // Clean up orphaned games
            gameSessionService.cleanupOrphanedGames(io);
        } catch (error) {
            logger.error('Error in disconnect handler:', error);
        }
    });
}

module.exports = { registerPlayerEvents };
