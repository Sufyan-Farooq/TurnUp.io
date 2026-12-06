import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createServer } from 'http';
import { Server, Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { IPlayer, GameAction, GameState } from './engine/interfaces';
import { SnakesLaddersRuleset } from './engine/snakesLadders';
import { LudoRuleset } from './engine/ludo';
import { assignLudoSeatColors, getLudoSeatColors } from './engine/ludoPalette';
import { UnoRuleset } from './engine/uno';
import { MonopolyRuleset, type MonopolyState } from './engine/monopoly';
import { botChatterFor, botReplyTo, chooseBotAction, fallbackAction, getBotActor, getBotDelay } from './engine/bots';
import { GameEngineManager } from './engine/interfaces';
import { prisma } from './db';
import { hashPassword, verifyPassword, generateToken, verifyToken } from './services/auth';

interface PlayerSession {
  id: string;
  name: string;
  connected: boolean;
  ready: boolean;
  handshakeToken: string;
  color?: string; // Optional chosen color for token/avatar
  socketId?: string; // Latest transport for this identity; rejects stale disconnects
}

interface VoteKickSession {
  targetId: string;
  initiatorId: string;
  votes: Record<string, boolean>; // voterId -> boolean (true = kick, false = keep)
  timeoutHandle?: NodeJS.Timeout; // 60s auto-expire handle
}

interface GameRoom {
  id: string;
  name: string;
  hostId: string;
  players: PlayerSession[];
  spectators?: PlayerSession[]; // Spectator players joining ongoing games
  lobbySettings?: Record<string, any>; // Host settings (rules, starting cash, etc.)
  status: 'LOBBY' | 'PLAYING' | 'ENDED';
  gameType: 'SNAKES_LADDERS' | 'LUDO' | 'UNO' | 'MONOPOLY';
  engineManager: GameEngineManager | null;
  seed: number;
  voteKick?: VoteKickSession;
  bannedPlayerIds: Set<string>; // Players kicked via vote — cannot rejoin this session
  endedAt?: number; // Timestamp (ms) when the room's status transitioned to ENDED, for lifecycle sweep
  timerProgress?: number; // Last historyLength that counted as the game moving on, for the turn timer
  autopilot?: Set<string>; // Disconnected players whose seat bots are playing until they return
}

// CORS allow-list configuration. Falls back to the Vite dev server origin if unset,
// and warns loudly since that fallback is not appropriate for production.
const corsOriginEnv = process.env.CORS_ORIGIN;
const corsOrigins = corsOriginEnv
  ? corsOriginEnv.split(',').map(o => o.trim()).filter(Boolean)
  : ['http://localhost:5173'];

if (!corsOriginEnv) {
  console.warn(
    '[WARNING] CORS_ORIGIN environment variable is not set. ' +
    `Falling back to the local dev default (${corsOrigins.join(', ')}). ` +
    'This is NOT suitable for production — set CORS_ORIGIN to a comma-separated allow-list of your real client origin(s).'
  );
}

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: corsOrigins,
    methods: ['GET', 'POST']
  },
  pingInterval: 25000,
  pingTimeout: 20000
});

// Port configuration
const PORT = process.env.PORT || 3000;
let isShuttingDown = false;

// Shared state
const rooms: Record<string, GameRoom> = {};
const playerToRoom: Record<string, string> = {}; // playerId -> roomId
const disconnectTimers: Record<string, NodeJS.Timeout> = {};

app.use(helmet());
app.use(express.json());

app.get('/api/health/live', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/api/health/ready', async (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ status: 'shutting_down' });
  }
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ready' });
  } catch (error) {
    console.error('Readiness check failed:', error);
    res.status(503).json({ status: 'not_ready' });
  }
});

// Enable manual CORS, restricted to the configured allow-list
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Basic rate limiting for auth endpoints to slow down brute-force / spam signups
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 requests per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again later.' }
});

// Auth API Endpoints
app.post('/api/auth/register', authRateLimiter, async (req, res) => {
  try {
    const { username, email, password } = req.body;
    if (!username || !email || !password) {
      return res.status(400).json({ success: false, message: 'All fields are required.' });
    }

    const trimmedUsername = String(username).trim();
    const trimmedEmail = String(email).trim().toLowerCase();

    if (trimmedUsername.length < 2 || trimmedUsername.length > 20) {
      return res.status(400).json({ success: false, message: 'Username must be between 2 and 20 characters.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    }

    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
    }

    // Check email collision
    const existingByEmail = await prisma.user.findFirst({
      where: { email: trimmedEmail }
    });
    if (existingByEmail) {
      return res.status(400).json({ success: false, message: 'An account with this email is already registered.' });
    }

    // Check username collision (case-insensitive)
    const existingByUsername = await prisma.user.findFirst({
      where: {
        username: { equals: trimmedUsername, mode: 'insensitive' }
      }
    });
    if (existingByUsername) {
      return res.status(400).json({ success: false, message: 'This username is already taken. Please choose another.' });
    }

    const passwordHash = hashPassword(password);

    // Wrap user + stats creation in a single transaction: if GameStat creation fails,
    // the User row is rolled back too.
    const gameTypes: ('SNAKES_LADDERS' | 'LUDO' | 'UNO' | 'MONOPOLY')[] = ['SNAKES_LADDERS', 'LUDO', 'UNO', 'MONOPOLY'];
    const user = await prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          username: trimmedUsername,
          email: trimmedEmail,
          passwordHash,
          role: 'USER'
        }
      });

      await Promise.all(
        gameTypes.map(gt =>
          tx.gameStat.create({
            data: {
              userId: createdUser.id,
              gameType: gt
            }
          })
        )
      );

      return createdUser;
    });

    const token = generateToken({ id: user.id, username: user.username, role: user.role });
    res.json({
      success: true,
      token,
      user: { id: user.id, username: user.username, email: user.email, role: user.role }
    });
  } catch (error: any) {
    console.error('Registration error:', error);
    res.status(500).json({ success: false, message: 'Server error during registration.' });
  }
});

app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  try {
    const { usernameOrEmail, password } = req.body;
    if (!usernameOrEmail || !password) {
      return res.status(400).json({ success: false, message: 'Please provide both username/email and password.' });
    }

    const trimmed = String(usernameOrEmail).trim();

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: trimmed.toLowerCase() },
          { username: { equals: trimmed, mode: 'insensitive' } }
        ]
      }
    });

    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ success: false, message: 'Invalid username/email or password.' });
    }

    const token = generateToken({ id: user.id, username: user.username, role: user.role });
    res.json({
      success: true,
      token,
      user: { id: user.id, username: user.username, email: user.email, role: user.role }
    });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Server error during login.' });
  }
});

app.post('/api/auth/guest', authRateLimiter, async (req, res) => {
  try {
    const { username } = req.body;
    const trimmed = typeof username === 'string' ? username.trim() : '';
    const finalUsername = trimmed && trimmed.length > 0
      ? trimmed.substring(0, 15)
      : `Guest_${Math.floor(1000 + Math.random() * 9000)}`;

    // GUEST accounts are stateless and NOT inserted into the PostgreSQL users table.
    // They are issued a valid JWT so they can authenticate over WebSockets and participate in lobbies/games.
    const guestId = uuidv4();
    const token = generateToken({ id: guestId, username: finalUsername, role: 'GUEST' });

    res.json({
      success: true,
      token,
      user: { id: guestId, username: finalUsername, role: 'GUEST' }
    });
  } catch (error: any) {
    console.error('Guest login error:', error);
    res.status(500).json({ success: false, message: 'Server error during guest creation.' });
  }
});

// API endpoints
app.get('/api/rooms', (req, res) => {
  const roomsList = Object.values(rooms)
    .filter(r => !r.lobbySettings?.privateRoom && r.status === 'LOBBY')
    .map(r => ({
      id: r.id,
      name: r.name,
      status: r.status,
      gameType: r.gameType,
      playersCount: r.players.length,
      maxPlayers: r.lobbySettings?.maxPlayers || 4
    }));
  res.json(roomsList);
});

const VALID_GAME_TYPES = ['SNAKES_LADDERS', 'LUDO', 'UNO', 'MONOPOLY'];

