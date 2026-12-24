/**
 * @jest-environment jsdom
 *
 * The editor autosaves a draft to localStorage, but nothing read it back.
 * Opening the host editor now asks whether to restore it.
 *
 * Drives the real host button, the real confirm dialog, the real autosave and
 * the real question collection. Only the screen switch and network are faked.
 */

import { QuizGame } from '../../public/js/core/app.js';
import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { addQuestion } from '../../public/js/utils/question-utils.js';
import { APIHelper } from '../../public/js/utils/api-helper.js';
import { dom } from '../../public/js/utils/dom.js';

const KEY = 'quizAutoSave';
const HOUR = 60 * 60 * 1000;

const QUESTIONS = [
    { question: 'MC', type: 'multiple-choice', timeLimit: 40, difficulty: 'hard', explanation: 'why <b>', concepts: ['c1', 'c2'], options: ['a', '<i>b</i>', 'c', 'd', 'e'], correctAnswer: 4, correctIndex: 4 },
    { question: 'MCQ', type: 'multiple-correct', timeLimit: 30, difficulty: 'medium', options: ['a', 'b', 'c', 'd'], correctAnswers: [1, 3], correctIndices: [1, 3] },
    { question: 'TF', type: 'true-false', timeLimit: 20, difficulty: 'easy', options: ['True', 'False'], correctAnswer: false },
    { question: 'Poll', type: 'true-false', timeLimit: 20, difficulty: 'easy', isPoll: true },
    { question: 'Num', type: 'numeric', timeLimit: 30, difficulty: 'medium', correctAnswer: 0, tolerance: 0 },
    { question: 'Ord', type: 'ordering', timeLimit: 30, difficulty: 'medium', options: ['x', 'y', 'z'], correctOrder: [2, 0, 1] },
    { question: '$x^2$ & "q"', type: 'multiple-choice', timeLimit: 30, difficulty: 'medium', options: ['a', 'b', 'c', 'd'], correctIndex: 1, image: '/uploads/pic.png', imageWebp: '/uploads/pic.webp' }
];

