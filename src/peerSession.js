import Peer from 'peerjs';
import {
  addOrReconnectPlayer,
  checkCountdownExpiry,
  createHostGameState,
  getLivingActivePlayers,
  markPlayerDisconnected,
  resolveRound,
  serializeStateForRecipient,
  startGame,
  submitPlayerAction,
  updateLobbyPreset,
} from './gameEngine.js';

const PEER_PREFIX = 'sweepshare-v1-';

const PEER_OPTIONS = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
    ],
  },
};

const ADJECTIVES = [
  'amber', 'brisk', 'cobalt', 'coral', 'crisp', 'delta', 'flint', 'frost',
  'granite', 'harbor', 'ivory', 'jade', 'lumen', 'maple', 'north', 'onyx',
  'quartz', 'ridge', 'silver', 'slate', 'solar', 'timber', 'velvet', 'zephyr',
];

const NOUNS = [
  'anchor', 'beacon', 'canyon', 'compass', 'falcon', 'fjord', 'fox', 'glacier',
  'horizon', 'island', 'kestrel', 'lantern', 'meadow', 'orbit', 'peak', 'pine',
  'river', 'rover', 'signal', 'spruce', 'summit', 'trail', 'valley', 'wren',
];

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
}

export function generateRoomCode() {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  const num = Math.floor(10 + Math.random() * 89);
  return `${adj}-${noun}-${num}`;
}