// Leaderboard: top players by gamesWon for a given game type
app.get('/api/leaderboard', async (req, res) => {
  try {
    const { gameType } = req.query;
    if (!gameType || typeof gameType !== 'string' || !VALID_GAME_TYPES.includes(gameType)) {
      return res.status(400).json({ success: false, message: `gameType query param is required and must be one of: ${VALID_GAME_TYPES.join(', ')}.` });
    }

    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 100);

    const topStats = await prisma.gameStat.findMany({
      where: { gameType: gameType as any },
      orderBy: { gamesWon: 'desc' },
      take: limit,
      include: {
        user: { select: { id: true, username: true } }
      }
    });

    const data = topStats.map(stat => ({
      userId: stat.userId,
      username: stat.user.username,
      gameType: stat.gameType,
      gamesPlayed: stat.gamesPlayed,
      gamesWon: stat.gamesWon,
      totalPoints: stat.totalPoints
    }));

    res.json({ success: true, data });
  } catch (error: any) {
    console.error('Leaderboard error:', error);
    res.status(500).json({ success: false, message: 'Server error while fetching leaderboard.' });
  }
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// All GameStat rows for a given user
app.get('/api/users/:id/stats', async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      return res.json({ success: true, data: [] });
    }
    const stats = await prisma.gameStat.findMany({
      where: { userId: id }
    });
    res.json({ success: true, data: stats });
  } catch (error: any) {
    console.error('User stats error:', error);
    res.status(500).json({ success: false, message: 'Server error while fetching user stats.' });
  }
});

// Comprehensive user profile including career aggregates and match history
app.get('/api/users/:id/profile', async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_REGEX.test(id)) {
      return res.status(404).json({ success: false, isGuest: true, message: 'Guest profiles are temporary and not saved to the database.' });
    }

    const authorization = req.header('authorization');
    const bearerToken = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    const requester = bearerToken ? verifyToken(bearerToken) : null;
    if (!requester || requester.role !== 'USER') {
      return res.status(401).json({ success: false, message: 'Sign in to view your profile.' });
    }
    if (requester.id !== id) {
      return res.status(403).json({ success: false, message: 'You can only view your own profile.' });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        createdAt: true
      }
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const stats = await prisma.gameStat.findMany({
      where: { userId: id }
    });

    const matchPlayers = await prisma.matchPlayer.findMany({
      where: { userId: id },
      include: {
        match: {
          include: {
            winner: { select: { id: true, username: true } },
            players: {
              include: {
                user: { select: { id: true, username: true } }
              }
            }
          }
        }
      },
      orderBy: { match: { startedAt: 'desc' } },
      take: 25
    });

    const matchHistory = matchPlayers.map(mp => ({
      matchId: mp.matchId,
      gameType: mp.match.gameType,
      rank: mp.rank,
      score: mp.score,
      startedAt: mp.match.startedAt,
      endedAt: mp.match.endedAt,
      status: mp.match.status,
      isWinner: mp.match.winnerId === id,
      winner: mp.match.winner ? { id: mp.match.winner.id, username: mp.match.winner.username } : null,
      opponents: mp.match.players
        .filter(p => p.userId !== id)
        .map(p => ({
          userId: p.userId,
          username: p.user?.username || 'Player',
          rank: p.rank,
          score: p.score
        }))
    }));

    const totalPlayed = stats.reduce((acc, s) => acc + s.gamesPlayed, 0);
    const totalWon = stats.reduce((acc, s) => acc + s.gamesWon, 0);
    const totalPoints = stats.reduce((acc, s) => acc + s.totalPoints, 0);
    const winRate = totalPlayed > 0 ? Math.round((totalWon / totalPlayed) * 100) : 0;

    res.json({
      success: true,
      profile: {
        user,
        stats,
        aggregates: {
          totalPlayed,
          totalWon,
          totalPoints,
          winRate
        },
        matchHistory
      }
    });
  } catch (error: any) {
    console.error('User profile error:', error);
    res.status(500).json({ success: false, message: 'Server error while fetching user profile.' });
  }
});

// Helper function to persist match statistics to PostgreSQL on game over
async function saveMatchOutcome(room: GameRoom, winnerId: string | null, finalState: GameState) {
  try {
    const nonBotParticipants = room.players.filter(p => !p.id.startsWith('bot-'));
    if (nonBotParticipants.length === 0) return;

    // Filter candidate UUIDs and check which players actually exist in PostgreSQL
    const candidateIds = nonBotParticipants.map(p => p.id).filter(id => UUID_REGEX.test(id));
    if (candidateIds.length === 0) {
      console.log(`[saveMatchOutcome] Room ${room.id} ended with only guest players. Skipping DB persistence.`);
      return;
    }

    const registeredUsers = await prisma.user.findMany({
      where: {
        id: { in: candidateIds },
        role: 'USER'
      },
      select: { id: true, username: true }
    });
    const registeredUserMap = new Map(registeredUsers.map(u => [u.id, u]));

    if (registeredUsers.length === 0) {
      console.log(`[saveMatchOutcome] Room ${room.id} ended with no registered users. Skipping DB persistence.`);
      return;
    }

    // Set winnerId only if winner is a registered user
    const dbWinnerId = (winnerId && registeredUserMap.has(winnerId)) ? winnerId : null;

    // 1. Create MatchHistory record
    const match = await prisma.matchHistory.create({
      data: {
        id: uuidv4(),
        gameType: room.gameType,
        status: 'ENDED',
        winnerId: dbWinnerId || undefined,
        endedAt: new Date()
      }
    });

    // 2. Create MatchPlayer links and update GameStats for registered players only
    await Promise.all(
      nonBotParticipants.map(async (player) => {
        if (!registeredUserMap.has(player.id)) {
          return; // Skip database entries for guests and unauthenticated players
        }

        const isWinner = player.id === winnerId;
        const rank = isWinner ? 1 : 2;

        let score = 0;
        if (room.gameType === 'MONOPOLY') {
          score = finalState.gameSpecificState?.cash?.[player.id] || 0;
        } else if (room.gameType === 'UNO') {
          score = finalState.gameSpecificState?.hands?.[player.id]?.length || 0;
        } else if (room.gameType === 'LUDO') {
          const tokens = finalState.gameSpecificState?.tokens?.[player.id] || [];
          score = tokens.filter((t: number) => t === 57).length;
        } else if (room.gameType === 'SNAKES_LADDERS') {
          score = finalState.gameSpecificState?.positions?.[player.id] || 1;
        }

        await prisma.matchPlayer.create({
          data: {
            matchId: match.id,
            userId: player.id,
            rank,
            score
          }
        });

        await prisma.gameStat.upsert({
          where: {
            userId_gameType: {
              userId: player.id,
              gameType: room.gameType
            }
          },
          update: {
            gamesPlayed: { increment: 1 },
            gamesWon: isWinner ? { increment: 1 } : undefined,
            totalPoints: { increment: score }
          },
          create: {
            userId: player.id,
            gameType: room.gameType,
            gamesPlayed: 1,
            gamesWon: isWinner ? 1 : 0,
            totalPoints: score
          }
        });
      })
    );

    console.log(`[saveMatchOutcome] Successfully persisted match ${match.id} and updated stats for room ${room.id}`);
  } catch (error) {
    console.error(`[saveMatchOutcome] Error saving match outcome for room ${room.id}:`, error);
  }
}

