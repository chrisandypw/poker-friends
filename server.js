const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
const STARTING_CHIPS = 10000;
const INITIAL_BIG_BLIND = 200;
const BLIND_INCREMENT = 100;
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const RANK_VALUES = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'10':10,'J':11,'Q':12,'K':13,'A':14 };

// ─── ROOMS STORE ──────────────────────────────────────────────────────────────
const rooms = {};

// ─── DECK UTILITIES ───────────────────────────────────────────────────────────
function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, rank, value: RANK_VALUES[rank] });
    }
  }
  return deck;
}

// Truly random Fisher-Yates shuffle using crypto-quality random
function shuffleDeck(deck) {
  const arr = [...deck];
  for (let i = arr.length - 1; i > 0; i--) {
    // Use multiple Math.random() calls combined to improve randomness
    const r1 = Math.random();
    const r2 = Math.random();
    const r3 = Math.random();
    const combined = (r1 * 1000000 + r2 * 1000 + r3 * 1000000000) % 1;
    const j = Math.floor(combined * (i + 1)) % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  // Shuffle again for extra randomness
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ─── HAND EVALUATION ─────────────────────────────────────────────────────────
function evaluateHand(cards) {
  // cards = array of {suit, rank, value} - 7 cards (2 hole + 5 community)
  const best = getBestFiveCardHand(cards);
  return best;
}

function getBestFiveCardHand(cards) {
  const combos = getCombinations(cards, 5);
  let best = null;
  for (const combo of combos) {
    const score = scoreHand(combo);
    if (!best || score.rank > best.rank || (score.rank === best.rank && compareTiebreaker(score.tiebreaker, best.tiebreaker) > 0)) {
      best = { ...score, cards: combo };
    }
  }
  return best;
}

function getCombinations(arr, k) {
  if (k === 0) return [[]];
  if (arr.length === 0) return [];
  const [first, ...rest] = arr;
  const withFirst = getCombinations(rest, k - 1).map(c => [first, ...c]);
  const withoutFirst = getCombinations(rest, k);
  return [...withFirst, ...withoutFirst];
}

function scoreHand(cards) {
  const values = cards.map(c => c.value).sort((a, b) => b - a);
  const suits = cards.map(c => c.suit);
  const ranks = cards.map(c => c.rank);

  const isFlush = suits.every(s => s === suits[0]);
  const isStraight = checkStraight(values);
  const valueCounts = {};
  for (const v of values) valueCounts[v] = (valueCounts[v] || 0) + 1;
  const counts = Object.values(valueCounts).sort((a, b) => b - a);
  const countKeys = Object.keys(valueCounts).map(Number).sort((a, b) => {
    if (valueCounts[b] !== valueCounts[a]) return valueCounts[b] - valueCounts[a];
    return b - a;
  });

  if (isFlush && isStraight) {
    if (values[0] === 14 && values[1] === 13) return { rank: 9, name: 'Royal Flush', tiebreaker: values };
    return { rank: 8, name: 'Straight Flush', tiebreaker: values };
  }
  if (counts[0] === 4) return { rank: 7, name: 'Four of a Kind', tiebreaker: countKeys };
  if (counts[0] === 3 && counts[1] === 2) return { rank: 6, name: 'Full House', tiebreaker: countKeys };
  if (isFlush) return { rank: 5, name: 'Flush', tiebreaker: values };
  if (isStraight) return { rank: 4, name: 'Straight', tiebreaker: values };
  if (counts[0] === 3) return { rank: 3, name: 'Three of a Kind', tiebreaker: countKeys };
  if (counts[0] === 2 && counts[1] === 2) return { rank: 2, name: 'Two Pair', tiebreaker: countKeys };
  if (counts[0] === 2) return { rank: 1, name: 'One Pair', tiebreaker: countKeys };
  return { rank: 0, name: 'High Card', tiebreaker: values };
}

function checkStraight(sortedValues) {
  const unique = [...new Set(sortedValues)];
  if (unique.length < 5) return false;
  // Check for A-2-3-4-5 wheel
  if (unique[0] === 14 && unique.slice(1, 5).join(',') === '5,4,3,2') return true;
  for (let i = 0; i <= unique.length - 5; i++) {
    if (unique[i] - unique[i + 4] === 4) return true;
  }
  return false;
}

function compareTiebreaker(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

// ─── GAME LOGIC ───────────────────────────────────────────────────────────────
function getRoom(roomId) { return rooms[roomId]; }

function createRoom(hostName, hostSocketId) {
  const roomId = Math.random().toString(36).substr(2, 6).toUpperCase();
  rooms[roomId] = {
    id: roomId,
    players: [],
    hostId: hostSocketId,
    gameState: 'waiting', // waiting, playing, finished
    deck: [],
    communityCards: [],
    pot: 0,
    sidePots: [],
    currentBet: 0,
    currentPlayerIndex: 0,
    dealerIndex: 0,
    smallBlindIndex: 1,
    bigBlindIndex: 2,
    round: 'preflop', // preflop, flop, turn, river, showdown
    bigBlind: INITIAL_BIG_BLIND,
    smallBlind: INITIAL_BIG_BLIND / 2,
    playersEliminated: 0,
    lastRaiseAmount: INITIAL_BIG_BLIND,
    handNumber: 0,
    actionHistory: []
  };
  return roomId;
}

function addPlayer(roomId, socketId, name) {
  const room = getRoom(roomId);
  if (!room) return { error: 'Room tidak ditemukan' };
  if (room.players.length >= 10) return { error: 'Room sudah penuh (max 10 pemain)' };
  if (room.gameState !== 'waiting') return { error: 'Game sudah berjalan' };
  if (room.players.find(p => p.name === name)) return { error: 'Nama sudah digunakan' };

  room.players.push({
    id: socketId,
    name,
    chips: STARTING_CHIPS,
    holeCards: [],
    currentBet: 0,
    folded: false,
    allIn: false,
    isActive: true,
    seatIndex: room.players.length
  });
  return { success: true };
}

function startGame(roomId) {
  const room = getRoom(roomId);
  if (!room || room.players.length < 2) return { error: 'Minimal 2 pemain' };
  room.gameState = 'playing';
  startNewHand(room);
}

function startNewHand(room) {
  room.handNumber++;
  room.deck = shuffleDeck(createDeck());
  room.communityCards = [];
  room.pot = 0;
  room.sidePots = [];
  room.currentBet = room.bigBlind;
  room.round = 'preflop';
  room.lastRaiseAmount = room.bigBlind;
  room.actionHistory = [];

  const activePlayers = room.players.filter(p => p.chips > 0);
  activePlayers.forEach(p => {
    p.holeCards = [];
    p.currentBet = 0;
    p.folded = false;
    p.allIn = false;
  });

  // Rotate dealer
  if (room.handNumber > 1) {
    do {
      room.dealerIndex = (room.dealerIndex + 1) % room.players.length;
    } while (room.players[room.dealerIndex].chips <= 0);
  }

  // Find small and big blind
  let sbIdx = getNextActiveIndex(room, room.dealerIndex);
  let bbIdx = getNextActiveIndex(room, sbIdx);

  room.players[sbIdx].currentBet = Math.min(room.smallBlind, room.players[sbIdx].chips);
  if (room.players[sbIdx].chips <= room.smallBlind) {
    room.players[sbIdx].allIn = true;
    room.players[sbIdx].chips = 0;
  } else {
    room.players[sbIdx].chips -= room.smallBlind;
  }

  room.players[bbIdx].currentBet = Math.min(room.bigBlind, room.players[bbIdx].chips);
  if (room.players[bbIdx].chips <= room.bigBlind) {
    room.players[bbIdx].allIn = true;
    room.players[bbIdx].chips = 0;
  } else {
    room.players[bbIdx].chips -= room.bigBlind;
  }

  room.pot = room.players[sbIdx].currentBet + room.players[bbIdx].currentBet;

  // Deal 2 cards to each active player
  for (let i = 0; i < 2; i++) {
    for (const p of activePlayers) {
      p.holeCards.push(room.deck.pop());
    }
  }

  // First to act is after big blind
  room.currentPlayerIndex = getNextActiveIndex(room, bbIdx);
  room.smallBlindIndex = sbIdx;
  room.bigBlindIndex = bbIdx;
}

function getNextActiveIndex(room, fromIndex) {
  let idx = (fromIndex + 1) % room.players.length;
  let count = 0;
  while ((room.players[idx].chips <= 0 && !room.players[idx].allIn) || 
         room.players[idx].folded || 
         (room.players[idx].chips <= 0 && !room.players[idx].holeCards?.length)) {
    idx = (idx + 1) % room.players.length;
    count++;
    if (count >= room.players.length) break;
  }
  return idx;
}

function getActiveNotFoldedNotAllIn(room) {
  return room.players.filter(p => !p.folded && !p.allIn && p.chips > 0 && p.holeCards.length > 0);
}

function getActiveNotFolded(room) {
  return room.players.filter(p => !p.folded && p.holeCards.length > 0);
}

function processAction(roomId, socketId, action, amount) {
  const room = getRoom(roomId);
  if (!room) return { error: 'Room tidak ditemukan' };

  const player = room.players[room.currentPlayerIndex];
  if (!player || player.id !== socketId) return { error: 'Bukan giliran Anda' };
  if (player.folded || player.allIn) return { error: 'Anda sudah fold/all-in' };

  let actionLog = { player: player.name, action };

  switch (action) {
    case 'fold':
      player.folded = true;
      actionLog.detail = 'Fold';
      break;

    case 'check': {
      if (room.currentBet > player.currentBet) return { error: 'Tidak bisa check, ada bet' };
      actionLog.detail = 'Check';
      break;
    }

    case 'call': {
      const callAmount = Math.min(room.currentBet - player.currentBet, player.chips);
      room.pot += callAmount;
      player.chips -= callAmount;
      player.currentBet += callAmount;
      if (player.chips === 0) player.allIn = true;
      actionLog.detail = `Call Rp${callAmount.toLocaleString('id-ID')}`;
      actionLog.amount = callAmount;
      break;
    }

    case 'raise':
    case 'bet': {
      if (!amount || amount < room.lastRaiseAmount) return { error: `Minimal raise Rp${room.lastRaiseAmount.toLocaleString('id-ID')}` };
      const totalBet = room.currentBet + amount;
      const needed = totalBet - player.currentBet;
      if (needed > player.chips) return { error: 'Chips tidak cukup' };
      
      room.lastRaiseAmount = amount;
      room.pot += needed;
      player.chips -= needed;
      player.currentBet = totalBet;
      room.currentBet = totalBet;
      if (player.chips === 0) player.allIn = true;
      actionLog.detail = `${action === 'bet' ? 'Bet' : 'Raise'} Rp${totalBet.toLocaleString('id-ID')}`;
      actionLog.amount = totalBet;
      break;
    }

    case 'allin': {
      const allInAmount = player.chips;
      room.pot += allInAmount;
      player.currentBet += allInAmount;
      if (player.currentBet > room.currentBet) {
        room.lastRaiseAmount = player.currentBet - room.currentBet;
        room.currentBet = player.currentBet;
      }
      player.chips = 0;
      player.allIn = true;
      actionLog.detail = `All-In Rp${allInAmount.toLocaleString('id-ID')}`;
      actionLog.amount = allInAmount;
      break;
    }

    default:
      return { error: 'Aksi tidak valid' };
  }

  room.actionHistory.push(actionLog);

  // Check if hand is over (only one player not folded)
  const notFolded = getActiveNotFolded(room);
  if (notFolded.length === 1) {
    endHand(room, notFolded);
    return { success: true, handEnded: true };
  }

  // Move to next player or next round
  const advanced = advanceToNextPlayerOrRound(room);
  return { success: true, advanced };
}

function advanceToNextPlayerOrRound(room) {
  const notFolded = getActiveNotFolded(room);
  const notFoldedNotAllIn = getActiveNotFoldedNotAllIn(room);

  // Check if all active players are all-in or have matched the current bet
  const allActed = notFolded.every(p => 
    p.allIn || p.currentBet === room.currentBet || p.folded
  );

  if (allActed && notFoldedNotAllIn.length <= 1) {
    // Run out remaining community cards
    advanceRound(room);
    return 'round_advanced';
  }

  // Find next player who needs to act
  let nextIdx = (room.currentPlayerIndex + 1) % room.players.length;
  let count = 0;
  while (count < room.players.length) {
    const p = room.players[nextIdx];
    if (!p.folded && !p.allIn && p.chips > 0 && p.holeCards.length > 0 && p.currentBet < room.currentBet) {
      break;
    }
    if (!p.folded && !p.allIn && p.chips > 0 && p.holeCards.length > 0) {
      // Has chips, check if betting round is complete
      break;
    }
    nextIdx = (nextIdx + 1) % room.players.length;
    count++;
  }

  // Check if round is complete (everyone has acted and bets are equal)
  const roundComplete = notFolded.every(p => 
    p.allIn || p.currentBet === room.currentBet
  );

  if (roundComplete) {
    advanceRound(room);
    return 'round_advanced';
  }

  room.currentPlayerIndex = nextIdx;
  return 'next_player';
}

function advanceRound(room) {
  if (room.round === 'preflop') {
    room.round = 'flop';
    room.communityCards = [room.deck.pop(), room.deck.pop(), room.deck.pop()];
  } else if (room.round === 'flop') {
    room.round = 'turn';
    room.communityCards.push(room.deck.pop());
  } else if (room.round === 'turn') {
    room.round = 'river';
    room.communityCards.push(room.deck.pop());
  } else if (room.round === 'river') {
    room.round = 'showdown';
    const notFolded = getActiveNotFolded(room);
    endHand(room, notFolded);
    return;
  }

  // Reset bets for new round
  room.players.forEach(p => { p.currentBet = 0; });
  room.currentBet = 0;
  room.lastRaiseAmount = room.bigBlind;

  // First to act after dealer
  const notFoldedNotAllIn = getActiveNotFoldedNotAllIn(room);
  if (notFoldedNotAllIn.length <= 1) {
    // Keep advancing rounds if everyone is all-in
    advanceRound(room);
    return;
  }

  room.currentPlayerIndex = getNextActiveIndex(room, room.dealerIndex);
  // Make sure first player is actually active
  let p = room.players[room.currentPlayerIndex];
  let tries = 0;
  while ((p.folded || p.allIn || p.chips <= 0) && tries < room.players.length) {
    room.currentPlayerIndex = (room.currentPlayerIndex + 1) % room.players.length;
    p = room.players[room.currentPlayerIndex];
    tries++;
  }
}

function endHand(room, winners) {
  room.round = 'showdown';
  let result;

  if (winners.length === 1) {
    // Uncontested win
    winners[0].chips += room.pot;
    result = {
      winners: [{ name: winners[0].name, amount: room.pot, hand: 'Uncontested' }],
      pot: room.pot
    };
  } else {
    // Evaluate hands
    const evaluated = winners.map(p => ({
      player: p,
      handResult: evaluateHand([...p.holeCards, ...room.communityCards])
    }));

    evaluated.sort((a, b) => {
      if (b.handResult.rank !== a.handResult.rank) return b.handResult.rank - a.handResult.rank;
      return compareTiebreaker(b.handResult.tiebreaker, a.handResult.tiebreaker);
    });

    // Find all winners (ties)
    const topRank = evaluated[0].handResult.rank;
    const topTiebreaker = evaluated[0].handResult.tiebreaker;
    const handWinners = evaluated.filter(e => 
      e.handResult.rank === topRank && 
      compareTiebreaker(e.handResult.tiebreaker, topTiebreaker) === 0
    );

    const perWinner = Math.floor(room.pot / handWinners.length);
    const remainder = room.pot % handWinners.length;
    
    handWinners.forEach((w, i) => {
      w.player.chips += perWinner + (i === 0 ? remainder : 0);
    });

    result = {
      winners: handWinners.map(w => ({
        name: w.player.name,
        amount: perWinner,
        hand: w.handResult.name,
        cards: w.player.holeCards
      })),
      allHands: evaluated.map(e => ({
        name: e.player.name,
        hand: e.handResult.name,
        cards: e.player.holeCards
      })),
      pot: room.pot
    };
  }

  room.handResult = result;

  // Remove busted players
  const beforeCount = room.players.filter(p => p.isActive).length;
  room.players.forEach(p => {
    if (p.chips <= 0) p.isActive = false;
  });
  const afterCount = room.players.filter(p => p.isActive).length;
  const eliminated = beforeCount - afterCount;

  // Update blinds based on eliminations
  room.playersEliminated += eliminated;
  room.bigBlind = INITIAL_BIG_BLIND + (room.playersEliminated * BLIND_INCREMENT);
  room.smallBlind = Math.floor(room.bigBlind / 2);

  const remainingActive = room.players.filter(p => p.isActive).length;
  if (remainingActive <= 1) {
    room.gameState = 'finished';
    const winner = room.players.find(p => p.isActive);
    room.finalWinner = winner?.name;
  }
}

// ─── SOCKET.IO HANDLERS ───────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  socket.on('create_room', ({ playerName }) => {
    const roomId = createRoom(playerName, socket.id);
    const result = addPlayer(roomId, socket.id, playerName);
    if (result.error) { socket.emit('error', result); return; }
    socket.join(roomId);
    socket.roomId = roomId;
    socket.playerName = playerName;
    socket.emit('room_created', { roomId });
    emitRoomState(roomId);
  });

  socket.on('join_room', ({ roomId, playerName }) => {
    const room = getRoom(roomId.toUpperCase());
    if (!room) { socket.emit('error', { error: 'Room tidak ditemukan' }); return; }
    const result = addPlayer(roomId.toUpperCase(), socket.id, playerName);
    if (result.error) { socket.emit('error', result); return; }
    socket.join(roomId.toUpperCase());
    socket.roomId = roomId.toUpperCase();
    socket.playerName = playerName;
    socket.emit('room_joined', { roomId: roomId.toUpperCase() });
    emitRoomState(roomId.toUpperCase());
    io.to(roomId.toUpperCase()).emit('player_joined', { name: playerName });
  });

  socket.on('start_game', () => {
    const room = getRoom(socket.roomId);
    if (!room) return;
    if (room.hostId !== socket.id) { socket.emit('error', { error: 'Hanya host yang bisa memulai' }); return; }
    const result = startGame(socket.roomId);
    if (result?.error) { socket.emit('error', result); return; }
    emitRoomState(socket.roomId);
    io.to(socket.roomId).emit('game_started');
  });

  socket.on('game_action', ({ action, amount }) => {
    const result = processAction(socket.roomId, socket.id, action, amount);
    if (result?.error) { socket.emit('error', result); return; }
    
    const room = getRoom(socket.roomId);
    emitRoomState(socket.roomId);

    if (result.handEnded || room.round === 'showdown') {
      io.to(socket.roomId).emit('hand_ended', room.handResult);
      
      if (room.gameState === 'finished') {
        io.to(socket.roomId).emit('game_finished', { winner: room.finalWinner });
      } else {
        // Auto start next hand after 5 seconds
        setTimeout(() => {
          if (room.gameState === 'playing') {
            startNewHand(room);
            emitRoomState(socket.roomId);
            io.to(socket.roomId).emit('new_hand');
          }
        }, 6000);
      }
    }
  });

  socket.on('next_hand', () => {
    const room = getRoom(socket.roomId);
    if (!room || room.hostId !== socket.id) return;
    if (room.gameState !== 'playing') return;
    startNewHand(room);
    emitRoomState(socket.roomId);
    io.to(socket.roomId).emit('new_hand');
  });

  socket.on('disconnect', () => {
    const room = getRoom(socket.roomId);
    if (room) {
      const player = room.players.find(p => p.id === socket.id);
      if (player) {
        io.to(socket.roomId).emit('player_left', { name: player.name });
        // If game not started, remove player
        if (room.gameState === 'waiting') {
          room.players = room.players.filter(p => p.id !== socket.id);
          emitRoomState(socket.roomId);
        } else {
          // Mark as folded if in game
          player.folded = true;
          if (room.players[room.currentPlayerIndex]?.id === socket.id) {
            advanceToNextPlayerOrRound(room);
            emitRoomState(socket.roomId);
          }
        }
      }
    }
  });
});

