/**
 * @jest-environment jsdom
 *
 * app.js creates GameManager before SocketManager and hands the latter over
 * with setSocketManager(). The consensus and discussion managers kept the null
 * from the constructor, so a proposal, Lock Consensus, a quick response and a
 * chat message were never sent.
 */

import { GameManager } from '../../public/js/game/game-manager.js';
import { ConsensusManager } from '../../public/js/game/modules/consensus-manager.js';
import { DiscussionManager } from '../../public/js/game/modules/discussion-manager.js';

const { validateSocketEvent } = require('../../services/validation-schemas');

test('consensus actions reach the socket set after construction', () => {
    document.body.innerHTML = '<button id="lock-consensus-btn"></button>';
    const stateManager = { getGameState: () => ({ isHost: false }) };
    const gameManager = Object.create(GameManager.prototype);
    gameManager.consensusManager = new ConsensusManager(stateManager, null);
    gameManager.discussionManager = new DiscussionManager(stateManager, null);
    const emit = jest.fn();

    gameManager.setSocketManager({ socket: { emit } });
    gameManager.initializeConsensusMode({ enabled: true, threshold: 66, allowChat: true });
    gameManager.consensusManager.submitProposal(1);
    document.getElementById('lock-consensus-btn').click();
    gameManager.discussionManager.sendQuickResponse('agree');
    gameManager.discussionManager.sendChatMessage('hello');

    expect(emit.mock.calls.map(([event]) => event))
        .toEqual(['propose-answer', 'lock-consensus', 'send-quick-response', 'send-chat-message']);
    // The server accepts each payload as it arrives (socket.io sends JSON)
    emit.mock.calls.filter(([, data]) => data).forEach(([event, data]) => {
        const { valid, errors } = validateSocketEvent(event, JSON.parse(JSON.stringify(data)));
        expect({ event, valid, errors }).toEqual({ event, valid: true, errors: undefined });
    });
});