// Generic "remove a player from a running game" state mutation.
// Used both when a vote-kick succeeds and when a player permanently disconnects (30s grace
// period expiry), so that a departed player never permanently stalls the game for everyone
// else — regardless of game type, and regardless of whether they were mid-trade or mid-auction
// in Monopoly. Mutates the engine's state via setCurrentState and returns the resulting state.
function applyPlayerRemovalToGameState(engineManager: GameEngineManager, targetId: string): GameState {
  const freshState = engineManager.getCurrentState();
  const updatedState: GameState = { ...freshState, gameSpecificState: { ...freshState.gameSpecificState } };
  const gss = updatedState.gameSpecificState;

  if (updatedState.gameType === 'MONOPOLY') {
    // Mark bankrupt so turn-advancement / win-condition logic skips them from now on
    if (gss.bankrupt) {
      gss.bankrupt = { ...gss.bankrupt, [targetId]: true };
    }

    // Return all owned properties to the bank
    if (gss.properties) {
      const updatedProperties: Record<number, any> = { ...gss.properties };
      Object.keys(updatedProperties).forEach((idxStr: any) => {
        const idx = parseInt(idxStr, 10);
        const prop = updatedProperties[idx];
        if (prop && prop.ownerId === targetId) {
          updatedProperties[idx] = { ownerId: null, mortgaged: false, houses: 0 };
        }
      });
      gss.properties = updatedProperties;
    }

    // Clear any active trade that references the removed player, otherwise INITIATE_TRADE
    // stays permanently blocked and nobody can accept/reject a trade with a ghost participant.
    if (gss.activeTrade && (gss.activeTrade.proposerId === targetId || gss.activeTrade.receiverId === targetId)) {
      gss.activeTrade = undefined;
    }

    // If they were participating in an active auction, remove them and resolve/advance it
    // so the auction doesn't stall forever waiting on a bid from a player who is gone.
    if (updatedState.subState === 'AUCTION' && Array.isArray(gss.auctionBidders)) {
      const oldBidders: string[] = gss.auctionBidders;
      const oldActiveIndex = gss.auctionActiveBidderIndex ?? 0;
      const wasActiveBidder = oldBidders[oldActiveIndex] === targetId;
      const wasHighestBidder = gss.auctionHighestBidderId === targetId;
      const remainingBidders = oldBidders.filter(id => id !== targetId);

      if (wasHighestBidder) {
        gss.auctionHighestBidderId = null;
      }

      const clearAuctionFields = () => {
        gss.auctionSpaceIndex = undefined;
        gss.auctionCurrentBid = undefined;
        gss.auctionHighestBidderId = undefined;
        gss.auctionActiveBidderIndex = undefined;
        gss.auctionBidders = undefined;
        gss.auctionOriginPlayerId = undefined;
      };

      if (remainingBidders.length === 0) {
        // No bidders left at all: cancel the auction outright.
        updatedState.subState = 'WAITING_FOR_TURN_END';
        updatedState.activePlayerId = gss.auctionOriginPlayerId || updatedState.activePlayerId;
        clearAuctionFields();
      } else if (remainingBidders.length === 1 && gss.auctionHighestBidderId) {
        // Exactly one bidder remains and a real bid stands: resolve the auction to them.
        const winnerId = remainingBidders[0];
        const finalBid = gss.auctionCurrentBid || 0;
        if (winnerId && finalBid > 0 && gss.properties && typeof gss.auctionSpaceIndex === 'number') {
          gss.properties = {
            ...gss.properties,
            [gss.auctionSpaceIndex]: { ownerId: winnerId, mortgaged: false, houses: 0 }
          };
          gss.cash = { ...gss.cash, [winnerId]: (gss.cash?.[winnerId] || 0) - finalBid };
        }
        updatedState.subState = 'WAITING_FOR_TURN_END';
        updatedState.activePlayerId = gss.auctionOriginPlayerId || updatedState.activePlayerId;
        clearAuctionFields();
      } else {
        // Auction continues with the remaining bidders — recompute whose turn it is to bid.
        let nextActiveIndex: number;
        if (wasActiveBidder) {
          nextActiveIndex = oldActiveIndex % remainingBidders.length;
        } else {
          const oldActiveId = oldBidders[oldActiveIndex];
          const newIdx = remainingBidders.indexOf(oldActiveId);
          nextActiveIndex = newIdx === -1 ? 0 : newIdx;
        }
        gss.auctionBidders = remainingBidders;
        gss.auctionActiveBidderIndex = nextActiveIndex;
      }
    }

    // Force turn advancement if the removed player was active
    if (updatedState.activePlayerId === targetId && updatedState.turnOrder.length > 0) {
      let nextTurnIndex = updatedState.turnIndex;
      const total = updatedState.turnOrder.length;
      for (let i = 0; i < total; i++) {
        nextTurnIndex = (nextTurnIndex + 1) % total;
        if (!gss.bankrupt?.[updatedState.turnOrder[nextTurnIndex]]) break;
      }
      updatedState.activePlayerId = updatedState.turnOrder[nextTurnIndex];
      updatedState.turnIndex = nextTurnIndex;
      updatedState.subState = 'WAITING_FOR_ROLL';
    }
  } else {
    // Remove forfeiting players from future rotation. Merely advancing once leaves
    // the departed id in turnOrder and deadlocks the match when rotation reaches it again.
    const oldTurnOrder = updatedState.turnOrder;
    const remainingTurnOrder = oldTurnOrder.filter(id => id !== targetId);
    if (remainingTurnOrder.length > 0) {
      if (updatedState.activePlayerId === targetId) {
        const direction = updatedState.gameType === 'UNO' && gss.direction === -1 ? -1 : 1;
        let oldIndex = oldTurnOrder.indexOf(targetId);
        let nextPlayerId = '';
        for (let i = 0; i < oldTurnOrder.length; i++) {
          oldIndex = (oldIndex + direction + oldTurnOrder.length) % oldTurnOrder.length;
          if (oldTurnOrder[oldIndex] !== targetId && remainingTurnOrder.includes(oldTurnOrder[oldIndex])) {
            nextPlayerId = oldTurnOrder[oldIndex];
            break;
          }
        }
        updatedState.activePlayerId = nextPlayerId || remainingTurnOrder[0];
      }
      updatedState.turnOrder = remainingTurnOrder;
      updatedState.turnIndex = remainingTurnOrder.indexOf(updatedState.activePlayerId);
      updatedState.subState = updatedState.gameType === 'UNO' ? 'WAITING_FOR_PLAY' : 'WAITING_FOR_ROLL';
    } else {
      updatedState.turnOrder = [];
      updatedState.activePlayerId = '';
      updatedState.turnIndex = 0;
    }
  }

  engineManager.setCurrentState(updatedState);

  const winnerId = engineManager.getRuleset().checkWinConditions(updatedState)
    || (updatedState.turnOrder.length === 1 ? updatedState.turnOrder[0] : null);
  if (winnerId) {
    updatedState.status = 'GAME_OVER';
    updatedState.winnerId = winnerId;
  }

  return updatedState;
}

