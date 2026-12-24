/**
 * Players following their host into a new game.
 *
 * Real GameSessionService, PlayerManagementService, QuestionFlowService, Game and
 * socket handlers; fake sockets and io, rate limiting stubbed to allow, fake timers.
 */

jest.mock('../../services/atomic-write', () => ({
    atomicWriteFile: jest.fn().mockResolvedValue(undefined)
}));

const { GameSessionService } = require('../../services/game-session-service');
const { PlayerManagementService } = require('../../services/player-management-service');
const { QuestionFlowService } = require('../../services/question-flow-service');
const { registerPlayerEvents } = require('../../socket/player-events');
const { registerGameEvents } = require('../../socket/game-events');
const { registerGameplayEvents } = require('../../socket/gameplay-events');
const { createFakeSocket, createFakeIo, createFakeLogger } = require('./helpers/socket-fakes');

const CONFIG = {
    TIMING: { DEFAULT_QUESTION_TIME: 20, LEADERBOARD_DISPLAY_TIME: 3000, GAME_START_DELAY: 3000, AUTO_ADVANCE_DELAY: 3000 },
    SCORING: {
        BASE_POINTS: 100, MAX_BONUS_TIME: 10000, TIME_BONUS_DIVISOR: 10,
        DIFFICULTY_MULTIPLIERS: { easy: 1, medium: 2, hard: 3 }, DEFAULT_NUMERIC_TOLERANCE: 0.1
    },
    LIMITS: { MAX_PLAYER_NAME_LENGTH: 20 }
};

const question = (text) => ({ type: 'multiple-choice', question: text, options: ['A', 'B', 'C', 'D'], correctAnswer: 1, timeLimit: 20 });
const QUIZ = { title: 'T', manualAdvancement: false, questions: [question('Q1'), question('Q2')] };

let gameSessionService, playerManagementService, io, connect;

beforeEach(() => {
    jest.useFakeTimers();
    const logger = createFakeLogger();
    io = createFakeIo();
    gameSessionService = new GameSessionService(logger, CONFIG);
    playerManagementService = new PlayerManagementService(logger, CONFIG);
    const options = {
        gameSessionService,
        playerManagementService,
        questionFlowService: new QuestionFlowService(logger, gameSessionService),
        checkRateLimit: () => true,
        logger
    };
    connect = (id) => {
        const socket = createFakeSocket(id);
        registerPlayerEvents(io, socket, options);
        registerGameEvents(io, socket, options);
        registerGameplayEvents(io, socket, options);
        io.sockets.sockets.set(id, socket);
        return socket;
    };
});

afterEach(() => {
    clearInterval(gameSessionService.cleanupInterval);
    jest.clearAllTimers();
    jest.useRealTimers();
});

const last = (socket, event) => socket.emits.filter(e => e.event === event).pop()?.data;
const roomEmits = (pin, event) => io.toEmits.filter(e => e.room === `game-${pin}` && e.event === event).map(e => e.data);

/** Host 'host-a' with players p1 (Ana) and p2 (Bo), first question running. */
function startedGame() {
    const host = connect('host-a');
    host.handlers['host-join']({ quiz: QUIZ });
    const created = last(host, 'game-created');
    const p1 = connect('p1');
    const p2 = connect('p2');
    p1.handlers['player-join']({ pin: created.pin, name: 'Ana', deviceId: '00000000-0000-4000-8000-000000000001' });
    p2.handlers['player-join']({ pin: created.pin, name: 'Bo', deviceId: '00000000-0000-4000-8000-000000000002' });
    host.handlers['start-game']();
    jest.advanceTimersByTime(3000);
    const game = gameSessionService.getGame(created.pin);
    expect(game.gameState).toBe('question');
    return { host, p1, p2, game, ...created };
}

describe('migration through host-starting-new-game', () => {
    function migrate(mutedBefore = false) {
        const ctx = startedGame();
        if (mutedBefore) ctx.host.handlers['set-players-muted']({ muted: true });
        ctx.host.handlers['host-starting-new-game']();
        const { migrationToken } = last(ctx.host, 'migration-token');
        ctx.p1.emits.length = 0;
        ctx.host.handlers['host-join']({ quiz: QUIZ, previousPin: ctx.pin, migrationToken });
        return { ...ctx, newPin: last(ctx.host, 'game-created').pin };
    }

    it('sends the roster to the new game\'s room, where the host is', () => {
        const { host, newPin } = migrate();
        jest.advanceTimersByTime(1000);

        expect(host.joinedRooms).toContain(`game-${newPin}`);
        expect(roomEmits(newPin, 'player-list-update')).toEqual([{
            players: [
                { id: 'p1', name: 'Ana', disconnected: false },
                { id: 'p2', name: 'Bo', disconnected: false }
            ]
        }]);
    });

    it('sends migrated players the new game\'s mute state', () => {
        const { p1 } = migrate(true);
        expect(last(p1, 'player-joined')).toBeTruthy();
        expect(last(p1, 'players-muted')).toEqual({ muted: false });
    });
});
