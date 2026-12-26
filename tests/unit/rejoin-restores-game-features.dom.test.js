/**
 * @jest-environment jsdom
 *
 * Power-ups and consensus mode after a player reloads the page mid-game.
 *
 * A reload is answered with rejoin-success, not game-started, and only
 * game-started bound the power-up buttons and initialised consensus mode: the
 * buttons looked enabled and did nothing, and no proposal bars were drawn.
 *
 * The real server service produces the rejoin events; the real SocketManager and
 * GameManager of a freshly loaded page consume them.
 */

import { SocketManager } from '../../public/js/socket/socket-manager.js';
import { GameManager } from '../../public/js/game/game-manager.js';
import { dom } from '../../public/js/utils/dom.js';

const { PlayerManagementService } = require('../../services/player-management-service');
const { Game } = require('../../services/game');
const { createFakeSocket, createFakeIo, createFakeLogger } = require('./helpers/socket-fakes');

const CONFIG = { LIMITS: { MAX_PLAYER_NAME_LENGTH: 20 }, TIMING: {}, SCORING: {} };
const QUESTION = { type: 'multiple-choice', question: 'Q1', options: ['A', 'B', 'C', 'D'], correctAnswer: 1, timeLimit: 20 };

let service, io, game, socketCount, page;

beforeEach(() => {
    jest.useFakeTimers();
    io = createFakeIo();
    service = new PlayerManagementService(createFakeLogger(), CONFIG);
    socketCount = 0;
});

afterEach(() => {
    page?.gameManager.cleanup();
    jest.clearAllTimers();
    jest.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
});

/** One player in a running question. */
function runningGame(settings) {
    game = new Game('host', { title: 'T', questions: [QUESTION], ...settings }, createFakeLogger(), CONFIG, { MAX_PLAYERS_PER_GAME: 10 });
    service.handlePlayerJoin('s0', game.pin, 'Ana', game, createFakeSocket('s0'), io);
    game.currentQuestion = 0;
    game.gameState = 'question';
    game.questionStartTime = Date.now();
    game.questionEndsAt = Date.now() + 20000;
}

/** Load the page: fresh DOM and fresh client objects. */
function loadPage() {
    dom.clearCache();
    document.body.innerHTML = `
        <div id="power-ups-container" class="hidden">
            <button class="power-up-btn" data-power-up="fifty-fifty"></button>
            <button class="power-up-btn" data-power-up="extend-time"></button>
            <button class="power-up-btn" data-power-up="double-points"></button>
        </div>
        <div id="player-multiple-choice" class="player-answer-type"><div class="player-options">
            <button class="player-option"></button><button class="player-option"></button>
            <button class="player-option"></button><button class="player-option"></button>
        </div></div>
        <div id="player-consensus-view" class="hidden">
            <span id="player-team-score">0</span><div id="proposal-distribution"></div>
        </div>`;
    const socket = {
        connected: true, handlers: {}, emits: [],
        on(event, handler) { this.handlers[event] = handler; },
        once() {}, off() {},
        emit(event, data) { this.emits.push({ event, data }); },
        io: { on() {} }
    };
    const uiManager = { showScreen: jest.fn() };
    const gameManager = new GameManager(socket, uiManager, null);
    const socketManager = new SocketManager(socket, gameManager, uiManager, null);
    gameManager.setSocketManager(socketManager);
    page = { socket, gameManager };
}

/** Drop the connection and let the server resume the player on a new socket. */
function reconnect() {
    const [oldId, player] = [...game.players][0];
    service.handlePlayerDisconnect(oldId, game, io);
    const newId = `s${++socketCount}`;
    const serverSocket = createFakeSocket(newId);
    io.toEmits.length = 0;
    const result = service.handlePlayerRejoin(newId, game.pin, player.sessionToken, game, serverSocket, io, null);
    expect(result.success).toBe(true);
    const toRoom = io.toEmits.filter(e => e.room === `game-${game.pin}`);
    [...serverSocket.emits, ...toRoom].forEach(({ event, data }) => page.socket.handlers[event]?.(data));
}

const button = (type) => document.querySelector(`[data-power-up="${type}"]`);
const powerUpsSent = () => page.socket.emits.filter(e => e.event === 'use-power-up').map(e => e.data.type);