// Socket server coordination
io.on('connection', (socket: Socket) => {
  console.log(`Socket connected: ${socket.id}`);

  // 1. Connection / Reconnect Handshake Auth via JWT
  socket.on('auth', (payload: { token: string; roomId: string }, callback: Function) => {
    const { token, roomId } = payload;
    const decoded = verifyToken(token);
    if (!decoded) {
      return callback({ success: false, message: 'Invalid or expired session token.' });
    }

    const playerId = decoded.id;
    const room = rooms[roomId];

    if (!room) {
      return callback({ success: false, message: 'Game room not found.' });
    }

    const player = room.players.find(p => p.id === playerId);
    const spectator = room.spectators?.find(p => p.id === playerId);
    const session = player ?? spectator;
    if (!session) {
      return callback({ success: false, message: 'Player session not found in this room.' });
    }

    // Cancel pending grace period timer
    if (disconnectTimers[playerId]) {
      clearTimeout(disconnectTimers[playerId]);
      delete disconnectTimers[playerId];
      console.log(`Cancelled disconnect grace period timer for player: ${playerId}`);
    }

    // Bind player data to socket session
    socket.data.playerId = playerId;
    socket.data.roomId = roomId;

    socket.join(roomId);
    session.connected = true;
    session.socketId = socket.id;
    playerToRoom[playerId] = roomId;

    callback({
      success: true,
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        status: room.status,
        gameType: room.gameType,
        players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
        lobbySettings: room.lobbySettings
      },
      gameState: room.engineManager ? room.engineManager.getAuditedState(playerId) : null,
      isSpectator: Boolean(spectator)
    });

    // Notify others
    if (player) {
      socket.to(roomId).emit('player_reconnected', { playerId });
      setAutopilot(room, playerId, false);
    }
    console.log(`${spectator ? 'Spectator' : 'Player'} ${session.name} (${playerId}) reconnected to room ${roomId}`);
  });

  // 2. Room Creation
  socket.on('create_room', (payload: { name: string; token: string; gameType: string }, callback: Function) => {
    const { name, token, gameType } = payload;
    const decoded = verifyToken(token);
    if (!decoded) {
      return callback({ success: false, message: 'Invalid authentication token.' });
    }

    const supportedGameTypes: GameRoom['gameType'][] = ['SNAKES_LADDERS', 'LUDO', 'UNO', 'MONOPOLY'];
    if (!supportedGameTypes.includes(gameType as GameRoom['gameType'])) {
      return callback({ success: false, message: 'Unsupported game type.' });
    }

    const playerId = decoded.id;
    const username = decoded.username;
    const roomId = uuidv4().substring(0, 6).toUpperCase();

    const newRoom: GameRoom = {
      id: roomId,
      name: name || `${username}'s Game`,
      hostId: playerId,
      players: [
        { id: playerId, name: username, connected: true, ready: true, handshakeToken: token, socketId: socket.id }
      ],
      status: 'LOBBY',
      gameType: gameType as GameRoom['gameType'],
      engineManager: null,
      seed: Math.floor(Math.random() * 1000000000),
      lobbySettings: sanitizeLobbySettings(gameType as GameRoom['gameType'], {}),
      bannedPlayerIds: new Set<string>()
    };

    rooms[roomId] = newRoom;
    playerToRoom[playerId] = roomId;

    socket.data.playerId = playerId;
    socket.data.roomId = roomId;
    socket.join(roomId);

    callback({
      success: true,
      roomId,
      token,
      room: {
        id: newRoom.id,
        name: newRoom.name,
        hostId: newRoom.hostId,
        status: newRoom.status,
        gameType: newRoom.gameType,
        players: newRoom.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
        lobbySettings: newRoom.lobbySettings
      }
    });

    console.log(`Room ${roomId} created by ${username} for game: ${gameType}`);
  });

  // 3. Joining Existing Room
  socket.on('join_room', (payload: { roomId: string; token: string }, callback: Function) => {
    const { roomId, token } = payload;
    const decoded = verifyToken(token);
    if (!decoded) {
      return callback({ success: false, message: 'Invalid authentication token.' });
    }

    const playerId = decoded.id;
    const username = decoded.username;
    const room = rooms[roomId];

    if (!room) {
      return callback({ success: false, message: 'Room not found.' });
    }

    const mappedRoomId = playerToRoom[playerId];
    if (mappedRoomId && mappedRoomId !== roomId && rooms[mappedRoomId]) {
      return callback({ success: false, message: 'Leave your current room before joining another.' });
    }

    // W-3: Block re-join for players who were vote-kicked from this room
    if (room.bannedPlayerIds && room.bannedPlayerIds.has(playerId)) {
      return callback({ success: false, message: 'You have been removed from this room by a vote kick.' });
    }


    // Treat repeated join attempts as transport recovery, never as a new seat.
    const existingPlayer = room.players.find(p => p.id === playerId);
    const existingSpectator = room.spectators?.find(p => p.id === playerId);
    const existingSession = existingPlayer ?? existingSpectator;
    if (existingSession) {
      if (disconnectTimers[playerId]) {
        clearTimeout(disconnectTimers[playerId]);
        delete disconnectTimers[playerId];
      }
      existingSession.connected = true;
      existingSession.socketId = socket.id;
      socket.data.playerId = playerId;
      socket.data.roomId = roomId;
      socket.join(roomId);
      playerToRoom[playerId] = roomId;
      if (existingPlayer) {
        socket.to(roomId).emit('player_reconnected', { playerId });
        // Defer so the client has the join response before the seat changes hands.
        setImmediate(() => setAutopilot(room, playerId, false));
      }
      return callback({
        success: true,
        token,
        isSpectator: Boolean(existingSpectator),
        room: publicRoomPayload(room),
        gameState: room.engineManager ? room.engineManager.getAuditedState(playerId) : null
      });
    }

    if (room.status !== 'LOBBY') {
      const newSpectator: PlayerSession = {
        id: playerId,
        name: username,
        connected: true,
        ready: false,
        handshakeToken: token,
        socketId: socket.id
      };
      if (!room.spectators) room.spectators = [];
      if (!room.spectators.some(s => s.id === playerId)) {
        room.spectators.push(newSpectator);
      }
      playerToRoom[playerId] = roomId;

      socket.data.playerId = playerId;
      socket.data.roomId = roomId;
      socket.join(roomId);

      callback({
        success: true,
        token,
        isSpectator: true,
        room: {
          id: room.id,
          name: room.name,
          hostId: room.hostId,
          status: room.status,
          gameType: room.gameType,
          players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
          lobbySettings: room.lobbySettings
        },
        gameState: room.engineManager ? room.engineManager.getAuditedState(playerId) : null
      });

      socket.to(roomId).emit('spectator_joined', {
        player: { id: playerId, name: username, connected: true }
      });
      console.log(`Player ${username} joined room ${roomId} as spectator`);
      return;
    }

    const maxPlayersLimit = room.lobbySettings?.maxPlayers || 4;
    if (room.players.length >= maxPlayersLimit) {
      return callback({ success: false, message: 'Room is full.' });
    }

    const newPlayer: PlayerSession = {
      id: playerId,
      name: username,
      connected: true,
      ready: false,
      handshakeToken: token,
      socketId: socket.id
    };

    room.players.push(newPlayer);
    playerToRoom[playerId] = roomId;

    socket.data.playerId = playerId;
    socket.data.roomId = roomId;
    socket.join(roomId);

    callback({
      success: true,
      token,
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        status: room.status,
        gameType: room.gameType,
        players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
        lobbySettings: room.lobbySettings
      }
    });

    // Notify other lobby players
    socket.to(roomId).emit('player_joined', {
      player: { id: playerId, name: username, connected: true, ready: false }
    });

    console.log(`Player ${username} joined room ${roomId}`);
  });

  // 4. Ready / Toggle Ready States
  socket.on('toggle_ready', (callback: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return callback?.({ success: false, message: 'Not authenticated in a room.' });

    const room = rooms[roomId];
    if (!room || room.status !== 'LOBBY') return callback?.({ success: false, message: 'Ready state can only change in the lobby.' });

    const player = room.players.find(p => p.id === playerId);
    if (player) {
      player.ready = !player.ready;
      io.to(roomId).emit('player_ready_changed', { playerId, ready: player.ready });
      callback({ success: true, ready: player.ready });
    }
  });

  // 5. Start Game
  // Client-facing contract: socket.on('start_game', (payload: { config?: {...} }, callback: Function))
  socket.on('start_game', (payload: { config?: Record<string, any> } | undefined, callback?: Function) => {
    const actualCallback = callback;

    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) {
      actualCallback?.({ success: false, message: 'Not authenticated in a room.' });
      return;
    }

    const room = rooms[roomId];
    if (!room || room.hostId !== playerId || room.status !== 'LOBBY') {
      if (actualCallback) actualCallback({ success: false, message: 'Only the host can start the game.' });
      return;
    }

    // Check if other guest/users are ready in lobby (production check)
    const allGuestsReady = room.players.every(p => p.id === room.hostId || p.ready);
    if (!allGuestsReady) {
      if (actualCallback) actualCallback({ success: false, message: 'Wait for all players to ready up.' });
      return;
    }

    if (room.players.length < 2 && !room.lobbySettings?.allowBots) {
      if (actualCallback) actualCallback({ success: false, message: 'At least two players are required to start.' });
      return;
    }

    try {
      // Set up engine manager
      let ruleset;
      if (room.gameType === 'SNAKES_LADDERS') {
        ruleset = new SnakesLaddersRuleset();
      } else if (room.gameType === 'LUDO') {
        ruleset = new LudoRuleset();
      } else if (room.gameType === 'UNO') {
        ruleset = new UnoRuleset();
      } else if (room.gameType === 'MONOPOLY') {
        ruleset = new MonopolyRuleset();
      } else {
        ruleset = new SnakesLaddersRuleset();
      }

      const maxPlayersLimit = room.lobbySettings?.maxPlayers || 4;
      const currentPlayersCount = room.players.length;

      if (room.lobbySettings?.allowBots && currentPlayersCount < maxPlayersLimit) {
        const botsNeeded = maxPlayersLimit - currentPlayersCount;
        // Friendly names, always prefixed so nobody mistakes a bot for a person.
        const botNames = ['Bot Maya', 'Bot Leo', 'Bot Priya', 'Bot Kenji', 'Bot Sofia', 'Bot Omar', 'Bot Zara', 'Bot Theo', 'Bot Ines', 'Bot Ravi', 'Bot Noor', 'Bot Felix']
          .map(name => ({ name, sort: Math.random() })).sort((a, b) => a.sort - b.sort).map(entry => entry.name);
        let colors = [
          '#566f42', '#826536', '#8f5b41', '#8b464e',
          '#426c95', '#536880', '#36716c', '#406e5b',
          '#846354', '#925e78', '#7a5971', '#76619a'
        ];
        if (room.gameType === 'LUDO') {
          colors = [...getLudoSeatColors(maxPlayersLimit)];
        }
        const legacyColors = [
          '#adff2f', '#ffb703', '#fb8500', '#e63946', '#4a90e2', '#8ecae6',
          '#2a9d8f', '#38b000', '#b07d62', '#ffafcc', '#ff007f', '#7b2cbf'
        ];
        const takenColors = room.players.map(p => {
          const legacyIndex = legacyColors.indexOf(p.color?.toLowerCase() || '');
          return room.gameType !== 'LUDO' && legacyIndex >= 0 ? colors[legacyIndex] : p.color;
        }).filter(Boolean);
        const availableColors = colors.filter(c => !takenColors.some(taken => taken?.toLowerCase() === c.toLowerCase()));

        for (let i = 0; i < botsNeeded; i++) {
          const botId = `bot-${uuidv4().substring(0, 8)}`;
          const botName = botNames[i % botNames.length];
          const botColor = availableColors[i % availableColors.length] || colors[i % colors.length];
          
          room.players.push({
            id: botId,
            name: botName,
            connected: true,
            ready: true,
            color: botColor,
            handshakeToken: 'bot-token'
          });
        }
      }

      if (room.gameType === 'LUDO') {
        // Keep the room's colours in step with the seats the board will draw.
        room.players = assignLudoSeatColors(room.players, maxPlayersLimit);
      }

      const enginePlayers: IPlayer[] = room.players.map(p => ({
        id: p.id,
        name: p.name,
        isBot: p.id.startsWith('bot-'),
        color: p.color
      }));

      room.engineManager = new GameEngineManager(ruleset);
      const actualConfig: Record<string, any> = {
        gameId: room.id,
        ...sanitizeLobbySettings(room.gameType, {}, room.lobbySettings, room.players.length)
      };
      room.engineManager.initGame(enginePlayers, actualConfig, room.seed);
      room.status = 'PLAYING';

      emitAuditedGameStarted(room);

      // Start the bot execution loop if a bot starts the game
      runBotTurnIfActive(roomId);

      if (actualCallback) actualCallback({ success: true });
      console.log(`Game started in room ${roomId}`);
    } catch (error: any) {
      console.error('Failed to start game:', error);
      if (actualCallback) actualCallback({ success: false, message: `Failed to initialize game engine: ${error.message}` });
    }
  });

  // 6. Game Move / Action Execution
  socket.on('game_action', (action: { type: string; payload: Record<string, any> }) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room || room.status !== 'PLAYING' || !room.engineManager) return;

    const gameAction: GameAction = {
      type: action.type,
      playerId,
      payload: action.payload,
      timestamp: Date.now()
    };

    const result = room.engineManager.handleIncomingAction(gameAction);
    if (!result.isValid) {
      socket.emit('action_rejected', { error: result.error });
      return;
    }

    const updatedState = room.engineManager.getCurrentState();

    emitAuditedGameStateUpdate(room, result.events);
    emitBotChatter(room, updatedState, result.events);

    // Check if the game is now over
    if (updatedState.status === 'GAME_OVER') {
      room.status = 'ENDED';
      room.endedAt = Date.now();
      io.to(roomId).emit('game_ended', { winnerId: updatedState.winnerId });
      console.log(`Game ended in room ${roomId}. Winner: ${updatedState.winnerId}`);

      saveMatchOutcome(room, updatedState.winnerId, updatedState).catch(err => {
        console.error('Failed to save match outcome to PostgreSQL:', err);
      });
    } else {
      // Trigger the bot execution loop if the next active player is a bot
      runBotTurnIfActive(roomId);
    }
  });

  // 7. Handle Room Chat Messages
  socket.on('send_chat_message', (data: { text: string }, callback?: (result: { success: boolean; message?: string }) => void) => {
    const { playerId, roomId } = socket.data;
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    if (!playerId || !roomId) {
      callback?.({ success: false, message: 'Join a room before sending a message.' });
      return;
    }
    if (!text || text.length > 500) {
      callback?.({ success: false, message: 'Message must be between 1 and 500 characters.' });
      return;
    }

    const room = rooms[roomId];
    if (!room) {
      callback?.({ success: false, message: 'This room is no longer available.' });
      return;
    }

    const player = room.players.find(p => p.id === playerId)
      ?? room.spectators?.find(p => p.id === playerId);
    if (!player) {
      callback?.({ success: false, message: 'You are no longer in this room.' });
      return;
    }

    io.to(roomId).emit('chat_message', {
      playerId,
      senderName: player.name,
      text,
      timestamp: Date.now()
    });

    // Bots at the table occasionally answer, a beat later, like a person typing.
    if (!playerId.startsWith('bot-')) {
      const reply = botReplyTo(text, room.players.filter(p => p.id.startsWith('bot-')));
      const bot = reply && room.players.find(p => p.id === reply.botId);
      if (reply && bot) {
        const timer = setTimeout(() => {
          if (!rooms[roomId]) return;
          io.to(roomId).emit('chat_message', { playerId: bot.id, senderName: bot.name, text: reply.text, timestamp: Date.now() });
        }, 1400 + Math.random() * 2200);
        timer.unref?.();
      }
    }
    callback?.({ success: true });
  });

  // 9. Handle Appearance Color Selection
  socket.on('select_appearance', (payload: { color: string }, callback: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return callback?.({ success: false, message: 'Not authenticated in a room.' });

    const room = rooms[roomId];
    if (!room || room.status !== 'LOBBY') return callback?.({ success: false, message: 'Appearance can only change in the lobby.' });

    const requestedColor = payload?.color;
    const ludoColors = getLudoSeatColors(room.lobbySettings?.maxPlayers ?? 4);
    if (typeof requestedColor !== 'string' || (room.gameType === 'LUDO'
      ? !ludoColors.some(candidate => candidate.toLowerCase() === requestedColor.toLowerCase())
      : !/^#[0-9a-f]{6}$/i.test(requestedColor))) {
      return callback?.({ success: false, message: 'Invalid player color.' });
    }
    const color = room.gameType === 'LUDO'
      ? ludoColors.find(candidate => candidate.toLowerCase() === requestedColor.toLowerCase())!
      : requestedColor;
    if (room.gameType === 'LUDO' && room.players.some(p => p.id !== playerId && p.color?.toLowerCase() === color.toLowerCase())) {
      return callback?.({ success: false, message: 'That color is already taken.' });
    }

    const player = room.players.find(p => p.id === playerId);
    if (player) {
      player.color = color;
      io.to(roomId).emit('player_appearance_changed', { playerId, color });
      if (callback) callback({ success: true });
    }
  });

  // 10. Handle Custom Lobby Settings Changes
  socket.on('update_lobby_settings', (payload: { settings: Record<string, any> }, callback?: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) {
      callback?.({ success: false, message: 'Not authenticated in a room.' });
      return;
    }

    const room = rooms[roomId];
    if (!room || room.hostId !== playerId || room.status !== 'LOBBY') {
      callback?.({ success: false, message: 'Only the host can update lobby settings.' });
      return;
    }

    room.lobbySettings = sanitizeLobbySettings(
      room.gameType,
      payload?.settings,
      room.lobbySettings,
      room.players.length
    );
    io.to(roomId).emit('lobby_settings_updated', { settings: room.lobbySettings });
    callback?.({ success: true, settings: room.lobbySettings });
  });

  // Vote Kick: Initiate a vote kick session against a player
  socket.on('initiate_vote_kick', (payload: { targetPlayerId: string }) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room) return;

    if (!room.players.some(player => player.id === playerId)) {
      socket.emit('action_rejected', { error: 'Only players in this room can initiate a vote kick.' });
      return;
    }

    const targetPlayerId = payload?.targetPlayerId;
    const targetPlayer = room.players.find(p => p.id === targetPlayerId);

    if (!targetPlayer) {
      socket.emit('action_rejected', { error: 'Target player not found in room.' });
      return;
    }

    if (targetPlayerId === playerId) {
      socket.emit('action_rejected', { error: 'You cannot initiate a vote kick against yourself.' });
      return;
    }

    if (room.voteKick) {
      socket.emit('action_rejected', { error: 'A vote kick is already in progress. Please wait for it to resolve.' });
      return;
    }

    if (room.players.length < 3) {
      socket.emit('action_rejected', { error: 'Vote kick requires at least three players.' });
      return;
    }

    // Set up vote kick
    const eligibleVoters = Math.max(0, room.players.length - 1); // everyone except the target
    const requiredVotes = Math.floor(eligibleVoters / 2) + 1;
    room.voteKick = {
      targetId: targetPlayerId,
      initiatorId: playerId,
      votes: {
        [playerId]: true // initiator automatically votes YES
      }
    };

    // W-2: Auto-expire the vote after 60 seconds
    room.voteKick.timeoutHandle = setTimeout(() => {
      const freshRoom = rooms[roomId];
      if (freshRoom && freshRoom.voteKick && freshRoom.voteKick.targetId === targetPlayerId) {
        console.log(`Vote kick against ${targetPlayerId} in room ${roomId} expired.`);
        freshRoom.voteKick = undefined;
        io.to(roomId).emit('vote_kick_failed', { targetPlayerId, reason: 'timeout' });
      }
    }, 60_000);

    io.to(roomId).emit('vote_kick_started', {
      targetPlayerId,
      initiatorId: playerId,
      votes: room.voteKick.votes,
      requiredVotes,
      timeoutSeconds: 60
    });

    console.log(`Vote kick started in room ${roomId} against ${targetPlayer.name} by ${playerId}`);
  });

  // Vote Kick: Cast a kick vote
  socket.on('cast_kick_vote', (payload: { vote: boolean }) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room || !room.voteKick) return;

    const voteKick = room.voteKick;
    if (!room.players.some(player => player.id === playerId)) {
      socket.emit('action_rejected', { error: 'Only players in this room can vote.' });
      return;
    }
    if (playerId === voteKick.targetId) {
      socket.emit('action_rejected', { error: 'You cannot vote in your own kick session.' });
      return;
    }

    // Record the vote
    voteKick.votes[playerId] = !!payload?.vote;

    const totalPlayersCount = room.players.length;
    const totalEligibleVoters = Math.max(0, totalPlayersCount - 1);
    const requiredVotes = Math.floor(totalEligibleVoters / 2) + 1;

    // Tally votes
    const yesCount = Object.values(voteKick.votes).filter(v => v === true).length;
    const noCount = Object.values(voteKick.votes).filter(v => v === false).length;
    const currentVotesCount = Object.keys(voteKick.votes).length;
    const remainingVotes = totalEligibleVoters - currentVotesCount;

    io.to(roomId).emit('vote_kick_updated', {
      targetPlayerId: voteKick.targetId,
      votes: voteKick.votes,
      yesCount,
      noCount,
      requiredVotes
    });

    if (yesCount >= requiredVotes) {
      // Vote kick succeeds! Kick target player
      // Clear timeout if it was pending, then clean up the session
      if (voteKick.timeoutHandle) clearTimeout(voteKick.timeoutHandle);

      const targetId = voteKick.targetId;
      const targetPlayer = room.players.find(p => p.id === targetId);
      const targetName = targetPlayer ? targetPlayer.name : targetId;

      console.log(`Vote kick succeeded in room ${roomId} against ${targetName}. Kicking player.`);

      // Disconnect and clean up player sessions, and add to room ban list (W-3)
      room.players = room.players.filter(p => p.id !== targetId);
      delete playerToRoom[targetId];
      delete disconnectTimers[targetId];
      room.voteKick = undefined;
      room.bannedPlayerIds.add(targetId); // Prevent re-join

      // Broadcast kick event
      io.to(roomId).emit('player_kicked', {
        targetPlayerId: targetId,
        targetName,
        players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color }))
      });

      // If in game, remove the kicked player from the running game state so it is not blocked!
      if (room.status === 'PLAYING' && room.engineManager) {
        const freshState = room.engineManager.getCurrentState();
        const updatedState = applyPlayerRemovalToGameState(room.engineManager, targetId);

        if (updatedState.status === 'GAME_OVER') {
          room.status = 'ENDED';
          room.endedAt = Date.now();
          emitAuditedGameStateUpdate(room, []);
          io.to(roomId).emit('game_ended', { winnerId: updatedState.winnerId });
          console.log(`Game in room ${roomId} ended after kick — winner: ${updatedState.winnerId}`);
          saveMatchOutcome(room, updatedState.winnerId, updatedState).catch(err => {
            console.error('Failed to save match outcome to PostgreSQL:', err);
          });
        } else {
          emitAuditedGameStateUpdate(
            room,
            freshState.gameType === 'MONOPOLY' ? [{ type: 'BANKRUPTCY_DECLARED', playerId: targetId, payload: {} }] : []
          );
          runBotTurnIfActive(roomId);
        }
      }

      // Check if room is empty now
      if (room.players.length === 0) {
        delete rooms[roomId];
        console.log(`Room ${roomId} deleted after kick since no players remain.`);
      } else if (room.hostId === targetId) {
        // Migrate host if host was kicked
        const nextActiveHost = room.players.find(p => p.connected);
        if (nextActiveHost) {
          room.hostId = nextActiveHost.id;
          io.to(roomId).emit('host_changed', { hostId: room.hostId });
          console.log(`Migrated host of room ${roomId} to player ${nextActiveHost.name}`);
        }
      }
    } else if (yesCount + remainingVotes < requiredVotes || currentVotesCount >= totalEligibleVoters) {
      // Vote failed — clear timeout and session
      const targetId = voteKick.targetId;
      if (voteKick.timeoutHandle) clearTimeout(voteKick.timeoutHandle);
      console.log(`Vote kick failed in room ${roomId} against ${targetId}.`);
      room.voteKick = undefined;
      io.to(roomId).emit('vote_kick_failed', { targetPlayerId: targetId });
    }
  });

  // 7b. Explicit Leave Room (Exit button / user leaves lobby or active game)
  socket.on('leave_room', (callback?: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) {
      if (callback) callback({ success: true, message: 'Not in a room.' });
      return;
    }

    const room = rooms[roomId];
    if (!room) {
      delete playerToRoom[playerId];
      socket.data.roomId = undefined;
      socket.leave(roomId);
      if (callback) callback({ success: true });
      return;
    }

    console.log(`Player ${playerId} explicitly left room ${roomId}.`);

    socket.leave(roomId);
    socket.data.roomId = undefined;
    delete playerToRoom[playerId];

    if (disconnectTimers[playerId]) {
      clearTimeout(disconnectTimers[playerId]);
      delete disconnectTimers[playerId];
    }

    const spectatorIndex = room.spectators?.findIndex(s => s.id === playerId) ?? -1;
    if (spectatorIndex !== -1 && room.spectators) {
      room.spectators.splice(spectatorIndex, 1);
      io.to(roomId).emit('spectator_left', { playerId });
      if (callback) callback({ success: true });
      return;
    }

    handlePermanentLeave(roomId, playerId);

    if (callback) callback({ success: true });
  });

  // 8. Handle Disconnects
  socket.on('disconnect', () => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room) return;

    const player = room.players.find(p => p.id === playerId);
    const spectator = room.spectators?.find(p => p.id === playerId);
    const session = player ?? spectator;

    // A user can reconnect before an older transport has fully closed. Only
    // the latest socket is allowed to mark that identity offline.
    if (!session || session.socketId !== socket.id) return;

    // Lobbies have a shorter grace window (10s) so ghost players don't clog waiting rooms
    const graceWindowMs = room.status === 'LOBBY' ? 10000 : 30000;

    if (player) {
      player.connected = false;
      io.to(roomId).emit('player_disconnected', { playerId });

      console.log(`Player ${player.name} (${playerId}) disconnected from ${room.status}. Starting ${graceWindowMs / 1000}s grace period.`);

      if (room.status === 'PLAYING') {
        // Phones drop sockets whenever the screen locks or the tab is backgrounded.
        // Keep the seat: after a short wait, bots play it safely until the player returns.
        disconnectTimers[playerId] = setTimeout(() => {
          const freshRoom = rooms[roomId];
          const seat = freshRoom?.players.find(p => p.id === playerId);
          if (!freshRoom || !seat || seat.connected || freshRoom.status !== 'PLAYING') return;
          setAutopilot(freshRoom, playerId, true);
          disconnectTimers[playerId] = setTimeout(() => handlePermanentLeave(roomId, playerId), ABANDONED_SEAT_MS);
        }, AUTOPILOT_AFTER_MS);
      } else {
        disconnectTimers[playerId] = setTimeout(() => {
          handlePermanentLeave(roomId, playerId);
        }, graceWindowMs);
      }
    } else if (spectator) {
      spectator.connected = false;
      disconnectTimers[playerId] = setTimeout(() => {
        const freshRoom = rooms[roomId];
        if (!freshRoom) return;
        freshRoom.spectators = freshRoom.spectators?.filter(s => s.id !== playerId);
        delete playerToRoom[playerId];
        delete disconnectTimers[playerId];
      }, graceWindowMs);
    }
  });

  // 11. Handle Rematch (Lobby Play Again)
  socket.on('rematch', (callback?: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room || room.hostId !== playerId || room.status !== 'ENDED') {
      if (callback) callback({ success: false, message: 'Only the host can trigger a rematch when the game is ended.' });
      return;
    }

    // Filter out bots from players list so we don't duplicate them on start
    room.players = room.players.filter(p => !p.id.startsWith('bot-'));
    
    // Reset status and player readies
    room.status = 'LOBBY';
    room.endedAt = undefined;
    room.engineManager = null;
    room.autopilot = undefined;
    clearRoomTimers(roomId);
    room.seed = Math.floor(Math.random() * 1000000000);
    room.players.forEach(p => {
      p.ready = (p.id === room.hostId); // host remains ready, others reset
    });

    io.to(roomId).emit('room_reset_to_lobby', {
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        status: room.status,
        gameType: room.gameType,
        players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
        lobbySettings: room.lobbySettings
      }
    });

    if (callback) callback({ success: true });
    console.log(`Room ${roomId} reset to lobby for rematch by host.`);
  });

  // 12. Handle Change Game Type (Lobby Return & Swap Game)
  socket.on('change_game_type', (payload: { gameType: 'SNAKES_LADDERS' | 'LUDO' | 'UNO' | 'MONOPOLY' }, callback?: Function) => {
    const { playerId, roomId } = socket.data;
    if (!playerId || !roomId) return;

    const room = rooms[roomId];
    if (!room || room.hostId !== playerId) {
      if (callback) callback({ success: false, message: 'Only the host can change the game type.' });
      return;
    }

    const { gameType } = payload;
    if (!['SNAKES_LADDERS', 'LUDO', 'UNO', 'MONOPOLY'].includes(gameType)) {
      if (callback) callback({ success: false, message: 'Invalid game type.' });
      return;
    }

    room.gameType = gameType;
    room.lobbySettings = sanitizeLobbySettings(gameType, {}, room.lobbySettings, room.players.length);
    room.status = 'LOBBY';
    room.endedAt = undefined;
    room.engineManager = null;
    room.seed = Math.floor(Math.random() * 1000000000);
    room.players = room.players.filter(p => !p.id.startsWith('bot-'));
    room.players.forEach(p => {
      p.ready = (p.id === room.hostId);
    });

    io.to(roomId).emit('room_reset_to_lobby', {
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        status: room.status,
        gameType: room.gameType,
        players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected, ready: p.ready, color: p.color })),
        lobbySettings: room.lobbySettings
      }
    });

    if (callback) callback({ success: true });
    console.log(`Room ${roomId} reset to lobby and game type changed to ${gameType} by host.`);
  });
});

