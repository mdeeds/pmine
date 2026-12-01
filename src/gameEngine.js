export const TURN_DURATION_MS = 15000;

export const BOARD_PRESETS = {
  compact: { key: 'compact', label: 'Compact (10×10)', rows: 10, cols: 10, mines: 15 },
  classic: { key: 'classic', label: 'Classic (16×16)', rows: 16, cols: 16, mines: 40 },
  large: { key: 'large', label: 'Large (16×24)', rows: 16, cols: 24, mines: 72 },
};

export const DEFAULT_CUSTOM_CONFIG = { rows: 16, cols: 20, mines: 32 };

export function sanitizeCustomConfig(raw) {
  const rows = Math.max(6, Math.min(24, Math.floor(Number(raw?.rows) || DEFAULT_CUSTOM_CONFIG.rows)));
  const cols = Math.max(6, Math.min(30, Math.floor(Number(raw?.cols) || DEFAULT_CUSTOM_CONFIG.cols)));
  const maxMines = Math.max(1, rows * cols - 1);
  const mines = Math.max(1, Math.min(maxMines, Math.floor(Number(raw?.mines) || DEFAULT_CUSTOM_CONFIG.mines)));
  return { rows, cols, mines };
}

export function resolveBoardConfig(presetKey, customConfig) {
  if (presetKey === 'custom') {
    const clean = sanitizeCustomConfig(customConfig);
    return {
      key: 'custom',
      label: `Custom (${clean.rows}×${clean.cols})`,
      ...clean,
    };
  }
  return BOARD_PRESETS[presetKey] || BOARD_PRESETS.classic;
}

const PLAYER_COLORS = [
  '#2563eb', // blue
  '#0f766e', // teal
  '#d97706', // amber
  '#9333ea', // purple
  '#e11d48', // rose
  '#0284c7', // sky
  '#65a30d', // lime
  '#c2410c', // orange
];

const ADJACENT_OFFSETS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1],  [1, 0],  [1, 1],
];

export function cellKey(r, c) {
  return `${r},${c}`;
}

export function roundPoints(val) {
  return Math.round(val * 10000) / 10000;
}

export function formatPoints(val) {
  const num = Number(val) || 0;
  if (Math.abs(num - Math.round(num)) < 0.005) {
    return String(Math.round(num));
  }
  return num.toFixed(2).replace(/\.?0+$/, '');
}

export function formatShare(share) {
  const num = Number(share) || 0;
  if (num >= 1) return '1×';
  if (num >= 0.01) return `${Number(num.toFixed(4))}×`;
  return `${num.toExponential(1)}×`;
}

function createEmptyBoard(rows, cols) {
  const board = [];
  for (let r = 0; r < rows; r += 1) {
    const row = [];
    for (let c = 0; c < cols; c += 1) {
      row.push({
        r,
        c,
        revealed: false,
        isMine: false,
        autoFlagged: false,
        adjacentMines: 0,
        revealedInRound: null,
        explodedBy: [],
        sweptBy: [],
      });
    }
    board.push(row);
  }
  return board;
}

export function createHostGameState({
  roomCode,
  presetKey = 'classic',
  customConfig = DEFAULT_CUSTOM_CONFIG,
  hostPlayer,
}) {
  const cleanCustom = sanitizeCustomConfig(customConfig);
  const config = resolveBoardConfig(presetKey, cleanCustom);
  return {
    roomCode,
    presetKey: config.key,
    customConfig: cleanCustom,
    rows: config.rows,
    cols: config.cols,
    mineCount: config.mines,
    status: 'LOBBY', // 'LOBBY' | 'PLAYING' | 'GAME_OVER'
    round: 1,
    turnPhase: 'WAITING_FIRST_PICK', // 'WAITING_FIRST_PICK' | 'COUNTDOWN'
    turnDeadline: null,
    minesPlaced: false,
    mines: new Set(),
    adjacentGrid: null,
    board: createEmptyBoard(config.rows, config.cols),
    players: hostPlayer ? [createPlayerRecord(hostPlayer, 0)] : [],
    lastRoundSummary: null,
    endReason: null,
    eventsLog: [],
  };
}

function createPlayerRecord({ id, name }, colorIndex) {
  return {
    id,
    name: sanitizeName(name),
    color: PLAYER_COLORS[colorIndex % PLAYER_COLORS.length],
    storedPoints: 0,
    tempPoints: 0,
    share: 1.0,
    status: 'alive', // 'alive' | 'eliminated'
    connected: true,
    pendingAction: null, // null | { type: 'sweep', r, c } | { type: 'store' }
  };
}

