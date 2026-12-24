/**
 * @jest-environment jsdom
 *
 * Hosting from the editor built the game without the consensus settings, so
 * "Consensus Mode" set in the editor had no effect. Quick Start sent them.
 */

import { QuizGame } from '../../public/js/core/app.js';
import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { createQuestionElement } from '../../public/js/utils/question-utils.js';
import { dom } from '../../public/js/utils/dom.js';

const { hostJoinSchema } = require('../../services/validation-schemas');

describe('consensus settings when hosting from the editor', () => {
    let hosted;

    function host({ consensus }) {
        document.getElementById('consensus-mode').checked = consensus;
        const createGame = jest.fn();
        QuizGame.prototype.startHosting.call({
            quizManager: Object.create(QuizManager.prototype),
            socketManager: { createGame }
        });
        hosted = createGame.mock.calls[0][0].quiz;
        return hostJoinSchema.parse({ quiz: hosted }).quiz;
    }

    beforeEach(() => {
        jest.useFakeTimers();
        dom.clearCache();
        window.matchMedia = window.matchMedia || (() => ({ matches: false }));
        document.body.innerHTML = `
            <input id="quiz-title" value="T">
            <input type="checkbox" id="consensus-mode">
            <select id="consensus-threshold"><option value="66">66</option><option value="75" selected>75</option></select>
            <input type="number" id="discussion-time" value="45">
            <input type="checkbox" id="allow-chat" checked>
        `;
        const el = createQuestionElement();
        document.body.appendChild(el);
        el.querySelector('.question-text').value = 'Q';
        el.querySelector('.question-type').value = 'true-false';
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    test('reach the server when consensus mode is on', () => {
        expect(host({ consensus: true })).toMatchObject({
            consensusMode: true,
            consensusThreshold: '75',
            discussionTime: 45,
            allowChat: true
        });
    });

    test('are left out when consensus mode is off, as in Quick Start', () => {
        expect(host({ consensus: false }).consensusMode).toBe(false);
        expect(hosted).not.toHaveProperty('allowChat');
    });
});
