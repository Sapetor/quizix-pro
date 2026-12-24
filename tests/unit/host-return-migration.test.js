/**
 * Players following their host into a new game.
 *
 * Real GameSessionService, PlayerManagementService, QuestionFlowService, Game and
 * socket handlers; fake sockets and io, rate limiting stubbed to allow, fake timers.
 */

jest.mock('../../services/atomic-write', () => ({
    atomicWriteFile: jest.fn().mockResolvedValue(undefined)
}));

const { atomicWriteFile } = require('../../services/atomic-write');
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
    atomicWriteFile.mockClear();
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

// A host that reloads and hosts again at once: the old game is still in the 30 s
// host-disconnect grace, in whatever state the host left it.
describe('host back with a new game inside the 30 s disconnect grace', () => {
    const answer = (socket) => socket.handlers['submit-answer']({ answer: 1, type: 'multiple-choice' });

    /** Reload: old socket closes, a new one hosts again after half a second. */
    function comeBack(ctx, credentials = {}) {
        ctx.host.handlers['disconnect']();
        jest.advanceTimersByTime(500);
        ctx.justBeforeReturn?.();
        const host2 = connect('host-b');
        host2.handlers['host-join']({
            quiz: QUIZ,
            previousPin: ctx.pin,
            hostSessionId: ctx.hostSessionId,
            hostSessionToken: ctx.hostSessionToken,
            ...credentials
        });
        return { host2, newPin: last(host2, 'game-created').pin };
    }

    const states = [
        ['in the middle of a question', () => {}],
        ['while the question is ending early', (ctx) => {
            answer(ctx.p1);
            answer(ctx.p2);
            ctx.justBeforeReturn = () => expect(ctx.game.earlyEndTimer).toBeTruthy();
        }],
        ['with an answer count pending', (ctx) => {
            ctx.justBeforeReturn = () => {
                answer(ctx.p1);
                expect(ctx.game.answerCountTimer).toBeTruthy();
            };
        }],
        ['during the reveal', ({ game }) => {
            jest.advanceTimersByTime(21000);
            expect(game.gameState).toBe('revealing');
            expect(game.advanceTimer).toBeTruthy();
        }],
        ['while the leaderboard is shown', ({ game }) => {
            jest.advanceTimersByTime(20000 + 5500 + 500);
            expect(game.leaderboardTimer).toBeTruthy();
        }]
    ];

    it.each(states)('moves the players at once %s, and no timer of the old game fires later', (_label, arrange) => {
        const ctx = startedGame();
        arrange(ctx);
        const { host2, newPin } = comeBack(ctx);

        expect(last(ctx.p1, 'player-joined').gamePin).toBe(newPin);
        expect(last(ctx.p2, 'player-joined').gamePin).toBe(newPin);
        const newGame = gameSessionService.getGame(newPin);
        expect([...newGame.players.values()].map(p => [p.name, p.score])).toEqual([['Ana', 0], ['Bo', 0]]);
        expect(gameSessionService.getGame(ctx.pin)).toBeUndefined();

        io.toEmits.length = 0;
        [host2, ctx.p1, ctx.p2].forEach(s => { s.emits.length = 0; });
        jest.advanceTimersByTime(5 * 60 * 1000);

        expect(newGame.gameState).toBe('lobby');
        expect(io.toEmits.map(e => [e.room, e.event])).toEqual([[`game-${newPin}`, 'player-list-update']]);
        expect([host2, ctx.p1, ctx.p2].flatMap(s => s.emits)).toEqual([]);
        expect(gameSessionService.hostDisconnectTimers.size).toBe(0);
        expect(gameSessionService.migrationTimers.size).toBe(0);
        expect(playerManagementService.disconnectTimers.size).toBe(0);
    });

    // The client stops its question timer and resets the game state on
    // host-preparing-new-game; player-joined alone does neither.
    it('tells the players about the new game before moving them', () => {
        const ctx = startedGame();
        comeBack(ctx);
        expect(roomEmits(ctx.pin, 'host-preparing-new-game')).toHaveLength(1);
    });

    it('saves the old game\'s results with the scores', async () => {
        const ctx = startedGame();
        answer(ctx.p1);
        const score = ctx.game.players.get('p1').score;
        expect(score).toBeGreaterThan(0);
        comeBack(ctx);

        jest.useRealTimers();
        await new Promise(resolve => setTimeout(resolve, 50));
        const files = atomicWriteFile.mock.calls.map(call => JSON.parse(call[1])).filter(f => f.gamePin === ctx.pin);
        expect(files).toHaveLength(1);
        expect(files[0].results.map(r => [r.name, r.score])).toEqual([['Ana', score], ['Bo', 0]]);
    });

    describe('leaves the old game untouched', () => {
        function expectUntouched(ctx) {
            expect(ctx.game.gameState).toBe('question');
            expect(ctx.game.questionTimer).toBeTruthy();
            expect(gameSessionService.hostDisconnectTimers.has(ctx.pin)).toBe(true);
            expect(roomEmits(ctx.pin, 'host-preparing-new-game')).toEqual([]);
            expect(ctx.p1.emits.filter(e => e.event === 'player-joined')).toHaveLength(1);

            const host3 = connect('host-c');
            host3.handlers['host-rejoin']({ pin: ctx.pin, token: ctx.hostToken });
            expect(last(host3, 'host-rejoin-success').players).toHaveLength(2);
        }

        it.each([
            ['only the PIN', { hostSessionId: undefined, hostSessionToken: undefined }],
            ['the PIN and the session id, which players know', { hostSessionToken: undefined }],
            ['a made-up migration token', {
                hostSessionId: undefined, hostSessionToken: undefined,
                migrationToken: '22222222-2222-4222-8222-222222222222'
            }]
        ])('when the sender has %s', (_label, credentials) => {
            const ctx = startedGame();
            const { newPin } = comeBack(ctx, credentials);
            expect(gameSessionService.getGame(newPin).players.size).toBe(0);
            expectUntouched(ctx);
        });

        // A second tab shares localStorage, so it sends the same credentials
        it('when its host is still connected', () => {
            const ctx = startedGame();
            const tab = connect('host-tab-2');
            tab.handlers['host-join']({
                quiz: QUIZ, previousPin: ctx.pin,
                hostSessionId: ctx.hostSessionId, hostSessionToken: ctx.hostSessionToken
            });
            expect(ctx.game.gameState).toBe('question');
            expect(ctx.game.players.size).toBe(2);
            expect(last(ctx.p1, 'player-joined').gamePin).toBe(ctx.pin);
        });
    });
});