export function sanitizeName(name) {
  const trimmed = String(name || '').trim().slice(0, 20);
  return trimmed || 'Player';
}

export function addOrReconnectPlayer(state, { id, name }) {
  const existing = state.players.find((p) => p.id === id);
  if (existing) {
    existing.connected = true;
    if (name && name.trim()) {
      existing.name = sanitizeName(name);
    }
    return existing;
  }
  const player = createPlayerRecord({ id, name }, state.players.length);
  state.players.push(player);
  return player;
}

export function markPlayerDisconnected(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return false;
  player.connected = false;
  return true;
}

export function updateLobbyPreset(state, presetKey, customConfig) {
  if (state.status !== 'LOBBY') return false;
  if (presetKey !== 'custom' && !BOARD_PRESETS[presetKey]) return false;
  if (customConfig) {
    state.customConfig = sanitizeCustomConfig(customConfig);
  }
  const config = resolveBoardConfig(presetKey, state.customConfig);
  state.presetKey = config.key;
  state.rows = config.rows;
  state.cols = config.cols;
  state.mineCount = config.mines;
  state.board = createEmptyBoard(config.rows, config.cols);
  return true;
}

export function startGame(state) {
  const config = resolveBoardConfig(state.presetKey, state.customConfig);
  state.rows = config.rows;
  state.cols = config.cols;
  state.mineCount = config.mines;
  state.status = 'PLAYING';
  state.round = 1;
  state.turnPhase = 'WAITING_FIRST_PICK';
  state.turnDeadline = null;
  state.minesPlaced = false;
  state.mines = new Set();
  state.adjacentGrid = null;
  state.board = createEmptyBoard(config.rows, config.cols);
  state.lastRoundSummary = null;
  state.endReason = null;
  state.eventsLog = [];

  // Keep connected players (drop disconnected ones from previous match)
  state.players = state.players.filter((p) => p.connected);
  state.players.forEach((p, idx) => {
    p.color = PLAYER_COLORS[idx % PLAYER_COLORS.length];
    p.storedPoints = 0;
    p.tempPoints = 0;
    p.share = 1.0;
    p.status = 'alive';
    p.pendingAction = null;
  });
}

function placeMinesSafely(state, excludedKeys) {
  const { rows, cols, mineCount } = state;
  const candidates = [];
  const fallback = [];

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const k = cellKey(r, c);
      if (excludedKeys.has(k)) {
        fallback.push(k);
      } else {
        candidates.push(k);
      }
    }
  }

  shuffleArray(candidates);
  shuffleArray(fallback);

  const mines = new Set();
  for (let i = 0; i < mineCount; i += 1) {
    if (i < candidates.length) {
      mines.add(candidates[i]);
    } else {
      mines.add(fallback[i - candidates.length]);
    }
  }

  const adj = Array.from({ length: rows }, () => Array(cols).fill(0));
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (mines.has(cellKey(r, c))) continue;
      let count = 0;
      for (const [dr, dc] of ADJACENT_OFFSETS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && mines.has(cellKey(nr, nc))) {
          count += 1;
        }
      }
      adj[r][c] = count;
    }
  }

  state.mines = mines;
  state.adjacentGrid = adj;
  state.minesPlaced = true;
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

export function getLivingActivePlayers(state) {
  return state.players.filter(
    (p) => p.status === 'alive' && (p.connected || p.pendingAction !== null)
  );
}

export function submitPlayerAction(state, playerId, action, now = Date.now()) {
  if (state.status !== 'PLAYING') return { changed: false, resolved: false };
  const player = state.players.find((p) => p.id === playerId);
  if (!player || player.status !== 'alive' || !player.connected) {
    return { changed: false, resolved: false };
  }

  if (action.type === 'sweep') {
    const { r, c } = action;
    if (r < 0 || r >= state.rows || c < 0 || c >= state.cols) {
      return { changed: false, resolved: false };
    }
    if (state.board[r][c].revealed || state.board[r][c].autoFlagged) {
      return { changed: false, resolved: false };
    }
    player.pendingAction = { type: 'sweep', r, c };
  } else if (action.type === 'store') {
    player.pendingAction = { type: 'store' };
  } else if (action.type === 'clear') {
    player.pendingAction = null;
    return { changed: true, resolved: false };
  } else {
    return { changed: false, resolved: false };
  }

  if (state.turnPhase === 'WAITING_FIRST_PICK') {
    state.turnPhase = 'COUNTDOWN';
    state.turnDeadline = now + TURN_DURATION_MS;
  }

  const livingActive = getLivingActivePlayers(state);
  const allReady = livingActive.length > 0 && livingActive.every((p) => p.pendingAction !== null);

  if (allReady) {
    resolveRound(state);
    return { changed: true, resolved: true };
  }

  return { changed: true, resolved: false };
}