function handlePermanentLeave(roomId: string, playerId: string) {
  const room = rooms[roomId];
  if (!room) return;

  const player = room.players.find(p => p.id === playerId);
  const name = player ? player.name : playerId;

  room.players = room.players.filter(p => p.id !== playerId);
  delete playerToRoom[playerId];
  delete disconnectTimers[playerId];
  room.autopilot?.delete(playerId);

  console.log(`Player ${name} permanently left room ${roomId}.`);

  if (room.players.length === 0) {
    delete rooms[roomId];
    console.log(`Room ${roomId} has been deleted since all players left.`);
    return;
  }

  // Host migration if host left
  if (room.hostId === playerId) {
    const nextActiveHost = room.players.find(p => p.connected);
    if (nextActiveHost) {
      room.hostId = nextActiveHost.id;
      io.to(roomId).emit('host_changed', { hostId: room.hostId });
      console.log(`Migrated host of room ${roomId} to player ${nextActiveHost.name}`);
    }
  }

  io.to(roomId).emit('player_left_permanent', { playerId });

  // Fix: a permanently-left player must not stall the game if they were the active player
  // (or otherwise blocking progress, e.g. mid-trade/mid-auction in Monopoly). Force a
  // turn-skip using the same generic removal logic the vote-kick path uses.
  if (room.status === 'PLAYING' && room.engineManager) {
    const freshState = room.engineManager.getCurrentState();
    if (freshState.status === 'ACTIVE') {
      const updatedState = applyPlayerRemovalToGameState(room.engineManager, playerId);

      if (updatedState.status === 'GAME_OVER') {
        room.status = 'ENDED';
        room.endedAt = Date.now();
        emitAuditedGameStateUpdate(room, []);
        io.to(roomId).emit('game_ended', { winnerId: updatedState.winnerId });
        console.log(`Game in room ${roomId} ended after permanent disconnect — winner: ${updatedState.winnerId}`);
        saveMatchOutcome(room, updatedState.winnerId, updatedState).catch(err => {
          console.error('Failed to save match outcome to PostgreSQL:', err);
        });
      } else {
        emitAuditedGameStateUpdate(
          room,
          freshState.gameType === 'MONOPOLY' ? [{ type: 'BANKRUPTCY_DECLARED', playerId, payload: {} }] : []
        );
        runBotTurnIfActive(roomId);
      }
    }
  }
}

const botTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();

function runBotTurnIfActive(roomId: string) {
  if (botTurnTimers.has(roomId)) return;
  const room = rooms[roomId];
  if (!room || room.status !== 'PLAYING' || !room.engineManager) return;

  // Nobody is watching: pause rather than let bots play the whole match alone.
  if (!room.players.some(p => !p.id.startsWith('bot-') && p.connected)) return;
  const state = botView(room, room.engineManager.getCurrentState());
  if (state.status === 'GAME_OVER') return;
  const botPlayerId = getBotActor(state);
  if (!botPlayerId) return;

  const delay = getBotDelay(state, botPlayerId, room.engineManager.getActionLog().at(-1), Math.random, room.lobbySettings?.botSpeed);
  botTurnTimers.set(roomId, setTimeout(() => {
    botTurnTimers.delete(roomId);
    const freshRoom = rooms[roomId];
    if (!freshRoom || freshRoom.status !== 'PLAYING' || !freshRoom.engineManager) return;
    const freshState = botView(freshRoom, freshRoom.engineManager.getCurrentState());
    if (freshState.status === 'GAME_OVER') return;
    // Someone else acted while this bot was "thinking": plan again from the new state.
    if (getBotActor(freshState) !== botPlayerId) {
      runBotTurnIfActive(roomId);
      return;
    }

    const ruleset = (freshRoom.engineManager as any)['ruleset'];
    const gameAction = chooseBotAction(freshState, botPlayerId, ruleset);
    if (!gameAction) return;
    applyRoomAction(roomId, gameAction);
  }, delay));
}

