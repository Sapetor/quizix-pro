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
import { modalFeedback } from '../../public/js/utils/modal-feedback.js';
import QuestionTypeRegistry from '../../public/js/utils/question-type-registry.js';

const { QuestionTypeService } = require('../../services/question-type-service.js');
const { ScoringService } = require('../../services/scoring-service.js');
const { QuestionFlowService } = require('../../services/question-flow-service.js');

let practice;
let gameManager;

/** Let the event bus deliver everything it has queued (it dispatches in microtasks). */
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

async function start(...questions) {
    jest.spyOn(APIHelper, 'fetchAPIJSON').mockResolvedValue({
        title: 'T', powerUpsEnabled: true, questions: questions.map(q => ({ question: 'Q1', timeLimit: 30, ...q }))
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

describe('practice scores like the server', () => {
    const ORDER = { type: 'ordering', options: ['a', 'b', 'c', 'd'], correctOrder: [0, 1, 2, 3], difficulty: 'easy' };

    test.each([
        [[0, 1, 2, 3]], [[0, 1, 3, 2]], [[3, 2, 1, 0]], [[0, 1]], [null]
    ])('ordering answer %j gets the same fraction', (answer) => {
        expect(QuestionTypeRegistry.scoreAnswer('ordering', answer, ORDER.correctOrder))
            .toBe(QuestionTypeService.scoreAnswer('ordering', answer, ORDER.correctOrder));
    });

    test.each([
        ['all in place', [0, 1, 2, 3], 1100, 'showCorrect', 1],
        ['half in place', [0, 1, 3, 2], 550, 'showPartial', 0],
        ['none in place', [3, 2, 1, 0], 0, 'showIncorrect', 0]
    ])('ordering with %s: points, message and correct count', async (_name, answer, points, message, correct) => {
        await start(ORDER);
        ['showCorrect', 'showPartial', 'showIncorrect'].forEach(m => jest.spyOn(modalFeedback, m).mockImplementation(() => {}));
        const ended = jest.fn();
        practice.eventBus.on('game-end', ended);
        jest.spyOn(practice.gameSession, 'getAndConsumeDoublePoints').mockReturnValue(1);
        practice.gameSession.questionStartTime = performance.now(); // full time bonus: 100 + 1000

        practice.gameSession.submitAnswer(answer);
        await flush();

        expect(practice.gameSession.playerScore).toBe(points);
        const shown = ['showCorrect', 'showPartial', 'showIncorrect'].filter(m => modalFeedback[m].mock.calls.length);
        expect(shown).toEqual([message]);

        practice.gameSession.nextQuestion();
        await flush();
        expect(ended.mock.calls[0][0].correctAnswers).toBe(correct);
    });

    test('a numeric tolerance of 0 accepts only the exact answer', async () => {
        await start({ type: 'numeric', correctAnswer: 5, tolerance: 0 });
        practice.gameSession.submitAnswer(5.05);
        expect(practice.gameSession.playerAnswers[0].isCorrect).toBe(false);
    });

    test.each([
        ['multiple-choice', { ...MC, correctIndex: 1, correctAnswer: 2 }],
        ['multiple-choice, correctAnswer only', { ...MC, correctAnswer: 2 }],
        ['multiple-correct', { ...MC, type: 'multiple-correct', correctIndices: [1], correctAnswers: [2] }],
        ['multiple-correct, correctAnswers only', { ...MC, type: 'multiple-correct', correctAnswers: [2] }],
        ['numeric', { type: 'numeric', correctAnswer: 5 }],
        ['ordering', ORDER]
    ])('%s reads the same answer key', async (_name, question) => {
        await start(question);
        expect(practice.gameSession.getCorrectAnswer(question))
            .toEqual(ScoringService.getCorrectAnswerKey(question, question.type));
    });
});

test('Extend Time adds the same 10 s to the countdown and to the deadline', async () => {
    await start({ ...MC, correctAnswer: 1 });

    gameManager.getPowerUpManager().usePowerUp('extend-time');
    await flush();

    expect(gameManager.timerManager.timeRemaining).toBe(40000);
    jest.advanceTimersByTime(39000);
    expect(document.getElementById('player-timer').textContent).toBe('1');
    expect(practice.gameSession.phase).toBe('question');
    jest.advanceTimersByTime(1000);
    expect(practice.gameSession.phase).toBe('revealing');
});

describe('practice events carry what the shared UI reads', () => {
    /** The player-result a live game sends for the same question and answer. */
    function serverResult(question, answer) {
        const sent = [];
        const service = new QuestionFlowService({ debug() {} }, null);
        service.emitPlayerResults({
            quiz: { questions: [question] },
            currentQuestion: 0,
            players: new Map([['p', { score: 0, answers: [{ answer, isCorrect: true, points: 0 }] }]])
        }, { to: () => ({ emit: (_event, data) => sent.push(data) }) });
        return sent[0];
    }

    test.each([
        ['multiple-choice', { ...MC, correctAnswer: 1, explanation: 'Because' }, 1],
        ['multiple-correct', { ...MC, type: 'multiple-correct', correctAnswers: [0, 2] }, [0, 2]]
    ])('player-result for %s', async (_name, question, answer) => {
        await start(question);
        const received = jest.fn();
        practice.eventBus.on('player-result', received);

        practice.gameSession.submitAnswer(answer);
        await flush();

        const { explanation, questionType, correctAnswers } = serverResult(question, answer);
        expect(received.mock.calls[0][0]).toMatchObject({ explanation, questionType });
        expect(received.mock.calls[0][0].correctAnswers).toEqual(correctAnswers);
    });

    test('the correct boxes of a multiple-correct question are highlighted', async () => {
        await start({ ...MC, type: 'multiple-correct', correctAnswers: [0, 2] });
        practice.gameSession.submitAnswer([0, 1]);
        await flush();
        jest.advanceTimersByTime(500);

        const boxes = [...document.querySelectorAll('#player-multiple-correct .checkbox-option')];
        expect(boxes.flatMap((b, i) => b.classList.contains('correct-answer') ? [i] : [])).toEqual([0, 2]);
    });

    test('question-start includes the video', async () => {
        await start({ ...MC, correctAnswer: 1, video: 'videos/q1.mp4' });
        expect(gameManager.stateManager.getGameState().currentQuestion.video).toBe('videos/q1.mp4');
    });
});

describe('polls in the practice results', () => {
    const POLL = { ...MC, isPoll: true };
    const stats = () => [...document.querySelectorAll('#practice-results .stat-value')].map(el => el.textContent);

    async function play(...questions) {
        document.body.insertAdjacentHTML('beforeend', '<div id="practice-results" class="hidden"></div>');
        await start(...questions);
        for (let i = 0; i < questions.length; i++) {
            practice.gameSession.submitAnswer(1);
            practice.gameSession.nextQuestion();
            await flush();
        }
    }

    test('do not lower the accuracy', async () => {
        await play({ ...MC, correctIndex: 1 }, POLL, { ...MC, correctIndex: 2 });
        expect(stats().slice(0, 2)).toEqual(['1/2', '50%']);
    });

    test('a quiz with only polls shows no accuracy', async () => {
        await play(POLL, POLL);
        expect(stats()).toHaveLength(1); // the time
    });
});
