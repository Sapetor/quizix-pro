/**
 * @jest-environment jsdom
 *
 * Practice mode end to end on the client: the real GameManager, PowerUpManager,
 * TimerManager and event bus on the markup of index.html, driven by the real
 * practice session. Only the network, MathJax and the screen switch are absent.
 */

const fs = require('fs');
const path = require('path');

const page = document.createElement('div');
page.innerHTML = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const INDEX_BODY = page.querySelector('#player-game-screen').outerHTML;

import { GameManager } from '../../public/js/game/game-manager.js';
import { PracticeModeManager } from '../../public/js/practice/practice-mode-manager.js';
import { APIHelper } from '../../public/js/utils/api-helper.js';
import { dom } from '../../public/js/utils/dom.js';

let practice;
let gameManager;

/** Let the event bus deliver everything it has queued (it dispatches in microtasks). */
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

async function start(question) {
    jest.spyOn(APIHelper, 'fetchAPIJSON').mockResolvedValue({
        title: 'T', powerUpsEnabled: true, questions: [{ question: 'Q1', timeLimit: 30, ...question }]
    });
    gameManager = new GameManager(null, { showScreen() {} }, null);
    practice = new PracticeModeManager(gameManager, { showScreen() {} });
    await practice.startPracticeMode('t.json');
    await flush();
}

beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }); // the event bus needs the real one
    localStorage.clear();
    dom.clearCache();
    document.body.innerHTML = INDEX_BODY;
});

afterEach(() => {
    practice.cleanup();
    jest.useRealTimers();
    jest.restoreAllMocks();
});

const MC = { type: 'multiple-choice', options: ['a', 'b', 'c', 'd'] };

describe('practice 50-50 on screen', () => {
    const hidden = () => [...document.querySelectorAll('#player-multiple-choice .player-option')]
        .flatMap((option, i) => option.classList.contains('power-up-hidden') ? [i] : []);

    test.each([
        ['correctIndex', { correctIndex: 2 }],
        ['correctAnswer', { correctAnswer: 2 }]
    ])('hides the options the session chose, for a question with %s', async (_field, answer) => {
        await start({ ...MC, ...answer });
        // The session picks 0 and 1; anything that picks again on its own differs
        jest.spyOn(practice.gameSession, 'calculateHiddenOptions').mockReturnValue([0, 1]);
        jest.spyOn(Math, 'random').mockReturnValue(0);

        gameManager.getPowerUpManager().usePowerUp('fifty-fifty');
        await flush();

        expect(hidden()).toEqual([0, 1]);
    });

    test('never hides the correct option of a correctIndex question', async () => {
        for (let n = 0; n < 20; n++) {
            document.body.innerHTML = INDEX_BODY;
            dom.clearCache();
            await start({ ...MC, correctIndex: 2 });
            gameManager.getPowerUpManager().usePowerUp('fifty-fifty');
            await flush();
            expect(hidden()).toHaveLength(2);
            expect(hidden()).not.toContain(2);
            practice.cleanup();
        }
    });
});
