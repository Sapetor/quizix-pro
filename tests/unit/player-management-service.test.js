/**
 * Player Management Service Tests
 */

const { PlayerManagementService } = require('../../services/player-management-service');

const mockLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
};

const mockConfig = {
    LIMITS: {
        MAX_PLAYER_NAME_LENGTH: 20
    }
};

// Mock socket
const createMockSocket = (id = 'socket-123') => ({
    id,
    join: jest.fn(),
    emit: jest.fn()
});

// Mock IO
const createMockIO = () => ({
    to: jest.fn().mockReturnThis(),
    emit: jest.fn()
});

// Mock game
const createMockGame = (state = 'lobby') => ({
    getHiddenOptions: () => undefined,
    markShown: () => {},
    pin: '123456',
    gameState: state,
    hostId: 'host-socket',
    currentQuestion: 0,
    players: new Map(),
    removedPlayers: [],
    addPlayer: jest.fn(function(id, name) {
        this.players.set(id, { id, name, score: 0, answers: {} });
        return { success: true, player: { id, name, score: 0, answers: {} } };
    }),
    removePlayer: jest.fn(function(id) {
        this.players.delete(id);
    }),
    endQuestion: jest.fn(),
    saveResults: jest.fn(),
    cleanup: jest.fn()
});

describe('PlayerManagementService', () => {
    let playerService;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers();
        playerService = new PlayerManagementService(mockLogger, mockConfig);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe('handlePlayerJoin', () => {
        test('should allow valid player to join', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', 'Player1', game, socket, io
            );

            expect(result.success).toBe(true);
            expect(result.playerCount).toBe(1);
            expect(socket.join).toHaveBeenCalledWith('game-123456');
            expect(socket.emit).toHaveBeenCalledWith('player-joined', expect.any(Object));
        });

        test('should reject missing PIN', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const result = playerService.handlePlayerJoin(
                socket.id, null, 'Player1', game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('required');
        });

        test('should reject missing name', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', '', game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('required');
        });

        test('should reject name exceeding max length', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();
            const longName = 'a'.repeat(21);

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', longName, game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('characters');
        });

        test('should reject name with invalid characters', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            // Use a short name with invalid chars (< >) to test validation
            const result = playerService.handlePlayerJoin(
                socket.id, '123456', '<hacker>', game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('invalid characters');
        });

        test('should accept names with unicode characters', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', '日本語プレイヤー', game, socket, io
            );

            expect(result.success).toBe(true);
        });

        test('should reject if game not found', () => {
            const socket = createMockSocket();
            const io = createMockIO();

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', 'Player1', null, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toBe('Game not found');
        });

        test('should reject if game already finished', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame('finished');

            const result = playerService.handlePlayerJoin(
                socket.id, '123456', 'Player1', game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toBe('Game already started');
        });

        test('should broadcast player list update', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(
                socket.id, '123456', 'Player1', game, socket, io
            );
            jest.advanceTimersByTime(500); // roster broadcasts are coalesced

            expect(io.to).toHaveBeenCalledWith('game-123456');
            expect(io.emit).toHaveBeenCalledWith('player-list-update', expect.any(Object));
        });
    });

    describe('mid-game join timer sync', () => {
        // extend-time moves game.questionEndsAt without touching questionStartTime,
        // so a late joiner must read the deadline, not startTime + timeLimit.
        test('remaining time follows questionEndsAt after the timer was extended', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame('question');
            game.quiz = {
                questions: [{ type: 'multiple-choice', question: 'Q1', options: ['A', 'B'], correctAnswer: 0, timeLimit: 20 }]
            };
            game.answerMappings = new Map();
            game.questionStartTime = Date.now();
            game.questionEndsAt = game.questionStartTime + 30000; // 20s + 10s extension

            playerService.handlePlayerJoin(socket.id, '123456', 'Late', game, socket, io);

            const questionStart = socket.emit.mock.calls.find(c => c[0] === 'question-start');
            expect(questionStart).toBeDefined();
            expect(questionStart[1].remainingTimeMs).toBeGreaterThan(20000);
        });
    });

    describe('handlePlayerDisconnect', () => {
        test('should remove a player who leaves from game and registry', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            // First join
            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);

            // Then disconnect
            playerService.handlePlayerDisconnect(socket.id, game, io, true);

            expect(game.removePlayer).toHaveBeenCalledWith(socket.id);
            expect(playerService.getPlayer(socket.id)).toBeUndefined();
        });

        // Other half of the contract QuestionFlowService.flushAnswerCount relies on:
        // it declines to end a question early when this counter moved while its
        // flush was pending. Asserted here so that behaviour is not covered only
        // by a test that simulates the bump itself.
        test('bumps the game disconnect epoch so a pending answer-count flush can see it', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();
            game.disconnectEpoch = 0;

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);
            expect(game.disconnectEpoch).toBe(0);

            playerService.handlePlayerDisconnect(socket.id, game, io);

            expect(game.disconnectEpoch).toBe(1);
        });

        test('should broadcast player-disconnected event', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);
            playerService.handlePlayerDisconnect(socket.id, game, io);

            expect(io.emit).toHaveBeenCalledWith('player-disconnected', expect.any(Object));
        });

        test('should update answer count if game in question state', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            // Start in lobby to allow join
            const game = createMockGame('lobby');

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);

            // Switch to question state after join
            game.gameState = 'question';

            playerService.handlePlayerDisconnect(socket.id, game, io);

            // Should emit to host for answer count update
            expect(io.to).toHaveBeenCalledWith('host-socket');
        });
    });

    describe('roster broadcasts', () => {
        test('player-disconnected carries no roster; player-list-update still carries the full roster', () => {
            const io = createMockIO();
            const game = createMockGame('lobby');

            const s1 = createMockSocket('sock-1');
            const s2 = createMockSocket('sock-2');
            playerService.handlePlayerJoin(s1.id, '123456', 'Alice', game, s1, io);
            playerService.handlePlayerJoin(s2.id, '123456', 'Bob', game, s2, io);
            jest.advanceTimersByTime(500);

            io.emit.mockClear();
            playerService.handlePlayerDisconnect(s2.id, game, io, true);
            jest.advanceTimersByTime(500);

            const disconnectCalls = io.emit.mock.calls.filter(c => c[0] === 'player-disconnected');
            expect(disconnectCalls).toHaveLength(1);
            expect(disconnectCalls[0][1]).not.toHaveProperty('players');
            expect(disconnectCalls[0][1].playerName).toBe('Bob');

            const listCalls = io.emit.mock.calls.filter(c => c[0] === 'player-list-update');
            expect(listCalls).toHaveLength(1);
            expect(listCalls[0][1].players.map(p => p.name)).toEqual(['Alice']);
        });

        test('five roster changes in one debounce window produce one broadcast with the final roster', () => {
            const io = createMockIO();
            const game = createMockGame('lobby');

            for (let i = 1; i <= 5; i++) {
                const s = createMockSocket(`sock-${i}`);
                playerService.handlePlayerJoin(s.id, '123456', `Player${i}`, game, s, io);
            }

            expect(io.emit.mock.calls.filter(c => c[0] === 'player-list-update')).toHaveLength(0);

            jest.advanceTimersByTime(250);

            const listCalls = io.emit.mock.calls.filter(c => c[0] === 'player-list-update');
            expect(listCalls).toHaveLength(1);
            expect(listCalls[0][1].players.map(p => p.name)).toEqual(
                ['Player1', 'Player2', 'Player3', 'Player4', 'Player5']
            );
        });

        test('a game torn down inside the debounce window emits no stale roster', () => {
            const io = createMockIO();
            const game = createMockGame('lobby');

            const s1 = createMockSocket('sock-1');
            playerService.handlePlayerJoin(s1.id, '123456', 'Alice', game, s1, io);
            io.emit.mockClear();

            // deleteGame -> Game.cleanup() clears the roster and marks the game ended
            game.players.clear();
            game.gameState = 'ended';

            jest.advanceTimersByTime(500);

            expect(io.emit.mock.calls.filter(c => c[0] === 'player-list-update')).toHaveLength(0);
        });

        test('a rematch inside the debounce window still broadcasts the fresh roster', () => {
            const io = createMockIO();
            const game = createMockGame('lobby');

            const s1 = createMockSocket('sock-1');
            playerService.handlePlayerJoin(s1.id, '123456', 'Alice', game, s1, io);
            jest.advanceTimersByTime(250);
            io.emit.mockClear();

            // The broadcast must be ARMED while the game is dead and flushed after
            // Game.reset() revives it — otherwise this passes under an implementation
            // that latches the state at arm time, and covers nothing.
            game.gameState = 'finished';
            playerService._broadcastPlayerList('123456', game, io);
            game.gameState = 'lobby';

            jest.advanceTimersByTime(250);

            const listCalls = io.emit.mock.calls.filter(c => c[0] === 'player-list-update');
            expect(listCalls).toHaveLength(1);
            expect(listCalls[0][1].players.map(p => p.name)).toEqual(['Alice']);
        });

        test('a roster flush into a game being migrated away is suppressed', () => {
            const io = createMockIO();
            const game = createMockGame('lobby');

            const s1 = createMockSocket('sock-1');
            playerService.handlePlayerJoin(s1.id, '123456', 'Alice', game, s1, io);
            io.emit.mockClear();

            // Host dropped; the 30s grace expired and setPendingMigration ran while
            // this broadcast was still pending. Repainting the roster on top of the
            // 'host-preparing-new-game' overlay is exactly what must not happen.
            game.gameState = 'pending-migration';

            jest.advanceTimersByTime(500);

            expect(io.emit.mock.calls.filter(c => c[0] === 'player-list-update')).toHaveLength(0);
        });
    });

    describe('handleHostDisconnect', () => {
        test('should end game and notify players', () => {
            const io = createMockIO();
            const game = createMockGame('question');
            game.endTime = null;

            playerService.handleHostDisconnect(game, io);

            expect(game.endQuestion).toHaveBeenCalled();
            expect(game.cleanup).toHaveBeenCalled();
            expect(io.emit).toHaveBeenCalledWith('game-ended', expect.objectContaining({
                reason: 'Host disconnected'
            }));
        });

        test('should save results if game was in progress', () => {
            const io = createMockIO();
            const game = createMockGame('question');

            playerService.handleHostDisconnect(game, io);

            expect(game.saveResults).toHaveBeenCalled();
        });
    });

    describe('handlePlayerNameChange', () => {
        test('should allow valid name change in lobby', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'OldName', game, socket, io);

            const result = playerService.handlePlayerNameChange(
                socket.id, 'NewName', game, socket, io
            );

            expect(result.success).toBe(true);
            expect(result.oldName).toBe('OldName');
            expect(result.newName).toBe('NewName');
        });

        test('should reject empty name', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);

            const result = playerService.handlePlayerNameChange(
                socket.id, '', game, socket, io
            );

            expect(result.success).toBe(false);
        });

        test('should reject name change after game started', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame('question');

            // Manually set player data since join won't work with started game
            playerService.players.set(socket.id, { gamePin: '123456', name: 'Player1' });
            game.players.set(socket.id, { id: socket.id, name: 'Player1' });

            const result = playerService.handlePlayerNameChange(
                socket.id, 'NewName', game, socket, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('started');
        });

        test('should reject duplicate names', () => {
            const socket1 = createMockSocket('socket-1');
            const socket2 = createMockSocket('socket-2');
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket1.id, '123456', 'Player1', game, socket1, io);
            playerService.handlePlayerJoin(socket2.id, '123456', 'Player2', game, socket2, io);

            const result = playerService.handlePlayerNameChange(
                socket2.id, 'Player1', game, socket2, io
            );

            expect(result.success).toBe(false);
            expect(result.error).toContain('already taken');
        });

        test('should return success for same name', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);

            const result = playerService.handlePlayerNameChange(
                socket.id, 'Player1', game, socket, io
            );

            expect(result.success).toBe(true);
        });
    });

    describe('getPlayer', () => {
        test('should return player data for existing player', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);

            const player = playerService.getPlayer(socket.id);

            expect(player).toBeDefined();
            expect(player.name).toBe('Player1');
            expect(player.gamePin).toBe('123456');
        });

        test('should return undefined for non-existent player', () => {
            expect(playerService.getPlayer('non-existent')).toBeUndefined();
        });
    });

    describe('getAllPlayers', () => {
        test('should return all registered players', () => {
            const socket1 = createMockSocket('socket-1');
            const socket2 = createMockSocket('socket-2');
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket1.id, '123456', 'Player1', game, socket1, io);
            playerService.handlePlayerJoin(socket2.id, '123456', 'Player2', game, socket2, io);

            const players = playerService.getAllPlayers();

            expect(players.size).toBe(2);
        });
    });

    describe('removePlayer', () => {
        test('should remove player from registry', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin(socket.id, '123456', 'Player1', game, socket, io);
            playerService.removePlayer(socket.id);

            expect(playerService.getPlayer(socket.id)).toBeUndefined();
        });
    });

    describe('getPlayerCount', () => {
        test('should return correct player count', () => {
            const game = createMockGame();
            game.players.set('p1', { name: 'Player1' });
            game.players.set('p2', { name: 'Player2' });

            expect(playerService.getPlayerCount(game)).toBe(2);
        });
    });

    describe('getPlayerList', () => {
        test('should return formatted player list', () => {
            const game = createMockGame();
            game.players.set('p1', { id: 'p1', name: 'Player1', score: 100 });
            game.players.set('p2', { id: 'p2', name: 'Player2', score: 200 });

            const list = playerService.getPlayerList(game);

            expect(list).toHaveLength(2);
            expect(list[0]).toEqual({ id: 'p1', name: 'Player1', score: 100 });
        });
    });

    describe('Host Session lifecycle', () => {
        test('createOrGetSession creates a new session', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            expect(session).toBeDefined();
            expect(session.hostSessionId).toBeDefined();
            expect(session.hostSocketId).toBe('host-socket-1');
            expect(session.currentGamePin).toBeNull();
            expect(session.playerRegistry).toBeInstanceOf(Map);
            expect(session.playerRegistry.size).toBe(0);
        });

        test('createOrGetSession returns existing session when hostSessionId provided', () => {
            const session1 = playerService.createOrGetSession('host-socket-1');
            const session2 = playerService.createOrGetSession('host-socket-2', session1.hostSessionId, session1.hostSessionToken);
            expect(session2).toBe(session1);
            expect(session2.hostSocketId).toBe('host-socket-2');
        });

        test('createOrGetSession returns existing session for same host socket', () => {
            const session1 = playerService.createOrGetSession('host-socket-1');
            const session2 = playerService.createOrGetSession('host-socket-1');
            expect(session2).toBe(session1);
        });

        test('registerDevice adds device to session playerRegistry', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            playerService.registerDevice(session.hostSessionId, 'device-1', 'Alice', 'sock-1');
            expect(session.playerRegistry.get('device-1')).toEqual({ name: 'Alice', socketId: 'sock-1' });
            expect(playerService.deviceToSession.get('device-1')).toBe(session.hostSessionId);
        });

        test('unregisterDevice removes device from session and reverse map', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            playerService.registerDevice(session.hostSessionId, 'device-1', 'Alice', 'sock-1');
            playerService.unregisterDevice('device-1');
            expect(session.playerRegistry.has('device-1')).toBe(false);
            expect(playerService.deviceToSession.has('device-1')).toBe(false);
        });

        test('destroySession cleans up all devices from deviceToSession', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            playerService.registerDevice(session.hostSessionId, 'device-1', 'Alice', null);
            playerService.registerDevice(session.hostSessionId, 'device-2', 'Bob', null);
            playerService.destroySession(session.hostSessionId);
            expect(playerService.hostSessions.has(session.hostSessionId)).toBe(false);
            expect(playerService.deviceToSession.has('device-1')).toBe(false);
            expect(playerService.deviceToSession.has('device-2')).toBe(false);
        });

        test('getSessionByHostSocket finds session by host socket ID', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            expect(playerService.getSessionByHostSocket('host-socket-1')).toBe(session);
            expect(playerService.getSessionByHostSocket('nonexistent')).toBeUndefined();
        });

        test('getDisconnectedCount returns count of null-socketId entries', () => {
            const session = playerService.createOrGetSession('host-socket-1');
            playerService.registerDevice(session.hostSessionId, 'device-1', 'Alice', 'sock-1');
            playerService.registerDevice(session.hostSessionId, 'device-2', 'Bob', null);
            playerService.registerDevice(session.hostSessionId, 'device-3', 'Charlie', null);
            expect(playerService.getDisconnectedCount(session.hostSessionId)).toBe(2);
        });

        test('registerDevice to different session removes from old session first', () => {
            const session1 = playerService.createOrGetSession('host-1');
            const session2 = playerService.createOrGetSession('host-2');
            playerService.registerDevice(session1.hostSessionId, 'device-1', 'Alice', 'sock-1');
            playerService.registerDevice(session2.hostSessionId, 'device-1', 'Alice', 'sock-1');
            expect(session1.playerRegistry.has('device-1')).toBe(false);
            expect(session2.playerRegistry.get('device-1')).toEqual({ name: 'Alice', socketId: 'sock-1' });
            expect(playerService.deviceToSession.get('device-1')).toBe(session2.hostSessionId);
        });
    });

    describe('handlePlayerJoin with deviceId', () => {
        test('stores deviceId on game player object', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const session = playerService.createOrGetSession(game.hostId);
            session.currentGamePin = game.pin;

            playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io, 'device-abc');

            const player = game.players.get(socket.id);
            expect(player.deviceId).toBe('device-abc');
        });

        test('registers device in host session when deviceId provided', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const session = playerService.createOrGetSession(game.hostId);
            session.currentGamePin = game.pin;

            playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io, 'device-abc');

            expect(session.playerRegistry.get('device-abc')).toEqual({ name: 'Alice', socketId: socket.id });
        });

        test('includes hostSessionId in player-joined emit', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const session = playerService.createOrGetSession(game.hostId);
            session.currentGamePin = game.pin;

            playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io, 'device-abc');

            expect(socket.emit).toHaveBeenCalledWith('player-joined', expect.objectContaining({
                hostSessionId: session.hostSessionId
            }));
        });

        test('works without deviceId (backward compatible)', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame();

            const result = playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io);
            expect(result.success).toBe(true);
        });
    });

    describe('handlePlayerDisconnect with session', () => {
        test('sets playerRegistry socketId to null on disconnect', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame('lobby');

            const session = playerService.createOrGetSession(game.hostId);
            session.currentGamePin = game.pin;

            playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io, 'device-abc');

            // Switch to question state after join so disconnect uses grace period path
            game.gameState = 'question';

            playerService.handlePlayerDisconnect(socket.id, game, io, false);

            expect(session.playerRegistry.get('device-abc').socketId).toBeNull();
        });
    });

    describe('_finalizePlayerRemoval with session', () => {
        test('keeps deviceId in session playerRegistry after grace period removal', () => {
            const socket = createMockSocket();
            const io = createMockIO();
            const game = createMockGame('lobby');
            game.removedPlayers = [];

            const session = playerService.createOrGetSession(game.hostId);
            session.currentGamePin = game.pin;

            playerService.handlePlayerJoin(socket.id, '123456', 'Alice', game, socket, io, 'device-abc');

            // Switch to question state so _finalizePlayerRemoval doesn't bail out early
            game.gameState = 'question';

            // Get the sessionToken that was set during join
            const player = game.players.get(socket.id);
            const sessionToken = player.sessionToken;

            // Mark as disconnected (simulating what handlePlayerDisconnect does)
            player.disconnected = true;
            player.disconnectedAt = Date.now();

            playerService._finalizePlayerRemoval(sessionToken, game, io);

            // Player removed from game, but device stays in session
            expect(game.players.has(socket.id)).toBe(false);
            expect(session.playerRegistry.has('device-abc')).toBe(true);
            expect(session.playerRegistry.get('device-abc').socketId).toBeNull();
        });
    });

    describe('Session edge cases', () => {
        test('device switching hosts clears old session binding', () => {
            const host1Session = playerService.createOrGetSession('host-1');
            const host2Session = playerService.createOrGetSession('host-2');

            playerService.registerDevice(host1Session.hostSessionId, 'device-1', 'Alice', 'sock-1');
            playerService.registerDevice(host2Session.hostSessionId, 'device-1', 'Alice', 'sock-1');

            expect(host1Session.playerRegistry.has('device-1')).toBe(false);
            expect(host2Session.playerRegistry.has('device-1')).toBe(true);
        });

        test('session destruction notifies cleanup invariant', () => {
            const session = playerService.createOrGetSession('host-1');
            playerService.registerDevice(session.hostSessionId, 'd1', 'Alice', null);
            playerService.registerDevice(session.hostSessionId, 'd2', 'Bob', null);
            playerService.registerDevice(session.hostSessionId, 'd3', 'Charlie', null);

            playerService.destroySession(session.hostSessionId);

            expect(playerService.deviceToSession.size).toBe(0);
            expect(playerService.hostSessions.size).toBe(0);
        });

        test('session grace timer is cleared on destroy', () => {
            const session = playerService.createOrGetSession('host-1');
            playerService.registerDevice(session.hostSessionId, 'd1', 'Alice', null);

            // Simulate setting a grace timer
            const timerId = setTimeout(() => {}, 120000);
            playerService.sessionGraceTimers.set(session.hostSessionId, timerId);

            playerService.destroySession(session.hostSessionId);

            expect(playerService.sessionGraceTimers.has(session.hostSessionId)).toBe(false);
        });

        test('getDisconnectedCount with mixed connected/disconnected', () => {
            const session = playerService.createOrGetSession('host-1');
            playerService.registerDevice(session.hostSessionId, 'd1', 'Alice', 'sock-1');
            playerService.registerDevice(session.hostSessionId, 'd2', 'Bob', null);
            playerService.registerDevice(session.hostSessionId, 'd3', 'Charlie', 'sock-3');
            playerService.registerDevice(session.hostSessionId, 'd4', 'Dave', null);

            expect(playerService.getDisconnectedCount(session.hostSessionId)).toBe(2);
        });

        test('getDisconnectedCount returns 0 for nonexistent session', () => {
            expect(playerService.getDisconnectedCount('nonexistent')).toBe(0);
        });

        test('unregisterDevice is a no-op for unknown device', () => {
            playerService.unregisterDevice('unknown-device');
            expect(playerService.deviceToSession.size).toBe(0);
        });

        test('destroySession is a no-op for unknown session', () => {
            playerService.destroySession('unknown-session');
            // Should not throw
        });

        test('registerDevice updates name when re-registering same device in same session', () => {
            const session = playerService.createOrGetSession('host-1');
            playerService.registerDevice(session.hostSessionId, 'd1', 'Alice', 'sock-1');
            playerService.registerDevice(session.hostSessionId, 'd1', 'Bob', 'sock-2');

            expect(session.playerRegistry.get('d1')).toEqual({ name: 'Bob', socketId: 'sock-2' });
            expect(playerService.deviceToSession.get('d1')).toBe(session.hostSessionId);
        });

        test('multiple sessions can coexist independently', () => {
            const s1 = playerService.createOrGetSession('host-1');
            const s2 = playerService.createOrGetSession('host-2');

            playerService.registerDevice(s1.hostSessionId, 'd1', 'Alice', null);
            playerService.registerDevice(s2.hostSessionId, 'd2', 'Bob', null);

            expect(s1.playerRegistry.size).toBe(1);
            expect(s2.playerRegistry.size).toBe(1);

            playerService.destroySession(s1.hostSessionId);

            expect(playerService.hostSessions.has(s1.hostSessionId)).toBe(false);
            expect(playerService.hostSessions.has(s2.hostSessionId)).toBe(true);
            expect(s2.playerRegistry.size).toBe(1);
        });
    });

    // session-check auto-joins a returning device through handlePlayerJoin. Without
    // a lookup for that device's existing (disconnected) entry the human became a
    // second roster row at score 0 while their scored row stayed in game.players,
    // so the final leaderboard showed the name twice.
    describe('handlePlayerJoin resumes a disconnected entry', () => {
        function gameWithDisconnected(overrides = {}) {
            const game = createMockGame('question');
            game.quiz = {
                questions: [{ type: 'multiple-choice', question: 'Q1', options: ['A', 'B'], correctAnswer: 0, timeLimit: 20 }]
            };
            game.answerMappings = new Map();
            game.questionStartTime = Date.now();
            game.players.set('old-sock', {
                id: 'old-sock',
                name: 'Alice',
                score: 450,
                answers: [],
                disconnected: true,
                disconnectedAt: Date.now(),
                sessionToken: 'tok-alice',
                deviceId: 'dev-1',
                ...overrides
            });
            return game;
        }

        test('matches on deviceId and rejoins instead of adding a second row', () => {
            const socket = createMockSocket('new-sock');
            const io = createMockIO();
            const game = gameWithDisconnected();

            const result = playerService.handlePlayerJoin(
                'new-sock', '123456', 'Alice', game, socket, io, 'dev-1'
            );

            expect(result.success).toBe(true);
            expect(game.players.size).toBe(1);
            expect(game.addPlayer).not.toHaveBeenCalled();
            expect(game.players.get('new-sock').score).toBe(450);
            expect(socket.emit).toHaveBeenCalledWith('rejoin-success', expect.any(Object));
        });

        test('matches on name when neither side carries a device binding', () => {
            const socket = createMockSocket('new-sock');
            const io = createMockIO();
            const game = gameWithDisconnected({ deviceId: undefined });

            const result = playerService.handlePlayerJoin(
                'new-sock', '123456', 'alice', game, socket, io
            );

            expect(result.success).toBe(true);
            expect(game.players.size).toBe(1);
            expect(game.players.get('new-sock').score).toBe(450);
        });

        test('a different device does not inherit a bound player by name alone', () => {
            const socket = createMockSocket('new-sock');
            const io = createMockIO();
            const game = gameWithDisconnected();

            const result = playerService.handlePlayerJoin(
                'new-sock', '123456', 'Alice', game, socket, io, 'dev-2'
            );

            expect(result.success).toBe(false);
            expect(result.messageKey).toBe('error_name_already_taken');
            expect(game.players.size).toBe(1);
        });
    });

    // handlePlayerNameChange already rejects duplicates; join did not, so two
    // students typing the same name both got in and the host could not tell them
    // apart on the roster, leaderboard or export.
    describe('handlePlayerJoin duplicate names', () => {
        test('rejects a name already on the roster (case-insensitive)', () => {
            const io = createMockIO();
            const game = createMockGame();
            const first = createMockSocket('sock-1');
            const second = createMockSocket('sock-2');

            expect(playerService.handlePlayerJoin('sock-1', '123456', 'Alice', game, first, io).success).toBe(true);

            const result = playerService.handlePlayerJoin('sock-2', '123456', 'ALICE', game, second, io);

            expect(result.success).toBe(false);
            expect(result.messageKey).toBe('error_name_already_taken');
            expect(game.players.size).toBe(1);
        });

        test('still accepts a distinct name', () => {
            const io = createMockIO();
            const game = createMockGame();

            playerService.handlePlayerJoin('sock-1', '123456', 'Alice', game, createMockSocket('sock-1'), io);
            const result = playerService.handlePlayerJoin('sock-2', '123456', 'Bob', game, createMockSocket('sock-2'), io);

            expect(result.success).toBe(true);
            expect(game.players.size).toBe(2);
        });
    });

    // Game.addPlayer overwrites the entry stored under a socket id. A second
    // player-join from a socket already in a running game therefore replaced the
    // player with a new one: unused power-ups and an empty answer slot.
    describe('handlePlayerJoin from a socket already in the game', () => {
        const { Game } = require('../../services/game');

        function gameWithCarl(state) {
            const game = new Game('host-socket', {
                title: 'Quiz',
                powerUpsEnabled: true,
                questions: [{ type: 'multiple-choice', question: 'Q1', options: ['A', 'B'], correctAnswer: 0, timeLimit: 20 }]
            }, mockLogger, mockConfig);
            game.pin = '123456';
            const io = createMockIO();
            const socket = createMockSocket('sockC');
            expect(playerService.handlePlayerJoin('sockC', '123456', 'Carl', game, socket, io).success).toBe(true);
            game.gameState = state;
            game.currentQuestion = state === 'lobby' ? -1 : 0;
            game.questionStartTime = Date.now();
            return { game, io, socket };
        }

        test('is rejected mid-question and leaves score, answers and power-ups untouched', () => {
            const { game, io, socket } = gameWithCarl('question');
            const carl = game.players.get('sockC');
            carl.score = 500;
            carl.answers[0] = { answer: 1, isCorrect: false, points: 0 };
            carl.powerUps['extend-time'].used = true;

            const result = playerService.handlePlayerJoin('sockC', '123456', 'Carl2', game, socket, io);

            expect(result.success).toBe(false);
            expect(result.messageKey).toBe('error_failed_join');
            const entry = game.players.get('sockC');
            expect(game.players.size).toBe(1);
            expect(entry.name).toBe('Carl');
            expect(entry.score).toBe(500);
            expect(entry.answers[0]).toEqual({ answer: 1, isCorrect: false, points: 0 });
            expect(entry.powerUps['extend-time'].used).toBe(true);
            expect(playerService.getPlayer('sockC').name).toBe('Carl');
        });

        test('is rejected during the reveal as well', () => {
            const { game, io, socket } = gameWithCarl('revealing');

            const result = playerService.handlePlayerJoin('sockC', '123456', 'Carl2', game, socket, io);

            expect(result.success).toBe(false);
            expect(game.players.get('sockC').name).toBe('Carl');
        });

        test('still replaces the entry in the lobby, where nothing can be gained', () => {
            const { game, io, socket } = gameWithCarl('lobby');

            const result = playerService.handlePlayerJoin('sockC', '123456', 'Carl2', game, socket, io);

            expect(result.success).toBe(true);
            expect(game.players.size).toBe(1);
            expect(game.players.get('sockC').name).toBe('Carl2');
        });

        test('a different socket can still join the same game', () => {
            const { game, io } = gameWithCarl('question');

            const result = playerService.handlePlayerJoin('sockD', '123456', 'Dana', game, createMockSocket('sockD'), io);

            expect(result.success).toBe(true);
            expect(game.players.size).toBe(2);
        });
    });

    // Consensus proposals are stored by the index the player tapped, so players
    // joining or rejoining mid-question must get the canonical option order.
    describe('consensus mode with randomizeAnswers', () => {
        function consensusGame() {
            const game = createMockGame('question');
            game.isConsensusMode = true;
            game.consensusConfig = { threshold: 0.66, allowChat: false };
            game.quiz = {
                randomizeAnswers: true,
                questions: [{ type: 'multiple-choice', question: 'Q1', options: ['A', 'B', 'C', 'D'], correctAnswer: 1, timeLimit: 20 }]
            };
            game.answerMappings = new Map();
            game.questionStartTime = Date.now();
            return game;
        }

        test('a late joiner gets unshuffled options and no mapping', () => {
            const socket = createMockSocket('late');
            const game = consensusGame();

            playerService.handlePlayerJoin('late', '123456', 'Late', game, socket, createMockIO());

            const questionStart = socket.emit.mock.calls.find(c => c[0] === 'question-start');
            expect(questionStart[1].options).toEqual(['A', 'B', 'C', 'D']);
            expect(game.answerMappings.size).toBe(0);
        });

        test('a rejoining player gets unshuffled options and no mapping', () => {
            const socket = createMockSocket('new-sock');
            const game = consensusGame();
            game.players.set('old-sock', {
                id: 'old-sock', name: 'Alice', score: 0, answers: [], disconnected: true,
                disconnectedAt: Date.now(), sessionToken: 'tok-alice'
            });

            playerService.handlePlayerRejoin('new-sock', '123456', 'tok-alice', game, socket, createMockIO());

            const questionStart = socket.emit.mock.calls.find(c => c[0] === 'question-start');
            expect(questionStart[1].options).toEqual(['A', 'B', 'C', 'D']);
            expect(game.answerMappings.size).toBe(0);
        });
    });

    // A connected player's player-result maps the correct index into that
    // player's shuffled order (emitPlayerResults). The copy sent on rejoin
    // during the reveal sent the canonical index instead.
    describe('handlePlayerRejoin during the reveal with shuffled options', () => {
        const { buildCorrectAnswerData } = require('../../services/question-flow-service');
        const questionFlowService = { buildCorrectAnswerData };

        function revealingGame(question) {
            const game = createMockGame('revealing');
            game.quiz = { randomizeAnswers: true, questions: [question] };
            // mapping[shuffledIndex] = originalIndex
            game.answerMappings = new Map([['old-sock', [2, 0, 3, 1]]]);
            game.players.set('old-sock', {
                id: 'old-sock', name: 'Alice', score: 0, answers: [], disconnected: true,
                disconnectedAt: Date.now(), sessionToken: 'tok-alice'
            });
            return game;
        }

        test('maps a multiple-choice correctAnswer into the player\'s order', () => {
            const socket = createMockSocket('new-sock');
            const game = revealingGame({ type: 'multiple-choice', question: 'Q1', options: ['A', 'B', 'C', 'D'], correctAnswer: 1, timeLimit: 20 });

            playerService.handlePlayerRejoin('new-sock', '123456', 'tok-alice', game, socket, createMockIO(), questionFlowService);

            const result = socket.emit.mock.calls.find(c => c[0] === 'player-result');
            expect(result[1].correctAnswer).toBe(3);
        });

        test('maps multiple-correct correctAnswers into the player\'s order', () => {
            const socket = createMockSocket('new-sock');
            const game = revealingGame({ type: 'multiple-correct', question: 'Q1', options: ['A', 'B', 'C', 'D'], correctAnswers: [0, 2], timeLimit: 20 });

            playerService.handlePlayerRejoin('new-sock', '123456', 'tok-alice', game, socket, createMockIO(), questionFlowService);

            const result = socket.emit.mock.calls.find(c => c[0] === 'player-result');
            expect(result[1].correctAnswers).toEqual([1, 0]);
        });
    });
});
