/**
 * Unit tests for socket/game-events.js
 *
 * Exercises the game-lifecycle handlers (host-join, start-game, stop-quiz,
 * rematch-game, host-starting-new-game) through the fake socket/io. Validation
 * is REAL (validateAndHandle -> zod schemas); the game/player/question services
 * are jest mocks.
 *
 * The host-leave-game handler was removed: no client emitted it, and the
 * teardown it ran (handleHostDisconnect -> releaseGamePlayers, then deleteGame)
 * now runs on the live host-disconnect path. That teardown is asserted by
 * socket-player-events.test.js, 'cleans up immediately when the host
 * disconnects from the lobby'.
 */

const { registerGameEvents } = require('../../socket/game-events');
const { createFakeSocket, createFakeIo, createOptions } = require('./helpers/socket-fakes');

const validQuestion = { type: 'multiple-choice', question: 'Q1', options: ['a', 'b'], correctIndex: 0 };
const validQuiz = { title: 'My Quiz', questions: [validQuestion] };

function setup(overrides = {}) {
    const socket = createFakeSocket('host-sock');
    const io = createFakeIo();
    const options = createOptions(overrides);
    registerGameEvents(io, socket, options);
    return { socket, io, options, h: socket.handlers };
}

function findEmit(list, event) {
    return list.find(e => e.event === event);
}

