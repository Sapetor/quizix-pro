/**
 * @jest-environment jsdom
 *
 * The team score, the proposal bars and the enabled Lock Consensus button of
 * one consensus game stayed on screen when the next game started in the same
 * page. The bars could still be clicked before its first question.
 */

import { ConsensusManager } from '../../public/js/game/modules/consensus-manager.js';

const byId = id => document.getElementById(id);

function playUntilLocked(isHost) {
    document.body.innerHTML = `
        <div id="proposal-distribution"></div><div id="host-proposal-grid"></div>
        <span id="consensus-percent">0%</span>
        <span id="player-team-score">0</span><span id="host-team-score">0</span>
        <button id="lock-consensus-btn" disabled></button>`;
    const manager = new ConsensusManager({
        getGameState: () => ({ isHost, currentQuestion: { type: 'true-false' } })
    }, null);
    manager.initialize({ threshold: 66 });
    manager.handleProposalUpdate({
        proposals: { 0: { count: 1, players: ['Ana'] } }, consensusPercent: 100, leadingAnswer: 0, totalPlayers: 1
    });
    expect(byId('lock-consensus-btn').disabled).toBe(false);
    manager.showConsensusReached({ answer: 0, isCorrect: true, teamPoints: 300, totalTeamScore: 300 });
    return manager;
}

test('Lock Consensus is disabled once the consensus is locked', () => {
    playUntilLocked(true);
    expect(byId('lock-consensus-btn').disabled).toBe(true);
});

test.each([[true], [false]])('leaving the game clears what it displayed (host: %p)', (isHost) => {
    const manager = playUntilLocked(isHost);
    manager.reset();
    manager.initialize({ threshold: 66 });

    expect(byId('proposal-distribution').children).toHaveLength(0);
    expect(byId('host-proposal-grid').children).toHaveLength(0);
    expect(byId('consensus-percent').textContent).toBe('0%');
    expect(byId('player-team-score').textContent).toBe('0');
    expect(byId('host-team-score').textContent).toBe('0');
    expect(byId('lock-consensus-btn').disabled).toBe(true);
});