export function getOrCreateTabClientId() {
  const key = 'sweepshare_tab_client_id';
  let id = sessionStorage.getItem(key);
  if (!id) {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      id = crypto.randomUUID();
    } else {
      id = `p-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    sessionStorage.setItem(key, id);
  }
  return id;
}

export class PeerGameSession {
  constructor({ onState, onStatusChange, onError, onClosed }) {
    this.onState = onState;
    this.onStatusChange = onStatusChange;
    this.onError = onError;
    this.onClosed = onClosed;

    this.peer = null;
    this.role = null; // 'host' | 'client'
    this.roomCode = '';
    this.clientId = getOrCreateTabClientId();
    this.playerName = 'Player';
    this.presetKey = 'classic';
    this.customConfig = null;

    // Host state
    this.hostState = null;
    this.connections = new Map(); // peerId -> { conn, playerId }
    this.tickTimer = null;

    // Client state
    this.hostConn = null;
    this.destroyed = false;
  }

  connect({ roomCode, playerName, presetKey = 'classic', customConfig = null }) {
    this.destroyed = false;
    this.playerName = playerName || 'Player';
    this.presetKey = presetKey || 'classic';
    this.customConfig = customConfig;

    const cleaned = normalizeRoomCode(roomCode);
    if (!cleaned) {
      this.roomCode = generateRoomCode();
      this.onStatusChange('Creating new room...');
      this.startAsHost(true);
    } else {
      this.roomCode = cleaned;
      this.onStatusChange(`Connecting to "${this.roomCode}"...`);
      this.tryClientFirst(true);
    }
  }

  startAsHost(isRandomCode = false) {
    if (this.destroyed) return;
    this.cleanupPeerOnly();
    this.role = 'host';
    const hostPeerId = `${PEER_PREFIX}${this.roomCode}`;
    const peer = new Peer(hostPeerId, PEER_OPTIONS);
    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed) return;
      this.hostState = createHostGameState({
        roomCode: this.roomCode,
        presetKey: this.presetKey,
        customConfig: this.customConfig,
        hostPlayer: { id: this.clientId, name: this.playerName },
      });
      this.onStatusChange('Hosting room');
      this.broadcastState();
      this.startHostTicker();
    });

    peer.on('connection', (conn) => {
      this.handleIncomingClientConnection(conn);
    });

    peer.on('error', (err) => {
      if (this.destroyed) return;
      if (err.type === 'unavailable-id') {
        if (isRandomCode) {
          this.roomCode = generateRoomCode();
          this.startAsHost(true);
        } else {
          // Another player claimed this common code word milliseconds earlier -> join as client
          this.tryClientFirst(false);
        }
        return;
      }
      this.onError(`Connection error: ${err.message || err.type || 'Unable to host room'}`);
    });

    peer.on('disconnected', () => {
      if (!this.destroyed && peer && !peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          // ignore
        }
      }
    });
  }

  tryClientFirst(allowHostFallback = true) {
    if (this.destroyed) return;
    this.cleanupPeerOnly();
    this.role = 'client';
    const hostPeerId = `${PEER_PREFIX}${this.roomCode}`;
    const peer = new Peer(undefined, PEER_OPTIONS);
    this.peer = peer;

    let settled = false;
    let connectTimeout = null;

    const cleanupTimeout = () => {
      if (connectTimeout) {
        clearTimeout(connectTimeout);
        connectTimeout = null;
      }
    };

    peer.on('open', () => {
      if (this.destroyed) return;
      const conn = peer.connect(hostPeerId, { reliable: true });
      this.hostConn = conn;

      connectTimeout = setTimeout(() => {
        if (!settled && !this.destroyed) {
          settled = true;
          if (allowHostFallback) {
            this.startAsHost(false);
          } else {
            this.onError(`Could not reach host for room "${this.roomCode}".`);
          }
        }
      }, 6500);

      conn.on('open', () => {
        if (this.destroyed || settled) return;
        settled = true;
        cleanupTimeout();
        this.onStatusChange('Connected to room');
        conn.send({
          type: 'HELLO',
          clientId: this.clientId,
          name: this.playerName,
        });
      });

      conn.on('data', (msg) => {
        if (this.destroyed) return;
        if (msg && msg.type === 'STATE') {
          this.onState(msg.state, 'client', this.clientId);
        }
      });

      conn.on('close', () => {
        cleanupTimeout();
        if (!this.destroyed && settled) {
          this.onClosed('Host ended the session or disconnected.');
        }
      });

      conn.on('error', () => {
        cleanupTimeout();
        if (!settled && !this.destroyed && allowHostFallback) {
          settled = true;
          this.startAsHost(false);
        }
      });
    });

    peer.on('error', (err) => {
      cleanupTimeout();
      if (this.destroyed || settled) return;
      if (err.type === 'peer-unavailable' && allowHostFallback) {
        settled = true;
        this.startAsHost(false);
        return;
      }
      settled = true;
      this.onError(`Unable to connect: ${err.message || err.type || 'Network error'}`);
    });
  }

  handleIncomingClientConnection(conn) {
    conn.on('data', (msg) => {
      if (this.destroyed || !this.hostState || !msg || typeof msg !== 'object') return;

      if (msg.type === 'HELLO') {
        const playerId = String(msg.clientId || conn.peer);
        this.connections.set(conn.peer, { conn, playerId });
        addOrReconnectPlayer(this.hostState, { id: playerId, name: msg.name });
        this.broadcastState();
        return;
      }

      const entry = this.connections.get(conn.peer);
      if (!entry) return;
      const playerId = entry.playerId;

      if (msg.type === 'ACTION' && msg.action) {
        const result = submitPlayerAction(this.hostState, playerId, msg.action);
        if (result.changed) {
          this.broadcastState();
        }
      } else if (msg.type === 'PING') {
        if (conn.open) conn.send({ type: 'PONG' });
      }
    });

    conn.on('close', () => {
      const entry = this.connections.get(conn.peer);
      this.connections.delete(conn.peer);
      if (entry && this.hostState) {
        markPlayerDisconnected(this.hostState, entry.playerId);
        // Check if remaining living connected players are all ready during countdown
        if (
          this.hostState.status === 'PLAYING' &&
          this.hostState.turnPhase === 'COUNTDOWN'
        ) {
          const livingActive = getLivingActivePlayers(this.hostState);
          if (livingActive.length > 0 && livingActive.every((p) => p.pendingAction !== null)) {
            resolveRound(this.hostState);
          }
        }
        this.broadcastState();
      }
    });
  }

  startHostTicker() {
    this.stopHostTicker();
    this.tickTimer = setInterval(() => {
      if (this.destroyed || this.role !== 'host' || !this.hostState) return;
      const expired = checkCountdownExpiry(this.hostState, Date.now());
      if (expired) {
        this.broadcastState();
      }
    }, 200);
  }

  stopHostTicker() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  broadcastState() {
    if (!this.hostState || this.destroyed) return;
    const now = Date.now();
    // Send tailored state to host local UI
    this.onState(serializeStateForRecipient(this.hostState, this.clientId, now), 'host', this.clientId);

    // Send tailored state to each connected client
    for (const { conn, playerId } of this.connections.values()) {
      if (conn.open) {
        conn.send({
          type: 'STATE',
          state: serializeStateForRecipient(this.hostState, playerId, now),
        });
      }
    }
  }

  // Player actions
  sendSweep(r, c) {
    this.sendAction({ type: 'sweep', r, c });
  }

  sendStore() {
    this.sendAction({ type: 'store' });
  }

  sendClearAction() {
    this.sendAction({ type: 'clear' });
  }

  sendAction(action) {
    if (this.destroyed) return;
    if (this.role === 'host' && this.hostState) {
      const result = submitPlayerAction(this.hostState, this.clientId, action);
      if (result.changed) {
        this.broadcastState();
      }
    } else if (this.role === 'client' && this.hostConn && this.hostConn.open) {
      this.hostConn.send({ type: 'ACTION', action });
    }
  }

  hostStartGame() {
    if (this.role !== 'host' || !this.hostState) return;
    startGame(this.hostState);
    this.broadcastState();
  }

  hostChangePreset(presetKey, customConfig = null) {
    if (this.role !== 'host' || !this.hostState) return;
    if (updateLobbyPreset(this.hostState, presetKey, customConfig)) {
      this.broadcastState();
    }
  }

  cleanupPeerOnly() {
    if (this.hostConn) {
      try {
        this.hostConn.close();
      } catch {
        // ignore
      }
      this.hostConn = null;
    }
    for (const { conn } of this.connections.values()) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // ignore
      }
      this.peer = null;
    }
  }

  destroy() {
    this.destroyed = true;
    this.stopHostTicker();
    this.cleanupPeerOnly();
    this.hostState = null;
  }
}
