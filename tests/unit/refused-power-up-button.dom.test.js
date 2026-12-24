/**
 * @jest-environment jsdom
 *
 * The client marks a power-up as used on click. When the server refuses it
 * without spending it, the button must become usable again.
 */

import { SocketManager } from '../../public/js/socket/socket-manager.js';
import { PowerUpManager } from '../../public/js/game/modules/power-up-manager.js';

const { createFakeSocket } = require('./helpers/socket-fakes');

describe('refused power-up', () => {
    let powerUps;
    let reply;
    const button = () => document.querySelector('[data-power-up="extend-time"]');

    beforeEach(() => {
        document.body.innerHTML = `
            <div id="power-ups-container"><button data-power-up="extend-time"></button></div>`;
        const socket = createFakeSocket('s');
        socket.once = () => {};
        socket.io = { on() {} };
        powerUps = new PowerUpManager();
        powerUps.setSocket(socket);
        powerUps.initialize(true);
        const manager = Object.create(SocketManager.prototype);
        Object.assign(manager, {
            socket,
            gameManager: { getPowerUpManager: () => powerUps },
            abortController: new AbortController(),
            _cachedElements: {}
        });
        manager.initializeSocketListeners();
        reply = data => socket.handlers['power-up-result'](data);
    });

    test('is usable again when the server did not spend it', () => {
        powerUps.usePowerUp('extend-time');
        reply({ success: false, type: 'extend-time', unspent: true, error: 'x' });

        expect(button().disabled).toBe(false);
        expect(button().classList.contains('used')).toBe(false);
        expect(powerUps.usePowerUp('extend-time')).toBe(true);
    });

    test('stays used when the server says it was already spent', () => {
        powerUps.usePowerUp('extend-time');
        reply({ success: false, error: 'Power-up already used' });

        expect(button().disabled).toBe(true);
        expect(powerUps.usePowerUp('extend-time')).toBe(false);
    });
});
