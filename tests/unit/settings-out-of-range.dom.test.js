/**
 * @jest-environment jsdom
 *
 * The number inputs of the editor accept values that the save and host-join
 * schemas reject ("same time for all" of 3 s, a question time of 400, a
 * discussion time of 5, a negative tolerance). The save failed with only
 * "Validation failed". Values are kept in range, and any refusal that is left
 * names the field.
 */

import { QuizManager } from '../../public/js/quiz/quiz-manager.js';
import { QuizGame } from '../../public/js/core/app.js';
import { createQuestionElement } from '../../public/js/utils/question-utils.js';
import { openQuizSettingsModal, closeQuizSettingsModal } from '../../public/js/utils/globals.js';
import { APIHelper } from '../../public/js/utils/api-helper.js';
import { toastNotifications } from '../../public/js/utils/toast-notifications.js';
import { dom } from '../../public/js/utils/dom.js';

const { saveQuizSchema, hostJoinSchema, validateBody } = require('../../services/validation-schemas');

const byId = id => document.getElementById(id);

function numericQuestion() {
    const el = createQuestionElement();
    byId('questions-container').appendChild(el);
    el.querySelector('.question-text').value = 'Q';
    el.querySelector('.question-type').value = 'numeric';
    el.querySelector('.numeric-answer').value = '7';
    return el;
}

describe('out-of-range settings', () => {
    let manager;
    const save = () => saveQuizSchema.safeParse({
        title: 'T', questions: manager.collectQuestions(), settings: manager.collectSettings()
    });

    beforeEach(() => {
        dom.clearCache();
        document.body.innerHTML = `
            <div id="questions-container"></div>
            <input type="checkbox" id="use-global-time">
            <input type="number" id="global-time-limit" value="20">
            <input type="number" id="discussion-time" value="30">
            <input type="number" id="time-bonus-threshold" value="0">
            <div id="quiz-settings-modal">
                <input type="checkbox" id="modal-use-global-time">
                <input type="number" id="modal-global-time-limit">
                <input type="number" id="modal-discussion-time">
                <input type="number" id="modal-time-bonus-threshold">
            </div>
            <input type="checkbox" id="qs-use-global-time" checked>
            <input type="number" id="qs-global-time" value="3">
            <input type="number" id="qs-discussion-time" value="5">
        `;
        manager = Object.create(QuizManager.prototype);
    });

    afterEach(() => jest.restoreAllMocks());

    test('question time and tolerance', () => {
        const el = numericQuestion();
        el.querySelector('.question-time-limit').value = '400';
        el.querySelector('.numeric-tolerance').value = '-1';

        const result = save();
        expect(result.error?.issues.map(i => i.path.join('.')) ?? []).toEqual([]);
        expect(result.data.questions[0]).toMatchObject({ timeLimit: 300, tolerance: 0 });

        el.querySelector('.question-time-limit').value = '2';
        expect(save().data.questions[0].timeLimit).toBe(5);
    });

    test('same time for all, discussion time and time bonus threshold typed inline', () => {
        numericQuestion();
        byId('use-global-time').checked = true;
        byId('global-time-limit').value = '3';
        byId('discussion-time').value = '5';
        byId('time-bonus-threshold').value = '-4';

        const result = save();
        expect(result.error?.issues.map(i => i.path.join('.')) ?? []).toEqual([]);
        expect(result.data.questions[0].timeLimit).toBe(5);
        expect(result.data.settings).toMatchObject({
            globalTimeLimit: 5, discussionTime: 10, scoringConfig: { timeBonusThreshold: 0 }
        });
    });

    test('an empty field still falls back to its default', () => {
        numericQuestion().querySelector('.question-time-limit').value = '';
        byId('global-time-limit').value = '';
        byId('discussion-time').value = '';
        const { data } = save();
        expect(data.questions[0].timeLimit).toBe(30);
        expect(data.settings).toMatchObject({ globalTimeLimit: 20, discussionTime: 30 });
    });

    test('closing the settings modal writes the values that will be saved', () => {
        openQuizSettingsModal();
        byId('modal-global-time-limit').value = '900';
        byId('modal-discussion-time').value = '5';
        byId('modal-time-bonus-threshold').value = '-4';
        closeQuizSettingsModal();

        expect(byId('global-time-limit').value).toBe('300');
        expect(byId('discussion-time').value).toBe('10');
        expect(byId('time-bonus-threshold').value).toBe('0');
    });

    test('quick start sends times the host-join schema accepts', () => {
        const panel = QuizGame.prototype._collectQuickStartSettings();
        const quiz = {
            title: 'T',
            questions: [{ type: 'numeric', question: 'Q', correctAnswer: 1, timeLimit: panel.questionTime }],
            questionTime: panel.questionTime,
            discussionTime: panel.discussionTime
        };
        const result = hostJoinSchema.safeParse({ quiz });
        expect(result.error?.issues.map(i => i.path.join('.')) ?? []).toEqual([]);
    });

    test('a refusal by the server names the field', async () => {
        const error = jest.spyOn(toastNotifications, 'error').mockImplementation(() => {});
        jest.spyOn(APIHelper, 'fetchAPI').mockImplementation(async (url, { body }) => {
            let reply;
            const res = { status: code => ({ json: data => { reply = { ok: false, status: code, json: async () => data }; } }) };
            validateBody(saveQuizSchema)({ body: JSON.parse(body) }, res, () => { throw new Error('accepted'); });
            return reply;
        });
        manager.pendingSave = {
            title: 'T',
            questions: [
                { type: 'numeric', question: 'Q', correctAnswer: 1 },
                { type: 'numeric', question: 'Q', correctAnswer: 1, timeLimit: 400 }
            ],
            settings: { discussionTime: 5 },
            filename: null
        };

        await manager.confirmSave('');

        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toMatch(/Validation failed/);
        expect(error.mock.calls[0][0]).toMatch(/2.*timeLimit/);
        expect(error.mock.calls[0][0]).toMatch(/discussionTime/);
    });

    test('a refusal whose details are a text keeps the message of the server', async () => {
        const error = jest.spyOn(toastNotifications, 'error').mockImplementation(() => {});
        // The terminal error handler of server.js, for a body over the size limit
        jest.spyOn(APIHelper, 'fetchAPI').mockResolvedValue({
            ok: false, status: 413, json: async () => ({ error: 'Request failed', details: 'request entity too large' })
        });
        manager.pendingSave = { title: 'T', questions: [], settings: {}, filename: null };

        await manager.confirmSave('');

        expect(error.mock.calls).toEqual([['Request failed']]);
    });
});