describe('game-events: host-join', () => {
    function newGame() {
        return { pin: '123456', id: 'game-1', hostToken: 'ht', createdAt: 111, endQuestion: jest.fn() };
    }

    it('creates a game and notifies host + broadcasts availability on valid payload', () => {
        const game = newGame();
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        options.gameSessionService.createGame.mockReturnValue(game);
        options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: null });

        h['host-join']({ quiz: validQuiz });

        expect(options.gameSessionService.createGame).toHaveBeenCalledWith('host-sock', expect.objectContaining({ title: 'My Quiz' }));
        const created = findEmit(socket.emits, 'game-created');
        expect(created).toBeTruthy();
        expect(created.data).toMatchObject({ pin: '123456', gameId: 'game-1', hostToken: 'ht', hostSessionId: 'hs' });
        expect(findEmit(socket.broadcastEmits, 'game-available')).toBeTruthy();
        expect(socket.joinedRooms).toContain('game-123456');
    });

    // GET /api/active-games returns PINs only to signed-in users and direct LAN
    // clients; this broadcast reaches every connected socket.
    it('announces a new game without its PIN or title', () => {
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        options.gameSessionService.createGame.mockReturnValue(newGame());
        options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: null });

        h['host-join']({ quiz: validQuiz });

        expect(socket.broadcastEmits).toEqual([{ event: 'game-available', data: undefined }]);
    });

    it('rejects an invalid payload via validateAndHandle without creating a game', () => {
        const { socket, options, h } = setup();
        h['host-join']({ quiz: { title: '', questions: [] } });

        expect(options.gameSessionService.createGame).not.toHaveBeenCalled();
        expect(findEmit(socket.emits, 'error')).toBeTruthy();
    });

    it('does nothing when rate limited', () => {
        const { socket, options, h } = setup({ checkRateLimit: jest.fn(() => false) });
        h['host-join']({ quiz: validQuiz });

        expect(options.gameSessionService.createGame).not.toHaveBeenCalled();
        expect(socket.emits).toHaveLength(0);
    });

    it('ends and deletes an existing hosted game before creating the new one', () => {
        const existing = { pin: '999999', endQuestion: jest.fn() };
        const game = newGame();
        const { io, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(existing);
        options.gameSessionService.createGame.mockReturnValue(game);
        options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: null });

        h['host-join']({ quiz: validQuiz });

        expect(existing.endQuestion).toHaveBeenCalled();
        expect(findEmit(io.toEmits, 'game-ended')).toBeTruthy();
        expect(options.gameSessionService.deleteGame).toHaveBeenCalledWith('999999');
    });

    it('cancels a pending session grace timer for the returning host', () => {
        const game = newGame();
        const { options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        options.gameSessionService.createGame.mockReturnValue(game);
        options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: null });
        options.playerManagementService.sessionGraceTimers.set('hs', 4242);

        h['host-join']({ quiz: validQuiz });

        expect(options.playerManagementService.sessionGraceTimers.has('hs')).toBe(false);
    });

    it('emits an error and does not throw when createGame throws', () => {
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        options.gameSessionService.createGame.mockImplementation(() => { throw new Error('boom'); });

        h['host-join']({ quiz: validQuiz });

        const err = findEmit(socket.emits, 'error');
        expect(err.data.messageKey).toBe('error_failed_create_game');
        expect(options.logger.error).toHaveBeenCalled();
    });

    // A game that entered pending-migration through a host disconnect has no
    // migration token in the host's hands, so the sender is authenticated by
    // its host session instead: the session must still point at the old PIN.
    describe('migration of players from previousPin', () => {
        const MIGRATION_TOKEN = '11111111-1111-4111-8111-111111111111';

        function arrange({ migrationSource, sessionPin }) {
            const game = newGame();
            const oldGame = { pin: '654321', gameState: 'pending-migration', migrationSource, migrationToken: MIGRATION_TOKEN };
            const ctx = setup();
            ctx.options.gameSessionService.findGameByHost.mockReturnValue(null);
            ctx.options.gameSessionService.createGame.mockReturnValue(game);
            ctx.options.gameSessionService.getGame.mockReturnValue(oldGame);
            ctx.options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: sessionPin });
            return { ...ctx, game, oldGame };
        }

        it('does not migrate after a host disconnect when the sender is not the old game\'s host session', () => {
            const { options, h } = arrange({ migrationSource: 'disconnect', sessionPin: null });

            h['host-join']({ quiz: validQuiz, previousPin: '654321' });

            expect(options.gameSessionService.createGame).toHaveBeenCalled();
            expect(options.playerManagementService.migratePlayersToGame).not.toHaveBeenCalled();
            expect(options.gameSessionService.clearMigrationTimer).not.toHaveBeenCalled();
            expect(options.gameSessionService.deleteGame).not.toHaveBeenCalledWith('654321');
        });

        it('migrates after a host disconnect when the host session still points at the old game', () => {
            const { io, options, h, game, oldGame } = arrange({ migrationSource: 'disconnect', sessionPin: '654321' });

            h['host-join']({ quiz: validQuiz, previousPin: '654321' });

            expect(options.playerManagementService.migratePlayersToGame).toHaveBeenCalledWith(oldGame, game, io);
            expect(options.gameSessionService.clearMigrationTimer).toHaveBeenCalledWith('654321');
            expect(options.gameSessionService.deleteGame).toHaveBeenCalledWith('654321');
        });

        it('still migrates on a matching migration token when the host started the new game', () => {
            const { io, options, h, game, oldGame } = arrange({ migrationSource: undefined, sessionPin: null });

            h['host-join']({ quiz: validQuiz, previousPin: '654321', migrationToken: MIGRATION_TOKEN });

            expect(options.playerManagementService.migratePlayersToGame).toHaveBeenCalledWith(oldGame, game, io);
            expect(options.gameSessionService.deleteGame).toHaveBeenCalledWith('654321');
        });

        it('does not migrate on a wrong migration token', () => {
            const { options, h } = arrange({ migrationSource: undefined, sessionPin: '654321' });

            h['host-join']({ quiz: validQuiz, previousPin: '654321', migrationToken: '22222222-2222-4222-8222-222222222222' });

            expect(options.playerManagementService.migratePlayersToGame).not.toHaveBeenCalled();
            expect(options.gameSessionService.deleteGame).not.toHaveBeenCalledWith('654321');
        });
    });

    // The host-join schema keeps sameTimeForAll and questionTime but drops a
    // per-question `time`, so the quick-start global time must be applied here.
    describe('Same Time for All', () => {
        function hostJoin(quizExtra) {
            const { options, h } = setup();
            options.gameSessionService.findGameByHost.mockReturnValue(null);
            options.gameSessionService.createGame.mockReturnValue(newGame());
            options.playerManagementService.createOrGetSession.mockReturnValue({ hostSessionId: 'hs', currentGamePin: null });
            h['host-join']({
                quiz: {
                    title: 'My Quiz',
                    questions: [{ ...validQuestion, timeLimit: 30 }, { ...validQuestion, time: 60 }],
                    ...quizExtra
                }
            });
            const quiz = options.gameSessionService.createGame.mock.calls[0][1];
            return quiz.questions.map(q => q.timeLimit);
        }

        it('sets every question to questionTime when sameTimeForAll is on', () => {
            expect(hostJoin({ sameTimeForAll: true, questionTime: 45 })).toEqual([45, 45]);
        });

        it('keeps the per-question limits when sameTimeForAll is off', () => {
            expect(hostJoin({ sameTimeForAll: false, questionTime: 45 })).toEqual([30, 20]);
        });
    });
});