export function checkCountdownExpiry(state, now = Date.now()) {
  if (
    state.status === 'PLAYING' &&
    state.turnPhase === 'COUNTDOWN' &&
    state.turnDeadline !== null &&
    now >= state.turnDeadline
  ) {
    resolveRound(state);
    return true;
  }
  return false;
}

function revealAllMinesOnBoard(state) {
  for (const k of state.mines) {
    const [rStr, cStr] = k.split(',');
    const r = Number(rStr);
    const c = Number(cStr);
    const cell = state.board[r][c];
    cell.revealed = true;
    cell.isMine = true;
  }
}

export function applyObviousMineFlags(state) {
  let newlyFlagged = 0;

  for (let r = 0; r < state.rows; r += 1) {
    for (let c = 0; c < state.cols; c += 1) {
      const cell = state.board[r][c];
      if (!cell.revealed || cell.isMine || cell.adjacentMines <= 0) continue;

      const unrevealedNeighbors = [];
      let revealedMineCount = 0;

      for (const [dr, dc] of ADJACENT_OFFSETS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= state.rows || nc < 0 || nc >= state.cols) continue;
        const neighbor = state.board[nr][nc];
        if (!neighbor.revealed) {
          unrevealedNeighbors.push(neighbor);
        } else if (neighbor.isMine) {
          revealedMineCount += 1;
        }
      }

      if (
        unrevealedNeighbors.length > 0 &&
        unrevealedNeighbors.length + revealedMineCount === cell.adjacentMines
      ) {
        for (const neighbor of unrevealedNeighbors) {
          if (!neighbor.autoFlagged) {
            neighbor.autoFlagged = true;
            newlyFlagged += 1;
          }
        }
      }
    }
  }

  return newlyFlagged;
}

function floodFillSafeRegion(state, startR, startC) {
  const revealedSet = new Set();
  const queue = [[startR, startC]];
  const startKey = cellKey(startR, startC);
  revealedSet.add(startKey);

  let head = 0;
  while (head < queue.length) {
    const [r, c] = queue[head];
    head += 1;
    const adj = state.adjacentGrid[r][c];
    if (adj !== 0) continue;

    for (const [dr, dc] of ADJACENT_OFFSETS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= state.rows || nc < 0 || nc >= state.cols) continue;
      const nk = cellKey(nr, nc);
      if (revealedSet.has(nk)) continue;
      if (state.board[nr][nc].revealed) continue;
      if (state.mines.has(nk)) continue;
      revealedSet.add(nk);
      queue.push([nr, nc]);
    }
  }

  return revealedSet;
}

