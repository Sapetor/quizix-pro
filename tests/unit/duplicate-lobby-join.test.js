/**
 * A player-join sent twice by the same socket in the lobby.
 *
 * The client resends player-join after 6 s without an answer. On a slow link
 * both arrive, and the second was refused with "Name is already taken" by the
 * sender's own roster entry.
 *
 * Real GameSessionService, PlayerManagementService and socket handlers; fake
 * sockets and io, rate limiting stubbed to allow.
 */

const { GameSessionService } = require('../../services/game-session-service');
const { PlayerManagementService } = require('../../services/player-management-service');
const { registerPlayerEvents } = require('../../socket/player-events');
const { createFakeSocket, createFakeIo, createFakeLogger } = require('./helpers/socket-fakes');

const CONFIG = { LIMITS: { MAX_PLAYER_NAME_LENGTH: 20 }, TIMING: {}, SCORING: {} };
const QUIZ = {
    title: 'T',
    questions: [{ type: 'multiple-choice', question: 'Q1', options: ['A', 'B'], correctAnswer: 1, timeLimit: 20 }]
};
const DEVICE = '00000000-0000-4000-8000-000000000001';

let gameSessionService, game, connect;

beforeEach(() => {
    jest.useFakeTimers();
    const logger = createFakeLogger();
    const io = createFakeIo();
    gameSessionService = new GameSessionService(logger, CONFIG);
    const options = {
        gameSessionService,
        playerManagementService: new PlayerManagementService(logger, CONFIG),
        questionFlowService: {},
        checkRateLimit: () => true,
        logger
    };
    game = gameSessionService.createGame('host-sock', QUIZ);
    connect = (id) => {
        const socket = createFakeSocket(id);
        registerPlayerEvents(io, socket, options);
        return socket;
    };
});

afterEach(() => {
    clearInterval(gameSessionService.cleanupInterval);
    jest.clearAllTimers();
    jest.useRealTimers();
});

const all = (socket, event) => socket.emits.filter(e => e.event === event).map(e => e.data);

describe('player-join repeated by the same socket in the lobby', () => {
    it.each([['with a device id', DEVICE], ['without a device id', undefined]])(
        'is answered with player-joined again and keeps one roster entry (%s)', (_label, deviceId) => {
            const p1 = connect('p1');
            const payload = { pin: game.pin, name: 'Ana', ...(deviceId && { deviceId }) };
            p1.handlers['player-join'](payload);
            p1.handlers['player-join'](payload);

            expect(all(p1, 'error')).toEqual([]);
            expect(all(p1, 'player-joined')).toHaveLength(2);
            expect(all(p1, 'player-joined')[1].players).toEqual([{ id: 'p1', name: 'Ana', disconnected: false }]);
            expect(game.players.size).toBe(1);
            // The client stores the last token it received
            expect(game.players.get('p1').sessionToken).toBe(all(p1, 'player-joined')[1].sessionToken);
        }
    );

    it('is accepted when the lobby is full, because it takes no extra slot', () => {
        game.limits = { ...game.limits, MAX_PLAYERS_PER_GAME: 1 };
        const p1 = connect('p1');
        p1.handlers['player-join']({ pin: game.pin, name: 'Ana' });
        p1.handlers['player-join']({ pin: game.pin, name: 'Ana' });

        expect(all(p1, 'error')).toEqual([]);
        expect(game.players.size).toBe(1);
    });

    it('still refuses a name taken by another socket, and keeps the entry of a socket refused that way', () => {
        const p1 = connect('p1');
        const p2 = connect('p2');
        p1.handlers['player-join']({ pin: game.pin, name: 'Ana' });
        p2.handlers['player-join']({ pin: game.pin, name: 'ana ' });
        expect(all(p2, 'error')[0].messageKey).toBe('error_name_already_taken');
        expect(game.players.size).toBe(1);

        p2.handlers['player-join']({ pin: game.pin, name: 'Bo' });
        p2.handlers['player-join']({ pin: game.pin, name: 'Ana' });
        expect(all(p2, 'error')).toHaveLength(2);
        expect([...game.players.values()].map(p => p.name)).toEqual(['Ana', 'Bo']);
    });
});