const AUTOPILOT_AFTER_MS = 12_000;
const ABANDONED_SEAT_MS = 10 * 60_000;

/** The game as bots see it: seats on autopilot count as bots. */
function botView(room: GameRoom, state: GameState): GameState {
  if (!room.autopilot?.size) return state;
  return { ...state, players: state.players.map(p => room.autopilot!.has(p.id) ? { ...p, isBot: true } : p) };
}

function setAutopilot(room: GameRoom, playerId: string, on: boolean): void {
  const had = room.autopilot?.has(playerId) ?? false;
  if (on === had && on) return;
  if (on) (room.autopilot ??= new Set()).add(playerId);
  else room.autopilot?.delete(playerId);
  if (on !== had) io.to(room.id).emit('player_autopilot', { playerId, on });
  if (room.status !== 'PLAYING' || !room.engineManager) return;
  // Hand the clock and the next move to whoever now holds the seat.
  emitAuditedGameStateUpdate(room, []);
  runBotTurnIfActive(room.id);
}

/** Applies a server-originated action (bot move or timeout) and runs the usual follow-ups. */
function applyRoomAction(roomId: string, gameAction: GameAction): boolean {
  const room = rooms[roomId];
  if (!room?.engineManager) return false;
  const result = room.engineManager.handleIncomingAction({ ...gameAction, timestamp: Date.now() });
  if (!result.isValid) return false;
  const nextState = room.engineManager.getCurrentState();
  emitAuditedGameStateUpdate(room, result.events);
  emitBotChatter(room, nextState, result.events);

  if (nextState.status === 'GAME_OVER') {
    room.status = 'ENDED';
    room.endedAt = Date.now();
    io.to(roomId).emit('game_ended', { winnerId: nextState.winnerId });
    saveMatchOutcome(room, nextState.winnerId, nextState).catch(err => {
      console.error('Failed to save match outcome to PostgreSQL:', err);
    });
  } else {
    runBotTurnIfActive(roomId);
  }
  return true;
}

/** Bots occasionally react in chat a beat after something happens to them. */
function emitBotChatter(room: GameRoom, state: GameState, events: any[]): void {
  const line = botChatterFor(state, events, Date.now());
  if (!line) return;
  const bot = room.players.find(player => player.id === line.botId);
  if (!bot) return;
  const timer = setTimeout(() => {
    io.to(room.id).emit('chat_message', { playerId: bot.id, senderName: bot.name, text: line.text, timestamp: Date.now() });
  }, 900 + Math.random() * 1600);
  timer.unref?.();
}


// Periodic lifecycle sweep: delete rooms that have sat ENDED with no activity for a while,
// so in-memory `rooms` doesn't grow unbounded across the server's lifetime.
const ENDED_ROOM_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const ROOM_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // run every 5 minutes

const roomSweepInterval = setInterval(() => {
  const now = Date.now();
  for (const roomId of Object.keys(rooms)) {
    const room = rooms[roomId];
    if (room.status === 'ENDED' && room.endedAt && (now - room.endedAt) > ENDED_ROOM_TIMEOUT_MS) {
      delete rooms[roomId];
      room.players.forEach(p => {
        if (playerToRoom[p.id] === roomId) delete playerToRoom[p.id];
      });
      console.log(`Swept stale ENDED room ${roomId} (inactive for over ${ENDED_ROOM_TIMEOUT_MS / 60000} minutes).`);
    }
  }
}, ROOM_SWEEP_INTERVAL_MS);
roomSweepInterval.unref?.();

// Only auto-listen when this file is run directly (e.g. `ts-node src/server.ts` / `node dist/server.js`).
// When imported by a test harness, the caller is responsible for starting httpServer on an
// ephemeral port, so requiring this module doesn't bind a port as a side effect.
if (require.main === module) {
  httpServer.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });

  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`${signal} received; draining connections.`);

    for (const timer of Object.values(disconnectTimers)) clearTimeout(timer);
    io.disconnectSockets(true);

    httpServer.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });

    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

const BASE_LOBBY_SETTINGS = {
  maxPlayers: 4,
  privateRoom: false,
  allowBots: false,
  botSpeed: 'normal',
  startingCash: 1500,
  doubleRentRule: true,
  vacationCash: false,
  auction: false,
  prisonRent: false,
  evenBuild: true,
  mortgage: true,
  randomizeOrder: false,
  cardStacking: true,
  cardDoubles: true,
  /** Seconds a person gets to act before a safe move is made for them; 0 turns it off. */
  turnTimer: 60
};

const TURN_TIMER_CHOICES = [0, 30, 60, 90, 120];

const BOOLEAN_LOBBY_SETTINGS = [
  'privateRoom', 'allowBots', 'doubleRentRule', 'vacationCash', 'auction',
  'prisonRent', 'evenBuild', 'mortgage', 'randomizeOrder', 'cardStacking',
  'cardDoubles'
] as const;

function allowedPlayerCounts(gameType: GameRoom['gameType']): number[] {
  if (gameType === 'LUDO') return [4, 6];
  if (gameType === 'MONOPOLY') return [2, 3, 4];
  return [2, 3, 4, 5, 6];
}