export function resolveRound(state) {
  if (state.status !== 'PLAYING') return;

  const livingActive = getLivingActivePlayers(state);
  const summaryNotes = [];

  // 1. Check if ALL living active players chose "store" simultaneously
  if (
    livingActive.length > 0 &&
    livingActive.every((p) => p.pendingAction && p.pendingAction.type === 'store')
  ) {
    state.status = 'GAME_OVER';
    state.endReason = 'ALL_STORED';
    state.turnPhase = 'WAITING_FIRST_PICK';
    state.turnDeadline = null;
    for (const p of state.players) {
      p.pendingAction = null;
    }
    if (!state.minesPlaced) {
      placeMinesSafely(state, new Set());
    }
    revealAllMinesOnBoard(state);
    state.lastRoundSummary = {
      round: state.round,
      notes: ['All living players stored at once — game ended before temporary points were banked.'],
      type: 'end',
    };
    state.eventsLog.unshift({ round: state.round, notes: state.lastRoundSummary.notes });
    state.eventsLog = state.eventsLog.slice(0, 12);
    return;
  }

  // 2. Process individual "store" actions
  const storingPlayers = livingActive.filter((p) => p.pendingAction?.type === 'store');
  for (const p of storingPlayers) {
    const banked = roundPoints(p.tempPoints);
    p.storedPoints = roundPoints(p.storedPoints + banked);
    p.tempPoints = 0;
    p.share = p.share * 0.5;
    summaryNotes.push(
      `${p.name} stored ${formatPoints(banked)} pts (share → ${formatShare(p.share)})`
    );
  }

  // 3. Process sweep picks
  const sweepPicks = livingActive
    .filter((p) => p.pendingAction?.type === 'sweep')
    .map((p) => ({
      player: p,
      r: p.pendingAction.r,
      c: p.pendingAction.c,
      key: cellKey(p.pendingAction.r, p.pendingAction.c),
    }));

  if (!state.minesPlaced && sweepPicks.length > 0) {
    const excluded = new Set(sweepPicks.map((sp) => sp.key));
    placeMinesSafely(state, excluded);
  }

  const mineHits = [];
  const safePicks = [];

  for (const pick of sweepPicks) {
    if (state.board[pick.r][pick.c].revealed) continue;
    state.board[pick.r][pick.c].sweptBy.push({
      id: pick.player.id,
      name: pick.player.name,
      color: pick.player.color,
      round: state.round,
    });

    if (state.mines.has(pick.key)) {
      mineHits.push(pick);
    } else {
      safePicks.push(pick);
    }
  }

  // 3a. Handle mine hits (lose all unstored points, half of stored points, and half of share)
  for (const hit of mineHits) {
    const cell = state.board[hit.r][hit.c];
    cell.revealed = true;
    cell.isMine = true;
    cell.revealedInRound = state.round;
    if (!cell.explodedBy.includes(hit.player.id)) {
      cell.explodedBy.push(hit.player.id);
    }
    const lostTemp = roundPoints(hit.player.tempPoints);
    const prevStored = roundPoints(hit.player.storedPoints);
    const lostStored = roundPoints(prevStored * 0.5);
    hit.player.tempPoints = 0;
    hit.player.storedPoints = roundPoints(prevStored - lostStored);
    hit.player.share = hit.player.share * 0.5;

    const penaltyParts = [];
    if (lostTemp > 0) penaltyParts.push(`-${formatPoints(lostTemp)} unbanked`);
    if (lostStored > 0) penaltyParts.push(`stored → ${formatPoints(hit.player.storedPoints)}`);
    penaltyParts.push(`share → ${formatShare(hit.player.share)}`);
    summaryNotes.push(`${hit.player.name} hit a mine (${penaltyParts.join(', ')})`);
  }

  // 3b. Handle safe picks & region sharing
  if (safePicks.length > 0) {
    const pickRegions = safePicks.map((pick) => ({
      pick,
      cells: floodFillSafeRegion(state, pick.r, pick.c),
    }));

    // Union-Find to merge picks whose revealed regions overlap
    const parent = pickRegions.map((_, idx) => idx);
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const cellToPickIndex = new Map();
    pickRegions.forEach((entry, idx) => {
      for (const k of entry.cells) {
        if (cellToPickIndex.has(k)) {
          union(idx, cellToPickIndex.get(k));
        } else {
          cellToPickIndex.set(k, idx);
        }
      }
    });

    // Group picks by region root
    const groups = new Map();
    pickRegions.forEach((entry, idx) => {
      const root = find(idx);
      if (!groups.has(root)) {
        groups.set(root, { picks: [], cells: new Set() });
      }
      const g = groups.get(root);
      g.picks.push(entry.pick);
      for (const k of entry.cells) {
        g.cells.add(k);
      }
    });

    for (const group of groups.values()) {
      const clearedCount = group.cells.size;
      const totalShare = group.picks.reduce((acc, item) => acc + item.player.share, 0);

      // Reveal all cells in this region
      for (const k of group.cells) {
        const [rStr, cStr] = k.split(',');
        const r = Number(rStr);
        const c = Number(cStr);
        const cell = state.board[r][c];
        cell.revealed = true;
        cell.isMine = false;
        cell.adjacentMines = state.adjacentGrid[r][c];
        cell.revealedInRound = state.round;
      }

      if (group.picks.length === 1) {
        const sole = group.picks[0].player;
        sole.tempPoints = roundPoints(sole.tempPoints + clearedCount);
        summaryNotes.push(
          `${sole.name} cleared ${clearedCount} ${clearedCount === 1 ? 'square' : 'squares'} (+${formatPoints(clearedCount)})`
        );
      } else {
        const parts = group.picks.map((item) => {
          const shareFraction = totalShare > 0 ? item.player.share / totalShare : 1 / group.picks.length;
          const earned = roundPoints(clearedCount * shareFraction);
          item.player.tempPoints = roundPoints(item.player.tempPoints + earned);
          return `${item.player.name} +${formatPoints(earned)}`;
        });
        summaryNotes.push(
          `Shared ${clearedCount}-square region: ${parts.join(', ')}`
        );
      }
    }
  }

  const newlyAutoFlagged = applyObviousMineFlags(state);
  if (newlyAutoFlagged > 0) {
    summaryNotes.push(
      `Auto-flagged ${newlyAutoFlagged} obvious ${newlyAutoFlagged === 1 ? 'mine' : 'mines'}`
    );
  }

  if (summaryNotes.length === 0) {
    summaryNotes.push('Timer expired with no moves.');
  }

  // 4. Clear pending actions
  for (const p of state.players) {
    p.pendingAction = null;
  }
  state.turnPhase = 'WAITING_FIRST_PICK';
  state.turnDeadline = null;

  // 5. Check end-of-game conditions
  let revealedSafeCount = 0;
  for (let r = 0; r < state.rows; r += 1) {
    for (let c = 0; c < state.cols; c += 1) {
      if (state.board[r][c].revealed && !state.board[r][c].isMine) {
        revealedSafeCount += 1;
      }
    }
  }
  const totalSafeCount = state.rows * state.cols - state.mineCount;
  const remainingLiving = state.players.filter((p) => p.status === 'alive');

  if (revealedSafeCount >= totalSafeCount) {
    state.status = 'GAME_OVER';
    state.endReason = 'BOARD_CLEARED';
    for (const p of state.players) {
      if (p.tempPoints > 0) {
        p.storedPoints = roundPoints(p.storedPoints + p.tempPoints);
        p.tempPoints = 0;
      }
    }
    revealAllMinesOnBoard(state);
    summaryNotes.push('All safe squares cleared! All unbanked points were banked.');
  } else if (remainingLiving.length === 0) {
    state.status = 'GAME_OVER';
    state.endReason = 'ALL_ELIMINATED';
    revealAllMinesOnBoard(state);
    summaryNotes.push('No active players remain — game over!');
  } else {
    state.round += 1;
  }

  state.lastRoundSummary = {
    round: state.status === 'GAME_OVER' ? state.round : state.round - 1,
    notes: summaryNotes,
    type: mineHits.length > 0 ? 'mine' : 'normal',
  };
  state.eventsLog.unshift({
    round: state.lastRoundSummary.round,
    notes: summaryNotes,
  });
  state.eventsLog = state.eventsLog.slice(0, 12);
}