describe('restoring the autosaved draft', () => {
    let manager;
    let phone;

    // A freshly loaded page; localStorage is kept
    function loadPage() {
        document.querySelectorAll('.modal').forEach(m => m.remove());
        document.body.innerHTML = `
            <button id="host-btn"></button><div id="host-screen"><input id="quiz-title"></div>
            <div id="questions-container"></div>
            <input type="checkbox" id="use-global-time"><input type="number" id="global-time-limit" value="20">
            <input type="checkbox" id="manual-advancement"><input type="checkbox" id="consensus-mode">`;
        dom.clearCache();
        manager = Object.create(QuizManager.prototype);
        manager.errorHandler = {
            safeExecute: fn => fn(),
            wrapAsyncOperation: fn => fn(),
            safeNetworkOperation: fn => fn()
        };
        manager.mathRenderer = { renderMathJaxForEditor() {}, waitForMathJaxReady() {} };
        manager.fileManager = { registerNewQuiz: jest.fn() };
        const app = Object.create(QuizGame.prototype);
        Object.assign(app, {
            quizManager: manager,
            abortController: new AbortController(),
            settingsManager: {},
            uiManager: {
                showScreen: () => {
                    if (!phone && !document.querySelector('.question-item')) addQuestion();
                }
            }
        });
        app.initializeEventListeners();
    }

    const settle = async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
        await jest.advanceTimersByTimeAsync(1000);
    };
    const openHost = async () => { document.getElementById('host-btn').click(); await settle(); };
    const dialog = () => document.querySelector('.modal[role="dialog"]');
    const answer = async (yes) => {
        dialog().querySelector(yes ? '.btn.primary' : '.btn.secondary').click();
        await settle();
    };
    const stored = () => JSON.parse(localStorage.getItem(KEY));
    const storeDraft = (extra = {}) => localStorage.setItem(KEY, JSON.stringify({
        title: 'Draft', questions: QUESTIONS, timestamp: Date.now(), ...extra
    }));

    beforeEach(() => {
        jest.useFakeTimers();
        localStorage.clear();
        phone = false;
        window.matchMedia = () => ({ matches: phone, addEventListener() {}, addListener() {} });
        loadPage();
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.restoreAllMocks();
        localStorage.clear();
    });

    test('accepting restores the saved questions, answers and settings exactly', async () => {
        await manager.populateQuizBuilder({ title: 'Draft', questions: QUESTIONS, settings: { manualAdvance: true } });
        await settle();
        const before = manager.collectQuestions();
        expect(before).toHaveLength(QUESTIONS.length);
        expect(before.map(q => q.correctIndex ?? q.correctIndices ?? q.correctOrder ?? q.correctAnswer))
            .toEqual([4, [1, 3], false, null, 0, [0, 1, 2], 1]);
        // The editor lists ordering items in their correct sequence
        expect(before[5].options).toEqual(['z', 'x', 'y']);
        manager.autoSaveQuiz();

        loadPage();
        await openHost();
        expect(dialog()).not.toBeNull();
        expect(manager.collectQuestions()).toEqual([]); // nothing restored before the answer
        await answer(true);

        expect(document.getElementById('quiz-title').value).toBe('Draft');
        expect(manager.collectQuestions()).toEqual(before);
        expect(document.getElementById('manual-advancement').checked).toBe(true);
    });

    test('declining discards the draft and leaves the editor empty', async () => {
        storeDraft();
        await openHost();
        await answer(false);
        expect(stored()).toBeNull();
        expect(manager.collectQuestions()).toEqual([]);
    });

    test('asks at most once per page load', async () => {
        storeDraft();
        await openHost();
        await openHost();
        expect(document.querySelectorAll('.modal')).toHaveLength(1);
        await answer(false);
        storeDraft();
        await openHost();
        expect(dialog()).toBeNull();
    });

    test('autosave does not touch the draft while the question is open', async () => {
        storeDraft();
        await openHost();
        document.getElementById('quiz-title').value = 'x';
        manager.autoSaveQuiz();
        expect(stored().title).toBe('Draft');
    });

    test('a quiz opened while the question is open is not replaced', async () => {
        storeDraft();
        await openHost();
        await manager.populateQuizBuilder({ title: 'Other', questions: [QUESTIONS[2]] });
        await answer(true);
        expect(manager.collectQuestions().map(q => q.question)).toEqual(['TF']);
    });

    test.each([
        ['the editor already has a quiz', async () => {
            storeDraft();
            await manager.populateQuizBuilder({ title: 'Other', questions: [QUESTIONS[2]] });
        }],
        ['the draft is older than 24 hours', () => storeDraft({ timestamp: Date.now() - 25 * HOUR })],
        ['the draft has no questions', () => storeDraft({ questions: [] })],
        ['the draft is not a quiz', () => storeDraft({ questions: 'x' })],
        ['the device is a phone', () => { storeDraft(); phone = true; }],
        ['there is no draft', () => {}]
    ])('does not ask when %s', async (_name, arrange) => {
        await arrange();
        await openHost();
        expect(dialog()).toBeNull();
    });

    test('a successful server save clears the draft, a failed one keeps it', async () => {
        storeDraft();
        const reply = (ok, body) => jest.spyOn(APIHelper, 'fetchAPI')
            .mockResolvedValue({ ok, status: ok ? 200 : 400, json: async () => body });
        const save = async () => {
            manager.pendingSave = { title: 'Draft', questions: [], settings: {}, filename: null };
            manager.scheduleAutoSave();
            await manager.confirmSave('');
        };

        reply(false, { error: 'no' });
        await save();
        expect(stored()).not.toBeNull();

        const saved = jest.fn();
        document.addEventListener('editorAutosaveDone', saved);
        document.getElementById('quiz-title').value = 'Draft';
        reply(true, { filename: 'd.json', title: 'Draft' });
        await save();
        await jest.advanceTimersByTimeAsync(60000);
        document.removeEventListener('editorAutosaveDone', saved);
        expect(stored()).toBeNull();
        expect(saved).toHaveBeenCalledTimes(1); // the header stamp still updates
    });

    test('an edit made while the save is under way stays in the draft', async () => {
        await manager.populateQuizBuilder({ title: 'Draft', questions: [QUESTIONS[2]] });
        await settle();
        manager.pendingSave = { title: 'Draft', questions: manager.collectQuestions(), settings: {}, filename: null };
        jest.spyOn(APIHelper, 'fetchAPI').mockImplementation(async () => {
            document.querySelector('.question-text').value = 'Edited';
            manager.scheduleAutoSave();
            return { ok: true, status: 200, json: async () => ({ filename: 'd.json', title: 'Draft' }) };
        });

        await manager.confirmSave('');
        await jest.advanceTimersByTimeAsync(60000);
        expect(stored().questions[0].question).toBe('Edited');
    });

    test('asks before the first edit when the editor was opened by the tutorial', async () => {
        storeDraft();
        addQuestion(); // showScreen('host-screen') without the host button
        document.getElementById('quiz-title').focus();
        await settle();
        expect(dialog()).not.toBeNull();
    });
});