describe('rejoin after a page reload', () => {
    test('a power-up button sends the power-up', () => {
        runningGame({ powerUpsEnabled: true });
        loadPage();
        reconnect();

        expect(document.getElementById('power-ups-container').classList.contains('hidden')).toBe(false);
        button('double-points').click();
        expect(powerUpsSent()).toEqual(['double-points']);
    });

    test('after several reconnects without a reload a click still sends once', () => {
        runningGame({ powerUpsEnabled: true });
        loadPage();
        reconnect();
        reconnect();
        reconnect();

        button('extend-time').click();
        expect(powerUpsSent()).toEqual(['extend-time']);
    });

    // This path delivers game-started and rejoin-success, and both bind the buttons
    test('after leaving and joining again on the same page a click sends once', () => {
        runningGame({ powerUpsEnabled: true });
        game.usePowerUp('s0', 'double-points');
        service.handlePlayerDisconnect('s0', game, io, true);
        loadPage();
        const serverSocket = createFakeSocket('s1');
        expect(service.handlePlayerJoin('s1', game.pin, 'Ana', game, serverSocket, io).success).toBe(true);
        const events = serverSocket.emits.map(e => e.event);
        expect(events.slice(0, 2)).toEqual(['game-started', 'rejoin-success']);
        serverSocket.emits.forEach(({ event, data }) => page.socket.handlers[event]?.(data));

        button('extend-time').click();
        expect(powerUpsSent()).toEqual(['extend-time']);
        expect(button('double-points').disabled).toBe(true);
    });

    test('a spent power-up stays spent', () => {
        runningGame({ powerUpsEnabled: true });
        game.usePowerUp('s0', 'double-points');
        loadPage();
        reconnect();

        expect(button('double-points').disabled).toBe(true);
        page.gameManager.getPowerUpManager().usePowerUp('double-points');
        expect(powerUpsSent()).toEqual([]);
    });

    test('consensus mode is on and shows the current proposals', () => {
        runningGame({ consensusMode: true, consensusThreshold: '75' });
        game.submitProposal('s0', 2);
        loadPage();
        reconnect();

        const { consensusManager } = page.gameManager;
        expect(consensusManager.enabled).toBe(true);
        expect(consensusManager.threshold).toBe(75);
        expect(document.getElementById('player-consensus-view').classList.contains('hidden')).toBe(false);
        const bars = [...document.querySelectorAll('#proposal-distribution .proposal-bar')];
        expect(bars.map(b => b.querySelector('.proposal-count').textContent)).toEqual(['0', '0', '1', '0']);
    });

    test('the team score earned so far is shown', () => {
        runningGame({ consensusMode: true });
        game.teamScore = 300;
        loadPage();
        reconnect();
        expect(document.getElementById('player-team-score').textContent).toBe('300');
    });

    test('consensus mode stays off in a game without it', () => {
        runningGame({});
        loadPage();
        reconnect();
        expect(page.gameManager.consensusManager.enabled).toBe(false);
    });
});

describe('50-50 after a page reload', () => {
    const hidden = () => [...document.querySelectorAll('#player-multiple-choice .player-option')]
        .flatMap((option, i) => option.classList.contains('power-up-hidden') ? [i] : []);

    test.each([
        ['in quiz order', undefined],
        ['shuffled for this player', [2, 0, 3, 1]]
    ])('the same options stay hidden, options %s', (_name, mapping) => {
        runningGame({ powerUpsEnabled: true, randomizeAnswers: Boolean(mapping) });
        if (mapping) game.answerMappings.set('s0', mapping);
        const { hiddenOptions } = game.usePowerUp('s0', 'fifty-fifty');
        loadPage();
        reconnect();

        expect(hiddenOptions).toHaveLength(2);
        expect(hidden()).toEqual([...hiddenOptions].sort());
    });

    test('nothing is hidden on the next question or in a rematch', () => {
        runningGame({ powerUpsEnabled: true, questions: [QUESTION, QUESTION] });
        game.usePowerUp('s0', 'fifty-fifty');
        game.currentQuestion = 1;
        loadPage();
        reconnect();
        expect(hidden()).toEqual([]);

        game.reset();
        game.currentQuestion = 0;
        game.gameState = 'question';
        game.questionStartTime = Date.now();
        reconnect();
        expect(hidden()).toEqual([]);
    });
});