/**
 * Produces a sanitized snapshot safe to broadcast to clients (no hidden mines!).
 */
export function serializePublicState(state, now = Date.now()) {
  let revealedSafeCount = 0;
  for (let r = 0; r < state.rows; r += 1) {
    for (let c = 0; c < state.cols; c += 1) {
      if (state.board[r][c].revealed && !state.board[r][c].isMine) {
        revealedSafeCount += 1;
      }
    }
  }

  return {
    roomCode: state.roomCode,
    presetKey: state.presetKey,
    customConfig: state.customConfig,
    rows: state.rows,
    cols: state.cols,
    mineCount: state.mineCount,
    totalSafeCount: state.rows * state.cols - state.mineCount,
    revealedSafeCount,
    status: state.status,
    round: state.round,
    turnPhase: state.turnPhase,
    remainingMs:
      state.turnPhase === 'COUNTDOWN' && state.turnDeadline !== null
        ? Math.max(0, state.turnDeadline - now)
        : null,
    board: state.board,
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      storedPoints: p.storedPoints,
      tempPoints: p.tempPoints,
      share: p.share,
      status: p.status,
      connected: p.connected,
      hasPicked: p.pendingAction !== null,
      // Only expose exact choice to the player themselves in client-side state
      pendingAction: p.pendingAction,
    })),
    lastRoundSummary: state.lastRoundSummary,
    endReason: state.endReason,
    eventsLog: state.eventsLog,
  };
}

/**
 * Tailors public state for a specific recipient so opponents' pending picks
 * stay hidden until simultaneous round reveal!
 */
export function serializeStateForRecipient(state, recipientId, now = Date.now()) {
  const pub = serializePublicState(state, now);
  pub.players = pub.players.map((p) => ({
    ...p,
    pendingAction: p.id === recipientId ? p.pendingAction : null,
  }));
  return pub;
}
