/**
 * @jest-environment jsdom
 *
 * The overlay a player sees while a dropped host is away. host-disconnected
 * showed it, but only host-reconnected hid it, so it covered the lobby and the
 * questions of the host's next game. Its Return to Menu button stayed hidden,
 * and clicking it told the server nothing, so the next broadcast pulled the
 * player back into the game.
 */

import { SocketManager } from '../../public/js/socket/socket-manager.js';

const { registerPlayerEvents } = require('../../socket/player-events');
const { createFakeSocket: createServerSocket, createFakeIo, createOptions } = require('./helpers/socket-fakes');

let socket, app, gameManager, uiManager;

beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = `
        <div id="reconnection-overlay" class="hidden">
            <p id="reconnection-context"></p>
            <button id="reconnection-return-btn" class="hidden"></button>
        </div>`;
    socket = {
        connected: true,
        handlers: {},
        on(event, handler) { this.handlers[event] = handler; },
        once() {},
        off() {},
        emit: jest.fn(),
        io: { on() {} }
    };
    gameManager = {
        stopTimer: jest.fn(), resetGameState: jest.fn(), setPlayerInfo: jest.fn(), setGamePin: jest.fn(),
        updatePlayersList: jest.fn(),
        stateManager: { getGameState: () => ({ gamePin: '123456', isHost: false }) }
    };
    uiManager = { showScreen: jest.fn() };
    app = { resetAndReturnToMenu: jest.fn() };
    new SocketManager(socket, gameManager, uiManager, null, app);
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
});

const hidden = (id) => document.getElementById(id).classList.contains('hidden');

describe('overlay after host-disconnected', () => {
    it.each([
        ['host-preparing-new-game', { graceMs: 120000 }],
        ['player-joined', { gamePin: '654321', playerName: 'Ana', players: [], sessionToken: 't' }]
    ])('is hidden by %s, and its button does not come back later', (event, data) => {
        socket.handlers['host-disconnected']({ graceMs: 30000 });
        expect(hidden('reconnection-overlay')).toBe(false);

        socket.handlers[event](data);
        jest.advanceTimersByTime(60000);
        expect(hidden('reconnection-overlay')).toBe(true);
        expect(hidden('reconnection-return-btn')).toBe(true);
    });

    it('offers Return to Menu, which leaves the game', () => {
        socket.handlers['host-disconnected']({ graceMs: 30000 });
        jest.advanceTimersByTime(5000);
        expect(hidden('reconnection-return-btn')).toBe(false);

        sessionStorage.setItem('quizix_reconnect', JSON.stringify({ pin: '123456', sessionToken: 't', savedAt: Date.now() }));
        document.getElementById('reconnection-return-btn').click();
        expect(hidden('reconnection-overlay')).toBe(true);
        expect(app.resetAndReturnToMenu).toHaveBeenCalledTimes(1); // sends leave-game
        expect(sessionStorage.getItem('quizix_reconnect')).toBeNull();
    });

    it('while the player\'s own connection is down, the button keeps the rejoin data', () => {
        socket.connected = false;
        socket.handlers['disconnect']('transport close');
        jest.advanceTimersByTime(5000);
        sessionStorage.setItem('quizix_reconnect', JSON.stringify({ pin: '123456', sessionToken: 't', savedAt: Date.now() }));
        document.getElementById('reconnection-return-btn').click();

        expect(app.resetAndReturnToMenu).not.toHaveBeenCalled();
        expect(uiManager.showScreen).toHaveBeenLastCalledWith('main-menu');
        expect(sessionStorage.getItem('quizix_reconnect')).not.toBeNull();
    });

    // rejoin-success for this player is on its way and reopens the game screen;
    // a leave-game sent now would make that the screen of a game it is not in
    it('while the player\'s own rejoin is unanswered, the button does not leave the game', () => {
        socket.handlers['host-disconnected']({ graceMs: 30000 });
        socket.connected = false;
        socket.handlers['disconnect']('transport close');
        jest.advanceTimersByTime(5000);
        sessionStorage.setItem('quizix_reconnect', JSON.stringify({ pin: '123456', sessionToken: 't', savedAt: Date.now() }));
        socket.connected = true;
        document.getElementById('reconnection-return-btn').click();

        expect(app.resetAndReturnToMenu).not.toHaveBeenCalled();
        expect(uiManager.showScreen).toHaveBeenLastCalledWith('main-menu');
        expect(sessionStorage.getItem('quizix_reconnect')).not.toBeNull();
    });
});

it('leave-game takes the socket out of the game room, so later broadcasts do not reach it', () => {
    const player = createServerSocket('p1');
    const options = createOptions();
    options.playerManagementService.getPlayer.mockReturnValue({ gamePin: '123456', name: 'Ana' });
    registerPlayerEvents(createFakeIo(), player, options);

    player.handlers['leave-game']();
    expect(player.leftRooms).toEqual(['game-123456']);
});