/**
 * Treat lobby settings as server-owned input. Unknown keys and values with the
 * wrong type are ignored, while numeric settings are restricted to the values
 * exposed by the UI. Keeping this centralized also makes rematches and game
 * type changes use the same rules as initial room creation.
 */
function sanitizeLobbySettings(
  gameType: GameRoom['gameType'],
  incoming: unknown,
  previous: Record<string, any> = BASE_LOBBY_SETTINGS,
  currentPlayerCount = 1
): Record<string, any> {
  const source = incoming && typeof incoming === 'object' && !Array.isArray(incoming)
    ? incoming as Record<string, unknown>
    : {};
  const next: Record<string, any> = { ...BASE_LOBBY_SETTINGS, ...previous };

  for (const key of BOOLEAN_LOBBY_SETTINGS) {
    if (typeof source[key] === 'boolean') next[key] = source[key];
  }
  if (source.botSpeed === 'normal' || source.botSpeed === 'fast') next.botSpeed = source.botSpeed;
  if (typeof source.turnTimer === 'number' && TURN_TIMER_CHOICES.includes(source.turnTimer)) next.turnTimer = source.turnTimer;

  if (typeof source.startingCash === 'number' && [1000, 1500, 2000, 2500].includes(source.startingCash)) {
    next.startingCash = source.startingCash;
  }

  const counts = allowedPlayerCounts(gameType);
  if (typeof source.maxPlayers === 'number' && Number.isInteger(source.maxPlayers) && counts.includes(source.maxPlayers)) {
    // Never accept a setting that would silently strand players already in the lobby.
    if (source.maxPlayers >= currentPlayerCount) next.maxPlayers = source.maxPlayers;
  }
  if (!counts.includes(next.maxPlayers) || next.maxPlayers < currentPlayerCount) {
    next.maxPlayers = counts.find(count => count >= currentPlayerCount) ?? counts[counts.length - 1];
  }

  return next;
}

function publicRoomPayload(room: GameRoom) {
  return {
    id: room.id,
    name: room.name,
    hostId: room.hostId,
    status: room.status,
    gameType: room.gameType,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      ready: p.ready,
      color: p.color
    })),
    lobbySettings: room.lobbySettings
  };
}

function connectedRoomSessions(room: GameRoom): PlayerSession[] {
  return [...room.players, ...(room.spectators || [])].filter(session => session.connected && session.socketId);
}

/** Emit a separately redacted state to every human transport in the room. */
/* ------------------------------- Turn timer ------------------------------- */

interface RoomTurnTimer { key: string; playerId: string; deadline: number; durationMs: number; handle: ReturnType<typeof setTimeout> }
const turnTimers = new Map<string, RoomTurnTimer>();
const tradeTimers = new Map<string, { key: string; handle: ReturnType<typeof setTimeout> }>();
const PROGRESS_ACTIONS = new Set(['ROLL_DICE', 'MOVE_TOKEN', 'PLAY_CARD', 'DRAW_CARD', 'END_TURN', 'BUY_PROPERTY', 'BID', 'FOLD', 'PAY_JAIL_FINE', 'DECLARE_BANKRUPTCY']);
const TRADE_RESPONSE_MS = 45_000;

/** The person (not bot) whose input the game is waiting for, if any. */
function waitingOnHuman(state: GameState): string {
  const isHuman = (id?: string) => !!id && state.players.some(player => player.id === id && !player.isBot);
  if (state.gameType === 'MONOPOLY' && state.subState === 'AUCTION') {
    const data = state.gameSpecificState;
    const bidder = data.auctionBidders?.[data.auctionActiveBidderIndex ?? 0];
    return isHuman(bidder) ? bidder : '';
  }
  return isHuman(state.activePlayerId) ? state.activePlayerId : '';
}

function clearRoomTimers(roomId: string): void {
  const turn = turnTimers.get(roomId);
  if (turn) clearTimeout(turn.handle);
  turnTimers.delete(roomId);
  const trade = tradeTimers.get(roomId);
  if (trade) clearTimeout(trade.handle);
  tradeTimers.delete(roomId);
}

/** What a client needs to draw the countdown; remaining time avoids clock skew. */
function turnTimerPayload(roomId: string) {
  const timer = turnTimers.get(roomId);
  return timer ? { playerId: timer.playerId, remainingMs: Math.max(0, timer.deadline - Date.now()), durationMs: timer.durationMs } : null;
}

/**
 * Keeps one countdown per room for whoever the game is waiting on. The clock
 * restarts only when the game moves on (a roll, a card, a new turn), so
 * shuffling mortgages back and forth cannot stall it.
 */
function syncTurnTimers(room: GameRoom): void {
  const roomId = room.id;
  const state = room.engineManager?.getCurrentState();
  const seconds = Number(room.lobbySettings?.turnTimer ?? 0);
  if (!state || room.status !== 'PLAYING' || state.status === 'GAME_OVER') {
    clearRoomTimers(roomId);
    return;
  }

  const lastAction = room.engineManager!.getActionLog().at(-1);
  const progress = lastAction && PROGRESS_ACTIONS.has(lastAction.type) ? state.historyLength : (room.timerProgress ?? 0);
  room.timerProgress = progress;
  const playerId = seconds > 0 ? waitingOnHuman(botView(room, state)) : '';
  const key = `${playerId}|${state.activePlayerId}|${state.subState}|${progress}`;
  const existing = turnTimers.get(roomId);
  if (!playerId) {
    if (existing) clearTimeout(existing.handle);
    turnTimers.delete(roomId);
  } else if (existing?.key !== key) {
    if (existing) clearTimeout(existing.handle);
    const durationMs = seconds * 1000;
    const handle = setTimeout(() => handleTurnTimeout(roomId, key), durationMs);
    handle.unref?.();
    turnTimers.set(roomId, { key, playerId, deadline: Date.now() + durationMs, durationMs, handle });
  }

  // A trade offer to a person expires on its own so the table never waits on it.
  const trade = state.gameSpecificState.activeTrade;
  const receiverIsHuman = trade && state.players.some(player => player.id === trade.receiverId && !player.isBot);
  const tradeKey = receiverIsHuman ? `${trade.proposerId}>${trade.receiverId}:${JSON.stringify(trade.offer)}${JSON.stringify(trade.request)}` : '';
  const existingTrade = tradeTimers.get(roomId);
  if (existingTrade?.key !== tradeKey) {
    if (existingTrade) clearTimeout(existingTrade.handle);
    tradeTimers.delete(roomId);
    if (tradeKey) {
      const handle = setTimeout(() => {
        tradeTimers.delete(roomId);
        const current = rooms[roomId]?.engineManager?.getCurrentState();
        const pending = current?.gameSpecificState.activeTrade;
        if (!pending || pending.receiverId !== trade.receiverId) return;
        applyRoomAction(roomId, { type: 'REJECT_TRADE', playerId: pending.receiverId, payload: { expired: true }, timestamp: Date.now() });
      }, TRADE_RESPONSE_MS);
      handle.unref?.();
      tradeTimers.set(roomId, { key: tradeKey, handle });
    }
  }
}

/** Out of time: make the most conservative legal move until the game moves on. */
function handleTurnTimeout(roomId: string, key: string): void {
  const timer = turnTimers.get(roomId);
  if (!timer || timer.key !== key) return;
  turnTimers.delete(roomId);
  const room = rooms[roomId];
  if (!room?.engineManager || room.status !== 'PLAYING') return;
  const ruleset = (room.engineManager as any)['ruleset'];
  io.to(roomId).emit('turn_timed_out', { playerId: timer.playerId });
  for (let step = 0; step < 40; step++) {
    const state = room.engineManager.getCurrentState();
    if (state.status === 'GAME_OVER' || waitingOnHuman(botView(room, state)) !== timer.playerId) return;
    const action = fallbackAction(state, timer.playerId, ruleset);
    if (!action || !applyRoomAction(roomId, action)) return;
    // Stop once the clock has restarted for a fresh decision.
    if (turnTimers.get(roomId)?.key !== undefined && turnTimers.get(roomId)?.key !== key) return;
  }
}

function emitAuditedGameStarted(room: GameRoom): void {
  if (!room.engineManager) return;
  syncTurnTimers(room);
  for (const session of connectedRoomSessions(room)) {
    io.to(session.socketId!).emit('game_started', {
      roomStatus: room.status,
      room: publicRoomPayload(room),
      gameState: room.engineManager.getAuditedState(session.id),
      turnTimer: turnTimerPayload(room.id)
    });
  }
}

function emitAuditedGameStateUpdate(room: GameRoom, events: any[]): void {
  if (!room.engineManager) return;
  syncTurnTimers(room);
  for (const session of connectedRoomSessions(room)) {
    io.to(session.socketId!).emit('game_state_update', {
      gameState: room.engineManager.getAuditedState(session.id),
      events,
      turnTimer: turnTimerPayload(room.id)
    });
  }
}

export { app, httpServer, io, rooms };
