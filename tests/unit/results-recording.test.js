/**
 * What a saved result records about each question besides the answers.
 *
 * An empty answer slot is ambiguous: the student may have seen the question and
 * not answered, joined later, or been offline. The analytics need to tell them
 * apart, and nothing can reconstruct it after the game.
 */

const mockSaved = [];
jest.mock('../../services/atomic-write', () => ({
    atomicWriteFile: jest.fn(async (_path, text) => { mockSaved.push(JSON.parse(text)); })
}));

const { GameSessionService } = require('../../services/game-session-service');
const { PlayerManagementService } = require('../../services/player-management-service');
const { QuestionFlowService } = require('../../services/question-flow-service');
const { createFakeSocket, createFakeIo, createFakeLogger } = require('./helpers/socket-fakes');

const CONFIG = {
    LIMITS: { MAX_PLAYER_NAME_LENGTH: 20 },
    TIMING: {},
    SCORING: { BASE_POINTS: 100, MAX_BONUS_TIME: 10000, TIME_BONUS_DIVISOR: 10, DIFFICULTY_MULTIPLIERS: { easy: 1, medium: 2, hard: 3 } }
};
const MC = { type: 'multiple-choice', question: 'Q', options: ['A', 'B', 'C', 'D'], correctAnswer: 1, timeLimit: 20 };

let sessions, players, flow, io, game;

beforeEach(() => {
    jest.useFakeTimers();
    mockSaved.length = 0;
    io = createFakeIo();
    sessions = new GameSessionService(createFakeLogger(), CONFIG);
    players = new PlayerManagementService(createFakeLogger(), CONFIG);
    flow = new QuestionFlowService(createFakeLogger(), sessions);
    game = sessions.createGame('host', {
        title: 'T', powerUpsEnabled: true,
        questions: [MC, { type: 'numeric', question: 'N', correctAnswer: 5, tolerance: 0, timeLimit: 20 }, MC, MC]
    });
    game.startTime = new Date().toISOString();
});

afterEach(() => {
    game.clearTimers();
    jest.clearAllTimers();
    jest.useRealTimers();
});

const join = (id, name) => players.handlePlayerJoin(id, game.pin, name, game, createFakeSocket(id), io);
function start(index) {
    game.currentQuestion = index;
    sessions.startQuestion(game, io);
}
async function saved() {
    await game.saveResults();
    return mockSaved[0];
}

test('records who was shown each question, and how the question ended', async () => {
    join('a', 'Ana');
    join('b', 'Ben');

    start(0); // time runs out
    jest.advanceTimersByTime(20000);

    players.handlePlayerDisconnect('b', game, io);
    start(1); // Ben is offline; Cleo joins late; the host ends the round
    jest.advanceTimersByTime(4000);
    join('c', 'Cleo');
    jest.advanceTimersByTime(2000);
    flow.endQuestionEarly(game, io, 'host');
    jest.advanceTimersByTime(1000);

    start(2); // Ben is back in the middle of it, and everybody answers
    const { sessionToken } = [...game.players.values()].find(p => p.name === 'Ben');
    players.handlePlayerRejoin('b2', game.pin, sessionToken, game, createFakeSocket('b2'), io, flow);
    jest.advanceTimersByTime(3000);
    ['a', 'b2', 'c'].forEach(id => game.submitAnswer(id, 1, 'multiple-choice'));
    flow.endQuestionEarly(game, io);
    jest.advanceTimersByTime(1000);

    start(3); // the host stops the quiz
    jest.advanceTimersByTime(500);
    game.endQuestion();

    const { schemaVersion, results, questions } = await saved();
    expect(schemaVersion).toBe(2);
    expect(Object.fromEntries(results.map(p => [p.name, p.shown])))
        .toEqual({ Ana: [0, 1, 2, 3], Ben: [0, 2, 3], Cleo: [1, 2, 3] });
    expect(questions.map(q => [q.endedBy, q.openMs])).toEqual([
        ['timeout', 20000], ['host', 6000], ['all-answered', 3000], ['aborted', 500]
    ]);
});

test('a question is not shown to a player who is offline all along', async () => {
    join('a', 'Ana');
    join('b', 'Ben');
    start(0);
    players.handlePlayerDisconnect('b', game, io);
    start(1);
    const { results } = await saved();
    expect(results.map(p => p.shown)).toEqual([[0, 1], [0]]);
});

test('records 50-50 with its question and a tolerance of 0', async () => {
    join('a', 'Ana');
    start(0);
    game.usePowerUp('a', 'fifty-fifty');
    start(2);
    const { results, questions } = await saved();
    expect(results[0].fiftyFiftyOn).toBe(0);
    expect(questions.map(q => q.tolerance)).toEqual([undefined, 0, undefined, undefined]);
});

test('questions that never ran have no ending, and a rematch starts clean', async () => {
    join('a', 'Ana');
    start(0);
    jest.advanceTimersByTime(20000);
    game.reset();
    start(1);
    jest.advanceTimersByTime(20000);
    const { results, questions } = await saved();
    expect(results[0].shown).toEqual([1]);
    expect(questions.map(q => q.endedBy)).toEqual([undefined, 'timeout', undefined, undefined]);
});

test('the final concept mastery of a player skips questions that never reached them', () => {
    game.quiz.questions = [{ ...MC, concepts: ['x'] }, { ...MC, concepts: ['x', 'y'] }, { ...MC, concepts: ['z'] }];
    join('a', 'Ana');
    start(0);
    game.submitAnswer('a', 1, 'multiple-choice');
    start(1); // shown, no answer
    const { concepts } = game.calculatePlayerConceptMastery('a');
    expect(concepts.map(c => [c.name, c.correct, c.total])).toEqual([['y', 0, 1], ['x', 1, 2]]);
});