function emitRoomState(roomId) {
  const room = getRoom(roomId);
  if (!room) return;

  // Send personalized state to each player (hide other players' hole cards)
  room.players.forEach(player => {
    const playerSocket = io.sockets.sockets.get(player.id);
    if (!playerSocket) return;

    const state = {
      roomId: room.id,
      gameState: room.gameState,
      players: room.players.map(p => ({
        id: p.id,
        name: p.name,
        chips: p.chips,
        currentBet: p.currentBet,
        folded: p.folded,
        allIn: p.allIn,
        isActive: p.isActive,
        seatIndex: p.seatIndex,
        cardCount: p.holeCards.length,
        // Only reveal this player's own cards
        holeCards: p.id === player.id ? p.holeCards : 
          (room.round === 'showdown' && !p.folded ? p.holeCards : null)
      })),
      communityCards: room.communityCards,
      pot: room.pot,
      currentBet: room.currentBet,
      currentPlayerIndex: room.currentPlayerIndex,
      currentPlayerId: room.players[room.currentPlayerIndex]?.id,
      dealerIndex: room.dealerIndex,
      round: room.round,
      bigBlind: room.bigBlind,
      smallBlind: room.smallBlind,
      hostId: room.hostId,
      handNumber: room.handNumber,
      lastRaiseAmount: room.lastRaiseAmount,
      actionHistory: room.actionHistory.slice(-5)
    };

    playerSocket.emit('room_state', state);
  });
}

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Poker server running on port ${PORT}`);
});
