import { GameEngineManager, type GameState, type IPlayer } from '../engine/interfaces';
import { LudoRuleset } from '../engine/ludo';
import { UnoRuleset } from '../engine/uno';
import { botChatterFor, botReplyTo, chooseBotAction, fallbackAction, getBotActor } from '../engine/bots';

const people = (...ids: string[]): IPlayer[] => ids.map(id => ({ id, name: id, isBot: id.startsWith('bot') }));

function unoGame(players: IPlayer[]) {
  const ruleset = new UnoRuleset();
  const engine = new GameEngineManager(ruleset);
  engine.initGame(players, { gameId: `uno-${Math.random()}` }, 11);
  return { ruleset, state: engine.getCurrentState() as GameState };
}

describe('UNO bots', () => {
  it('call UNO before playing their second-to-last card (most of the time)', () => {
    const { ruleset, state } = unoGame(people('bot-a', 'human'));
    state.activePlayerId = 'bot-a';
    state.turnIndex = 0;
    state.gameSpecificState.currentColor = 'red';
    state.gameSpecificState.currentCard = { color: 'red', value: '5' };
    state.gameSpecificState.hands['bot-a'] = [{ color: 'red', value: '7' }, { color: 'blue', value: '2' }];
    expect(chooseBotAction(state, 'bot-a', ruleset, () => 0.1)?.type).toBe('DECLARE_UNO');
    state.gameSpecificState.unoDeclared['bot-a'] = true;
    expect(chooseBotAction(state, 'bot-a', ruleset, () => 0.1)).toMatchObject({ type: 'PLAY_CARD', payload: { cardIndex: 0 } });
  });

  it('catch a person who forgot to call UNO', () => {
    const { ruleset, state } = unoGame(people('human', 'bot-a'));
    state.activePlayerId = 'human';
    state.gameSpecificState.hands.human = [{ color: 'green', value: '3' }];
    state.gameSpecificState.unoDeclared.human = false;
    expect(getBotActor(state)).toBe('bot-a');
    expect(chooseBotAction(state, 'bot-a', ruleset)).toMatchObject({ type: 'CHALLENGE_UNO', payload: { targetPlayerId: 'human' } });
  });

  it('pick the colour they hold most when playing a wild', () => {
    const { ruleset, state } = unoGame(people('bot-a', 'human'));
    state.activePlayerId = 'bot-a';
    state.turnIndex = 0;
    state.gameSpecificState.currentColor = 'red';
    state.gameSpecificState.currentCard = { color: 'red', value: '5' };
    state.gameSpecificState.hands['bot-a'] = [
      { color: 'wild', value: 'wild' }, { color: 'blue', value: '1' }, { color: 'blue', value: '8' }, { color: 'green', value: '4' },
    ];
    const action = chooseBotAction(state, 'bot-a', ruleset, () => 0);
    expect(action).toMatchObject({ type: 'PLAY_CARD', payload: { cardIndex: 0, selectedColor: 'blue' } });
  });
});

describe('Ludo bots', () => {
  it('prefer capturing an opponent over a quiet move', () => {
    const ruleset = new LudoRuleset();
    const engine = new GameEngineManager(ruleset);
    engine.initGame(people('bot-a', 'human'), { gameId: 'ludo-capture', maxPlayers: 4 }, 3);
    const state = engine.getCurrentState() as GameState;
    state.subState = 'WAITING_FOR_TOKEN_MOVE';
    state.gameSpecificState.lastRoll = 3;
    state.gameSpecificState.tokens['bot-a'] = [2, 20, -1, -1];
    state.gameSpecificState.tokens.human = [23, -1, -1, -1];
    expect(chooseBotAction(state, 'bot-a', ruleset, () => 0)).toMatchObject({ type: 'MOVE_TOKEN', payload: { tokenIndex: 1 } });
  });
});

describe('timeouts and table talk', () => {
  it('the timeout move for UNO is a draw', () => {
    const { ruleset, state } = unoGame(people('human', 'bot-a'));
    state.activePlayerId = 'human';
    expect(fallbackAction(state, 'human', ruleset)?.type).toBe('DRAW_CARD');
  });

  it('bots answer when named or wished luck, never when ignored', () => {
    const bots = [{ id: 'bot-1', name: 'Bot Felix' }, { id: 'bot-2', name: 'Bot Maya' }];
    expect(botReplyTo('thanks felix, good trade', bots, () => 0)?.botId).toBe('bot-1');
    expect(botReplyTo('gl everyone', bots, () => 0)?.text).toBeTruthy();
    expect(botReplyTo('brb getting water', bots, () => 0)).toBeNull();
  });

  it('a bot reacts at most once in a while', () => {
    const state = { gameId: 'chatter', players: people('bot-a', 'human'), status: 'ACTIVE', gameSpecificState: {} } as unknown as GameState;
    const captured = [{ type: 'TOKEN_CAPTURED', playerId: 'bot-a', payload: { capturedBy: 'human' } }];
    expect(botChatterFor(state, captured, 100_000, () => 0)?.botId).toBe('bot-a');
    expect(botChatterFor(state, captured, 110_000, () => 0)).toBeNull();
  });
});