describe('game-events: start-game', () => {
    it('starts the hosted game', () => {
        const game = { pin: '123456' };
        const { io, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);

        h['start-game']();

        expect(options.gameSessionService.startGame).toHaveBeenCalledWith(game, io);
    });

    it('does nothing when the host owns no game', () => {
        const { options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);

        h['start-game']();

        expect(options.gameSessionService.startGame).not.toHaveBeenCalled();
    });

    it('emits an error when startGame throws', () => {
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue({ pin: '1' });
        options.gameSessionService.startGame.mockImplementation(() => { throw new Error('x'); });

        h['start-game']();

        expect(findEmit(socket.emits, 'error').data.messageKey).toBe('error_failed_start_game');
    });
});

describe('game-events: stop-quiz', () => {
    it('ends an active question then ends the game', () => {
        const game = {
            pin: '123456', gameState: 'question', hostId: 'host-sock', currentQuestion: 0,
            quiz: { questions: [validQuestion] },
            endQuestion: jest.fn(), getAnswerStatistics: jest.fn(() => ({})),
            earlyEndTimer: null, advanceTimer: null, leaderboardTimer: null
        };
        const { io, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);

        h['stop-quiz']();

        expect(game.endQuestion).toHaveBeenCalled();
        expect(findEmit(io.toEmits, 'question-timeout')).toBeTruthy();
        expect(options.questionFlowService.emitPlayerResults).toHaveBeenCalledWith(game, io);
        expect(options.gameSessionService.endGame).toHaveBeenCalledWith(game, io);
    });

    it('returns early when the game is already finished', () => {
        const game = { pin: '1', gameState: 'finished' };
        const { options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);

        h['stop-quiz']();

        expect(options.gameSessionService.endGame).not.toHaveBeenCalled();
    });

    it('does nothing when no game is hosted', () => {
        const { options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        h['stop-quiz']();
        expect(options.gameSessionService.endGame).not.toHaveBeenCalled();
    });
});

describe('game-events: host-leave-game', () => {
    it('is no longer registered', () => {
        const { h } = setup();
        expect(h['host-leave-game']).toBeUndefined();
    });
});

describe('game-events: rematch-game', () => {
    it('resets a finished game and emits game-reset to the room', () => {
        const game = {
            pin: '123456', gameState: 'finished', reset: jest.fn(),
            players: new Map([['p1', { id: 'p1', name: 'Al' }]]),
            quiz: { title: 'My Quiz', questions: [validQuestion] }
        };
        const { io, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);

        game.createdAt = Date.now() - (3 * 60 * 60 * 1000);
        h['rematch-game']();

        expect(game.reset).toHaveBeenCalled();
        // cleanupStaleGames ages a game from createdAt until its first question,
        // so a rematch lobby of a long session must not count as hours old.
        expect(Date.now() - game.createdAt).toBeLessThan(60 * 1000);
        const reset = findEmit(io.toEmits, 'game-reset');
        expect(reset.room).toBe('game-123456');
        expect(reset.data.players).toEqual([{ id: 'p1', name: 'Al', disconnected: false }]);
    });

    it('errors when no game is found', () => {
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        h['rematch-game']();
        expect(findEmit(socket.emits, 'error').data.messageKey).toBe('error_game_not_found');
    });

    it('errors when the game has not finished', () => {
        const game = { pin: '1', gameState: 'question', reset: jest.fn() };
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);
        h['rematch-game']();
        expect(findEmit(socket.emits, 'error').data.messageKey).toBe('error_can_only_rematch');
        expect(game.reset).not.toHaveBeenCalled();
    });
});

describe('game-events: host-starting-new-game', () => {
    it('transitions to pending-migration, notifies players, tokens the host, and leaves the room', () => {
        const game = { pin: '123456' };
        const { socket, options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(game);
        options.gameSessionService.setPendingMigration.mockReturnValue({ pin: '123456', migrationToken: 'mtok' });

        h['host-starting-new-game']();

        expect(options.gameSessionService.setPendingMigration).toHaveBeenCalled();
        const notify = findEmit(socket.toEmits, 'host-preparing-new-game');
        expect(notify.room).toBe('game-123456');
        const token = findEmit(socket.emits, 'migration-token');
        expect(token.data).toEqual({ pin: '123456', migrationToken: 'mtok' });
        expect(socket.leftRooms).toContain('game-123456');
    });

    it('does nothing when no game is hosted', () => {
        const { options, h } = setup();
        options.gameSessionService.findGameByHost.mockReturnValue(null);
        h['host-starting-new-game']();
        expect(options.gameSessionService.setPendingMigration).not.toHaveBeenCalled();
    });
});
