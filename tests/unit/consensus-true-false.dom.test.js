/**
 * @jest-environment jsdom
 *
 * Consensus mode votes by option index. A true-false question has no options
 * array, so every proposal was refused as an invalid answer and the client had
 * no proposal bars to draw. Index 0 is true and index 1 is false.
 *
 * Real Game and ConsensusFlowService; the emitted distribution is passed to the
 * real ConsensusManager.
 */

import { ConsensusManager } from '../../public/js/game/modules/consensus-manager.js';

const { Game } = require('../../services/game');
const { ConsensusFlowService } = require('../../services/consensus-flow-service');
const { createFakeIo, createFakeLogger } = require('./helpers/socket-fakes');

const CONFIG = {
    LIMITS: { MAX_PLAYER_NAME_LENGTH: 20 },
    SCORING: { BASE_POINTS: 100, DIFFICULTY_MULTIPLIERS: { easy: 1, medium: 2, hard: 3 } }
};

function setup(question) {
    const logger = createFakeLogger();
    const io = createFakeIo();
    const game = new Game('h', {
        title: 'T', consensusMode: true, consensusThreshold: '66',
        questions: [{ type: 'true-false', question: 'Q', difficulty: 'easy', timeLimit: 20, ...question }]
    }, logger, CONFIG, { MAX_PLAYERS_PER_GAME: 50 });
    game.addPlayer('p1', 'Ana');
    game.addPlayer('p2', 'Bo');
    game.currentQuestion = 0;
    game.gameState = 'question';
    const service = new ConsensusFlowService(logger, {});
    return {
        propose: (id, answer) => service.handleProposalSubmission(id, answer, game, {}, io),
        lock: () => service.lockConsensus(game, io).result,
        lastUpdate: () => io.toEmits.filter(e => e.event === 'proposal-update').pop().data
    };
}

describe('true-false questions in consensus mode', () => {
    test.each([
        [true, 0, true], [true, 1, false],
        [false, 0, false], [false, 1, true],
        ['true', 0, true], ['false', 1, true]
    ])('correct answer %p, team votes %i: correct is %p', (correctAnswer, vote, isCorrect) => {
        const { propose, lock } = setup({ correctAnswer });
        expect(propose('p1', vote)).toMatchObject({ success: true });
        expect(propose('p2', vote)).toMatchObject({ success: true });
        expect(lock()).toMatchObject({ answer: vote, isCorrect, teamPoints: isCorrect ? 150 : 0 });
    });

    test('an index other than 0 and 1 is refused', () => {
        expect(setup({ correctAnswer: true }).propose('p1', 2)).toMatchObject({ success: false });
    });

    test.each([[{}], [{ correctAnswer: false }]])('a poll earns no team points (%p)', (extra) => {
        const { propose, lock } = setup({ isPoll: true, ...extra });
        propose('p1', 1);
        propose('p2', 1);
        expect(lock()).toMatchObject({ answer: 1, isCorrect: false, teamPoints: 0 });
    });

    describe('bars', () => {
        function client(isHost) {
            document.body.innerHTML = '<div id="proposal-distribution"></div><div id="host-proposal-grid"></div>';
            const emit = jest.fn();
            const manager = new ConsensusManager({
                // question-start for a true-false question carries no options
                getGameState: () => ({ isHost, currentQuestion: { type: 'true-false', options: undefined } })
            }, { socket: { emit } });
            manager.initialize({ threshold: 66 });
            manager.bindEventListeners();
            return { manager, emit };
        }
        const texts = selector => [...document.querySelectorAll(selector)].map(el => el.textContent);

        test('the player sees both answers and proposes by clicking one', () => {
            const { propose, lastUpdate } = setup({ correctAnswer: false });
            const { manager, emit } = client(false);
            propose('p1', 1);
            manager.handleProposalUpdate(lastUpdate());

            // Untranslated in the test environment: the key is returned as is
            expect(texts('.proposal-bar-text')).toEqual(['true_display', 'false_display']);
            expect(texts('.proposal-count')).toEqual(['0', '1']);

            document.querySelectorAll('.proposal-bar')[1].onclick();
            expect(emit).toHaveBeenCalledWith('propose-answer', { answer: 1 });
        });

        test('the host sees who proposed what', () => {
            const { propose, lastUpdate } = setup({ correctAnswer: false });
            const { manager } = client(true);
            propose('p1', 1);
            manager.handleProposalUpdate(lastUpdate());
            expect(texts('.host-proposal-text')).toEqual(['true_display', 'false_display']);
            expect(texts('.host-proposal-players').map(t => t.trim())).toEqual(['-', 'Ana']);
        });
    });
});
