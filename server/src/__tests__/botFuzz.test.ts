import { GameEngineManager, type GameState, type IGameRuleset, type IPlayer } from '../engine/interfaces';
import { LudoRuleset } from '../engine/ludo';
import { UnoRuleset } from '../engine/uno';
import { MonopolyRuleset } from '../engine/monopoly';
import { SnakesLaddersRuleset } from '../engine/snakesLadders';
import { chooseBotAction, fallbackAction, getBotActor } from '../engine/bots';

/** Small seeded generator so a failing game can be replayed exactly. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bots = (count: number): IPlayer[] =>
  Array.from({ length: count }, (_, index) => ({ id: `bot-${index}`, name: `Bot ${index}`, isBot: true }));

function invariants(state: GameState, totalUnoCards: number) {
  const data = state.gameSpecificState;
  if (state.gameType === 'UNO') {
    const inHands = Object.values<any[]>(data.hands).reduce((sum, hand) => sum + hand.length, 0);
    expect(inHands + data.deck.length + data.discardPile.length).toBe(totalUnoCards);
    expect(['red', 'green', 'blue', 'yellow']).toContain(data.currentColor);
  }
  if (state.gameType === 'MONOPOLY') {
    for (const amount of Object.values<number>(data.cash)) expect(Number.isFinite(amount)).toBe(true);
    for (const property of Object.values<any>(data.properties)) {
      expect(property.houses).toBeGreaterThanOrEqual(0);
      expect(property.houses).toBeLessThanOrEqual(5);
    }
  }
  if (state.gameType === 'LUDO') {
    const home = (data.maxPlayers === 6 ? 78 : 52) + 5;
    for (const tokens of Object.values<number[]>(data.tokens)) {
      for (const position of tokens) {
        expect(position).toBeGreaterThanOrEqual(-1);
        expect(position).toBeLessThanOrEqual(home);
      }
    }
  }
  if (state.status !== 'GAME_OVER') expect(state.turnOrder).toContain(state.activePlayerId);
}

function playOut(ruleset: IGameRuleset<any, any>, players: IPlayer[], config: Record<string, any>, seed: number, maxActions: number) {
  const engine = new GameEngineManager(ruleset);
  engine.initGame(players, { gameId: `fuzz-${ruleset.gameType}-${seed}`, ...config }, seed);
  const random = mulberry32(seed);
  const start = engine.getCurrentState();
  const totalUnoCards = start.gameType === 'UNO'
    ? Object.values<any[]>(start.gameSpecificState.hands).reduce((sum, hand) => sum + hand.length, 0)
      + start.gameSpecificState.deck.length + start.gameSpecificState.discardPile.length
    : 0;

  for (let step = 0; step < maxActions; step++) {
    const state = engine.getCurrentState();
    if (state.status === 'GAME_OVER') return { finished: true, steps: step };
    const actor = getBotActor(state);
    if (!actor) throw new Error(`Seed ${seed}: nobody can act in ${state.subState} (active ${state.activePlayerId})`);
    const action = chooseBotAction(state, actor, ruleset, random) ?? fallbackAction(state, actor, ruleset);
    if (!action) throw new Error(`Seed ${seed}: ${actor} has no legal move in ${state.subState}`);
    const result = engine.handleIncomingAction(action);
    if (!result.isValid) throw new Error(`Seed ${seed}: ${action.type} rejected in ${state.subState}: ${result.error}`);
    invariants(engine.getCurrentState(), totalUnoCards);
  }
  return { finished: false, steps: maxActions };
}

describe('bots play complete games without stalling', () => {
  // Includes seeds that once exposed a hidden Monopoly debt and a UNO double-skip freeze.
  const seeds = [40595, 167299, 48514, 214813, ...Array.from({ length: 10 }, (_, index) => 1000 + index * 7919)];

  it.each(seeds)('Snakes & Ladders finishes (seed %i)', seed => {
    const outcome = playOut(new SnakesLaddersRuleset(), bots(2 + (seed % 3)), {}, seed, 6000);
    expect(outcome.finished).toBe(true);
  });

  it.each(seeds)('Ludo finishes, 4 and 6 seats (seed %i)', seed => {
    const seats = seed % 2 ? 6 : 4;
    const outcome = playOut(new LudoRuleset(), bots(seats), { maxPlayers: seats }, seed, 20000);
    expect(outcome.finished).toBe(true);
  });

  it.each(seeds)('UNO finishes with stacking/doubles variants (seed %i)', seed => {
    const config = { cardStacking: seed % 2 === 0, cardDoubles: seed % 3 !== 0 };
    const outcome = playOut(new UnoRuleset(), bots(2 + (seed % 3)), config, seed, 8000);
    expect(outcome.finished).toBe(true);
  });

  it.each(seeds)('Monopoly never stalls and stays consistent (seed %i)', seed => {
    const config = { startingCash: 1500, auction: seed % 2 === 0, evenBuild: true, mortgage: seed % 5 !== 0, doubleRentRule: true };
    // Long Monopoly games are fine; the point is that every state has a legal next move.
    playOut(new MonopolyRuleset(), bots(2 + (seed % 3)), config, seed, 2500);
  });
});
