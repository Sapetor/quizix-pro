/**
 * @jest-environment jsdom
 *
 * The phone's saved session expired two minutes after the student JOINED, so
 * anyone who dropped later than that never asked the server to come back. The
 * time has to run from the moment the connection is lost or the page goes away.
 */

import { SocketManager } from '../../public/js/socket/socket-manager.js';

const KEY = 'quizix_reconnect';
const JOINED_LONG_AGO = 50 * 60 * 1000;

function setup() {
    document.body.innerHTML = '<div id="reconnection-overlay" class="hidden"><p id="reconnection-context"></p></div>';
    const socket = {
        connected: true, handlers: {}, manager: {}, emits: [],
        on(event, handler) { this.handlers[event] = handler; },
        once() {}, off() {},
        emit(event, data) { this.emits.push({ event, data }); }
    };
    socket.io = { on(event, handler) { socket.manager[event] = handler; } };
    const gameManager = {
        stopTimer: jest.fn(), resetGameState: jest.fn(),
        stateManager: { getGameState: () => ({ isHost: false, gamePin: '123456' }) }
    };
    const sm = new SocketManager(socket, gameManager, { showScreen: jest.fn() }, null);
    sessionStorage.setItem(KEY, JSON.stringify({
        pin: '123456', playerName: 'Al', sessionToken: 'tok', savedAt: Date.now() - JOINED_LONG_AGO
    }));
    return { socket, sm };
}
const rejoins = (socket) => socket.emits.filter(e => e.event === 'player-rejoin').map(e => e.data);

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    sessionStorage.clear();
});

test('a student who joined long ago reconnects after a drop', () => {
    const { socket } = setup();
    socket.handlers['disconnect']('transport close');
    expect(document.getElementById('reconnection-context').textContent).toContain('Al');
    jest.advanceTimersByTime(20000);
    socket.manager['reconnect'](1);
    expect(rejoins(socket)).toEqual([{ pin: '123456', sessionToken: 'tok' }]);
});

test('a student who joined long ago reconnects after reloading the page', () => {
    const { sm } = setup();
    window.dispatchEvent(new Event('pagehide'));
    expect(sm._getValidReconnectData()).toMatchObject({ sessionToken: 'tok' });
});

test('the session still expires when the student stays away', () => {
    const { socket, sm } = setup();
    socket.handlers['disconnect']('transport close');
    jest.advanceTimersByTime(2 * 60 * 1000 + 1000);
    expect(sm._getValidReconnectData()).toBeNull();
});

test('a page with no saved session stores none', () => {
    setup();
    sessionStorage.clear();
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.getItem(KEY)).toBeNull();
});

// Wi-Fi off closes the socket here at once, but the server can take over two
// minutes to notice, so only the server knows whether the host is still in time.
test('a host asks for the game back however long the outage was', () => {
    const { socket } = setup();
    sessionStorage.setItem('quizix_host_reconnect', JSON.stringify({ pin: '123456', token: 'secret', savedAt: Date.now() - 60000 }));
    socket.manager['reconnect'](1);
    expect(socket.emits).toEqual([{ event: 'host-rejoin', data: { pin: '123456', token: 'secret' } }]);
    expect(sessionStorage.getItem('quizix_host_reconnect')).toBeNull();
});
