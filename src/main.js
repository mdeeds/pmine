import './index.css';
import {
  BOARD_PRESETS,
  cellKey,
  DEFAULT_CUSTOM_CONFIG,
  formatPoints,
  formatShare,
  getLivingActivePlayers,
  sanitizeCustomConfig,
} from './gameEngine.js';
import { normalizeRoomCode, PeerGameSession } from './peerSession.js';
import { sound } from './sound.js';

const NAME_STORAGE_KEY = 'sweepshare_player_name';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getInitialRoomFromUrl() {
  const params = new URLSearchParams(window.location.search);
  return normalizeRoomCode(params.get('room') || '');
}

function setRoomInUrl(roomCode) {
  const url = new URL(window.location.href);
  if (roomCode) {
    url.searchParams.set('room', roomCode);
  } else {
    url.searchParams.delete('room');
  }
  window.history.replaceState(null, '', url.toString());
}

function loadSavedName() {
  try {
    const saved = localStorage.getItem(NAME_STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim().slice(0, 20);
  } catch {
    // ignore storage errors
  }
  return '';
}

function savePlayerName(name) {
  try {
    localStorage.setItem(NAME_STORAGE_KEY, name);
  } catch {
    // ignore storage errors
  }
}

class SweepShareApp {
  constructor(root) {
    this.root = root;
    this.screen = 'HOME'; // 'HOME' | 'CONNECTING' | 'ROOM'
    this.initialRoomCode = getInitialRoomFromUrl();
    this.savedName = loadSavedName();
    this.selectedPreset = 'classic';
    this.customConfig = { ...DEFAULT_CUSTOM_CONFIG };

    this.session = null;
    this.gameState = null;
    this.role = null;
    this.selfId = null;
    this.connectionStatus = '';
    this.errorMessage = '';
    this.copyConfirmed = false;

    this.flagMode = false;
    this.localFlags = new Set();
    this.localDeadline = null;
    this.lastObservedRound = 1;
    this.lastObservedStatus = null;
    this.lastTickSecond = null;
    this.rafTimer = null;

    this.render();
    this.startUiTimerLoop();
  }

  startUiTimerLoop() {
    if (this.rafTimer) clearInterval(this.rafTimer);
    this.rafTimer = setInterval(() => {
      this.updateCountdownElements();
    }, 80);
  }

  updateCountdownElements() {
    if (this.screen !== 'ROOM' || !this.gameState) return;
    if (this.gameState.status !== 'PLAYING' || this.gameState.turnPhase !== 'COUNTDOWN') {
      this.lastTickSecond = null;
      return;
    }

    const remainingMs = Math.max(0, (this.localDeadline || 0) - Date.now());
    const secs = remainingMs / 1000;
    const textEl = document.getElementById('countdown-text');
    const barEl = document.getElementById('countdown-bar');

    if (textEl) {
      textEl.textContent = `${secs.toFixed(1)}s`;
      if (secs <= 3.5) {
        textEl.classList.add('text-red-600');
        textEl.classList.remove('text-blue-700');
      } else {
        textEl.classList.add('text-blue-700');
        textEl.classList.remove('text-red-600');
      }
    }

    if (barEl) {
      const ratio = Math.max(0, Math.min(1, remainingMs / 15000));
      barEl.style.transform = `scaleX(${ratio})`;
      if (secs <= 3.5) {
        barEl.classList.add('bg-red-600');
        barEl.classList.remove('bg-blue-600');
      } else {
        barEl.classList.add('bg-blue-600');
        barEl.classList.remove('bg-red-600');
      }
    }

    const wholeSec = Math.ceil(secs);
    if (wholeSec >= 1 && wholeSec <= 3 && wholeSec !== this.lastTickSecond) {
      this.lastTickSecond = wholeSec;
      sound.playTick();
    }
  }

  connectToRoom({ roomCode, playerName, presetKey, customConfig }) {
    if (this.session) {
      this.session.destroy();
      this.session = null;
    }

    const cleanName = (playerName || '').trim().slice(0, 20) || 'Player';
    savePlayerName(cleanName);
    this.savedName = cleanName;
    this.selectedPreset = presetKey || 'classic';
    if (customConfig) {
      this.customConfig = sanitizeCustomConfig(customConfig);
    }
    this.errorMessage = '';
    this.localFlags.clear();
    this.flagMode = false;
    this.screen = 'CONNECTING';
    this.connectionStatus = 'Initializing peer connection...';
    this.render();

    this.session = new PeerGameSession({
      onState: (state, role, selfId) => {
        this.handleStateUpdate(state, role, selfId);
      },
      onStatusChange: (statusText) => {
        this.connectionStatus = statusText;
        if (this.screen === 'CONNECTING') {
          const el = document.getElementById('connecting-status');
          if (el) el.textContent = statusText;
        }
      },
      onError: (msg) => {
        this.errorMessage = msg;
        if (this.screen === 'CONNECTING') {
          this.leaveRoom(false);
        } else {
          this.render();
        }
      },
      onClosed: (msg) => {
        this.errorMessage = msg;
        this.leaveRoom(false);
      },
    });

    this.session.connect({
      roomCode,
      playerName: cleanName,
      presetKey: this.selectedPreset,
      customConfig: this.customConfig,
    });
  }

  handleStateUpdate(state, role, selfId) {
    const prevRound = this.lastObservedRound;
    const prevStatus = this.lastObservedStatus;

    this.gameState = state;
    this.role = role;
    this.selfId = selfId;
    this.screen = 'ROOM';
    this.errorMessage = '';

    setRoomInUrl(state.roomCode);

    if (state.turnPhase === 'COUNTDOWN' && state.remainingMs !== null) {
      this.localDeadline = Date.now() + state.remainingMs;
    } else {
      this.localDeadline = null;
    }

    // Prune local flags on cells that became revealed or reset on new game
    if (prevStatus !== state.status && state.status === 'PLAYING') {
      this.localFlags.clear();
    } else if (state.board) {
      for (const k of Array.from(this.localFlags)) {
        const [rStr, cStr] = k.split(',');
        const r = Number(rStr);
        const c = Number(cStr);
        const target = state.board[r]?.[c];
        if (!target || target.revealed || target.autoFlagged) {
          this.localFlags.delete(k);
        }
      }
    }

    // Play audio cues on state transitions
    if (prevStatus === 'PLAYING' && state.status === 'GAME_OVER') {
      sound.playGameOver();
    } else if (state.status === 'PLAYING' && state.round > prevRound) {
      const summary = state.lastRoundSummary;
      if (summary?.type === 'mine') {
        sound.playMine();
      } else if (summary?.notes?.some((n) => n.includes('stored'))) {
        sound.playStore();
      } else {
        sound.playReveal();
      }
    }

    this.lastObservedRound = state.round;
    this.lastObservedStatus = state.status;
    this.render();
  }

  leaveRoom(clearError = true) {
    if (this.session) {
      this.session.destroy();
      this.session = null;
    }
    this.gameState = null;
    this.role = null;
    this.selfId = null;
    this.localDeadline = null;
    this.localFlags.clear();
    this.flagMode = false;
    this.screen = 'HOME';
    if (clearError) this.errorMessage = '';
    this.initialRoomCode = '';
    setRoomInUrl('');
    this.render();
  }

  async copyInviteLink() {
    if (!this.gameState) return;
    const url = new URL(window.location.href);
    url.searchParams.set('room', this.gameState.roomCode);
    const shareUrl = url.toString();

    try {
      await navigator.clipboard.writeText(shareUrl);
      this.copyConfirmed = true;
      this.renderInviteButtonFeedback();
      setTimeout(() => {
        this.copyConfirmed = false;
        this.renderInviteButtonFeedback();
      }, 2200);
    } catch {
      // Fallback selection in case clipboard permissions are restricted
      const input = document.createElement('input');
      input.value = shareUrl;
      document.body.appendChild(input);
      input.select();
      try {
        document.execCommand('copy');
        this.copyConfirmed = true;
        this.renderInviteButtonFeedback();
        setTimeout(() => {
          this.copyConfirmed = false;
          this.renderInviteButtonFeedback();
        }, 2200);
      } finally {
        document.body.removeChild(input);
      }
    }
  }

  renderInviteButtonFeedback() {
    const btn = document.getElementById('copy-invite-btn');
    if (btn) {
      btn.textContent = this.copyConfirmed ? 'Link Copied' : 'Copy Invite Link';
    }
  }

  handleCellClick(r, c) {
    if (!this.gameState || this.gameState.status !== 'PLAYING' || !this.session) return;
    const me = this.gameState.players.find((p) => p.id === this.selfId);
    if (!me || me.status !== 'alive') return;

    const cell = this.gameState.board[r]?.[c];
    if (!cell || cell.revealed || cell.autoFlagged) return;

    const key = cellKey(r, c);
    if (this.flagMode) {
      this.toggleLocalFlag(r, c);
      return;
    }

    // Do not accidentally sweep a locally flagged square
    if (this.localFlags.has(key)) {
      return;
    }

    if (
      me.pendingAction?.type === 'sweep' &&
      me.pendingAction.r === r &&
      me.pendingAction.c === c
    ) {
      sound.playSelect();
      this.session.sendClearAction();
    } else {
      sound.playSelect();
      this.session.sendSweep(r, c);
    }
  }

  toggleLocalFlag(r, c) {
    if (!this.gameState || this.gameState.status !== 'PLAYING') return;
    const cell = this.gameState.board[r]?.[c];
    if (!cell || cell.revealed || cell.autoFlagged) return;

    const key = cellKey(r, c);
    if (this.localFlags.has(key)) {
      this.localFlags.delete(key);
    } else {
      this.localFlags.add(key);
    }
    sound.playFlag();
    this.render();
  }

  render() {
    if (this.screen === 'HOME') {
      this.renderHome();
    } else if (this.screen === 'CONNECTING') {
      this.renderConnecting();
    } else {
      this.renderRoom();
    }
  }

  renderTopBar({ roomMeta = '', showLeave = false, showCopy = false } = {}) {
    return `
      <header class="bg-white border-b border-slate-200">
        <div class="max-w-6xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between gap-8">
          <a href="./" id="brand-home-link" class="font-display text-xl font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            SweepShare
          </a>

          <nav class="hidden md:flex items-center gap-6 text-sm text-slate-600 min-w-0">
            ${
              roomMeta
                ? `<span class="truncate font-medium text-slate-700">${escapeHtml(roomMeta)}</span>`
                : `
                  <a href="#how-it-works" class="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">Rules</a>
                  <a href="#scoring-guide" class="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">Region Sharing</a>
                  <a href="#store-mechanic" class="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">Banking Points</a>
                `
            }
          </nav>

          <div class="flex items-center gap-3 shrink-0">
            <button
              id="sound-toggle-btn"
              type="button"
              class="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              ${sound.muted ? 'Sound Off' : 'Sound On'}
            </button>
            ${
              showLeave
                ? `<button id="leave-room-btn" type="button" class="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer">Leave</button>`
                : ''
            }
            ${
              showCopy
                ? `<button id="copy-invite-btn" type="button" class="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer">${this.copyConfirmed ? 'Link Copied' : 'Copy Invite Link'}</button>`
                : `<button id="header-play-btn" type="button" class="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer">${this.initialRoomCode ? 'Join Room' : 'Quick Start'}</button>`
            }
          </div>
        </div>
      </header>
    `;
  }

  renderHome() {
    const hasPrefilledCode = Boolean(this.initialRoomCode);
    const presetOptionsList = [
      ...Object.values(BOARD_PRESETS).map((p) => ({ key: p.key, label: p.label })),
      { key: 'custom', label: 'Custom' },
    ];
    const presetButtons = presetOptionsList
      .map((preset) => {
        const active = this.selectedPreset === preset.key;
        return `
          <button
            type="button"
            data-preset="${preset.key}"
            class="preset-btn px-2.5 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              active
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }"
          >
            ${escapeHtml(preset.label)}
          </button>
        `;
      })
      .join('');
    const customClean = sanitizeCustomConfig(this.customConfig);
    const customTotal = customClean.rows * customClean.cols;
    const customDensity = ((customClean.mines / customTotal) * 100).toFixed(1);

    this.root.innerHTML = `
      <div class="min-h-screen flex flex-col bg-slate-100">
        ${this.renderTopBar()}

        <main class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-10 lg:py-14">
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
            <section class="lg:col-span-7 space-y-8">
              <div class="space-y-4">
                <p class="text-xs font-medium text-slate-500">
                  Peer-to-peer Minesweeper · Shared board · Simultaneous 15-second turns
                </p>
                <h1 class="font-display text-4xl sm:text-5xl font-bold tracking-tight text-slate-900 leading-[1.08]" style="text-wrap: balance;">
                  Sweep the same minefield. Decide when to cash out.
                </h1>
                <p class="text-base text-slate-600 leading-relaxed max-w-xl">
                  Everyone plays the exact same board together. Pick a square before the 15-second clock expires, split open zero-regions with other players in the same patch, and bank your points before hitting a mine.
                </p>
              </div>

              <div id="how-it-works" class="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
                <div class="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
                  <div class="text-xs font-mono font-bold text-blue-600 tabular-nums">01</div>
                  <h2 class="text-sm font-semibold text-slate-900">15-Second Turns</h2>
                  <p class="text-sm text-slate-600 leading-relaxed">
                    Once the first player locks a move, everyone else has 15 seconds to pick a square or store. All picks reveal together.
                  </p>
                </div>

                <div id="scoring-guide" class="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
                  <div class="text-xs font-mono font-bold text-teal-700 tabular-nums">02</div>
                  <h2 class="text-sm font-semibold text-slate-900">Shared Regions</h2>
                  <p class="text-sm text-slate-600 leading-relaxed">
                    Zeros expand into full regions. Players landing in the same region split its cleared squares weighted by their current share.
                  </p>
                </div>

                <div id="store-mechanic" class="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
                  <div class="text-xs font-mono font-bold text-amber-600 tabular-nums">03</div>
                  <h2 class="text-sm font-semibold text-slate-900">Store or Risk It</h2>
                  <p class="text-sm text-slate-600 leading-relaxed">
                    Storing locks temporary points and halves your share. Hitting a mine wipes unstored points, halves stored points, and halves your share. If everyone stores at once, the match ends unbanked.
                  </p>
                </div>
              </div>
            </section>

            <section class="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 sm:p-8 shadow-xs space-y-6">
              <div class="space-y-1">
                <h2 class="font-display text-2xl font-bold text-slate-900">
                  ${hasPrefilledCode ? 'Join Shared Game' : 'Start or Join a Room'}
                </h2>
                <p class="text-sm text-slate-500">
                  ${
                    hasPrefilledCode
                      ? 'You were invited via a shared link. Enter your name to step onto the board.'
                      : 'Enter a common code word to meet friends, or leave it blank to generate one.'
                  }
                </p>
              </div>

              ${
                this.errorMessage
                  ? `<div class="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-800">${escapeHtml(this.errorMessage)}</div>`
                  : ''
              }

              <form id="join-form" class="space-y-5">
                <div class="space-y-1.5">
                  <label for="player-name-input" class="block text-xs font-semibold text-slate-700">
                    Display Name
                  </label>
                  <input
                    id="player-name-input"
                    type="text"
                    maxlength="20"
                    required
                    value="${escapeHtml(this.savedName)}"
                    placeholder="e.g. Alex"
                    class="w-full px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                </div>

                <div class="space-y-1.5">
                  <div class="flex items-center justify-between">
                    <label for="room-code-input" class="block text-xs font-semibold text-slate-700">
                      Room Code Word
                    </label>
                    ${
                      hasPrefilledCode
                        ? `<button id="clear-code-btn" type="button" class="text-xs font-medium text-blue-600 hover:underline cursor-pointer">Use a different code</button>`
                        : `<span class="text-xs text-slate-400">Optional</span>`
                    }
                  </div>
                  <input
                    id="room-code-input"
                    type="text"
                    maxlength="36"
                    value="${escapeHtml(this.initialRoomCode)}"
                    placeholder="Leave blank for a random code"
                    class="w-full px-3.5 py-2.5 text-sm font-mono bg-slate-50 border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                </div>

                <div class="space-y-2">
                  <span class="block text-xs font-semibold text-slate-700">
                    Board Size (when creating a new room)
                  </span>
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 bg-slate-100 rounded-lg">
                    ${presetButtons}
                  </div>
                  <div id="home-custom-panel" class="${this.selectedPreset === 'custom' ? '' : 'hidden'} pt-2 space-y-2">
                    <div class="grid grid-cols-3 gap-2.5">
                      <label class="block space-y-1">
                        <span class="text-xs text-slate-600">Rows (6–24)</span>
                        <input
                          id="custom-rows-input"
                          type="number"
                          min="6"
                          max="24"
                          value="${customClean.rows}"
                          class="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </label>
                      <label class="block space-y-1">
                        <span class="text-xs text-slate-600">Cols (6–30)</span>
                        <input
                          id="custom-cols-input"
                          type="number"
                          min="6"
                          max="30"
                          value="${customClean.cols}"
                          class="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </label>
                      <label class="block space-y-1">
                        <span class="text-xs text-slate-600">Mines</span>
                        <input
                          id="custom-mines-input"
                          type="number"
                          min="1"
                          max="${customTotal - 1}"
                          value="${customClean.mines}"
                          class="w-full px-2.5 py-1.5 text-sm font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </label>
                    </div>
                    <p id="custom-density-text" class="text-xs text-slate-500 font-mono tabular-nums">
                      ${customTotal} squares · ${customDensity}% mine density
                    </p>
                  </div>
                </div>

                <button
                  id="start-join-submit"
                  type="submit"
                  class="w-full py-3 px-4 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors cursor-pointer"
                >
                  ${hasPrefilledCode ? 'Join Room' : 'Start Game'}
                </button>
              </form>

              <p class="text-xs text-slate-500 leading-relaxed pt-2 border-t border-slate-100">
                Players can also join a match in progress anytime via your shared URL or code word, starting with 0 points and a 1.0× share.
              </p>
            </section>
          </div>
        </main>
      </div>
    `;

    this.bindCommonHeaderEvents();

    const form = document.getElementById('join-form');
    const nameInput = document.getElementById('player-name-input');
    const codeInput = document.getElementById('room-code-input');
    const submitBtn = document.getElementById('start-join-submit');
    const clearCodeBtn = document.getElementById('clear-code-btn');
    const quickBtn = document.getElementById('header-play-btn');

    const updateButtonLabel = () => {
      if (!submitBtn || !codeInput) return;
      const val = normalizeRoomCode(codeInput.value);
      submitBtn.textContent = val ? 'Join or Host Room' : 'Start Game';
    };

    if (nameInput) {
      nameInput.addEventListener('input', () => {
        this.savedName = nameInput.value;
      });
    }

    if (codeInput) {
      codeInput.addEventListener('input', () => {
        this.initialRoomCode = codeInput.value;
        updateButtonLabel();
      });
    }

    if (clearCodeBtn && codeInput) {
      clearCodeBtn.addEventListener('click', () => {
        codeInput.value = '';
        this.initialRoomCode = '';
        setRoomInUrl('');
        updateButtonLabel();
        codeInput.focus();
      });
    }

    const customPanel = document.getElementById('home-custom-panel');
    const customRowsInput = document.getElementById('custom-rows-input');
    const customColsInput = document.getElementById('custom-cols-input');
    const customMinesInput = document.getElementById('custom-mines-input');
    const customDensityText = document.getElementById('custom-density-text');

    const syncCustomDensity = () => {
      if (!customRowsInput || !customColsInput || !customMinesInput) return;
      const clean = sanitizeCustomConfig({
        rows: customRowsInput.value,
        cols: customColsInput.value,
        mines: customMinesInput.value,
      });
      this.customConfig = clean;
      const total = clean.rows * clean.cols;
      customMinesInput.max = String(total - 1);
      if (customDensityText) {
        const pct = ((clean.mines / total) * 100).toFixed(1);
        customDensityText.textContent = `${total} squares · ${pct}% mine density`;
      }
    };

    [customRowsInput, customColsInput, customMinesInput].forEach((el) => {
      if (el) el.addEventListener('input', syncCustomDensity);
    });

    const presetBtns = document.querySelectorAll('.preset-btn');
    presetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedPreset = btn.dataset.preset;
        presetBtns.forEach((other) => {
          const active = other.dataset.preset === this.selectedPreset;
          other.classList.toggle('bg-white', active);
          other.classList.toggle('text-slate-900', active);
          other.classList.toggle('shadow-xs', active);
          other.classList.toggle('text-slate-600', !active);
          other.classList.toggle('hover:text-slate-900', !active);
        });
        if (customPanel) {
          customPanel.classList.toggle('hidden', this.selectedPreset !== 'custom');
        }
      });
    });

    const handleLaunch = (e) => {
      if (e) e.preventDefault();
      const playerName = nameInput ? nameInput.value : this.savedName;
      const roomCode = codeInput ? codeInput.value : this.initialRoomCode;
      if (this.selectedPreset === 'custom') {
        syncCustomDensity();
      }
      this.connectToRoom({
        roomCode,
        playerName,
        presetKey: this.selectedPreset,
        customConfig: this.customConfig,
      });
    };

    if (form) form.addEventListener('submit', handleLaunch);
    if (quickBtn) quickBtn.addEventListener('click', handleLaunch);
  }

  renderConnecting() {
    this.root.innerHTML = `
      <div class="min-h-screen flex flex-col bg-slate-100">
        ${this.renderTopBar({ showLeave: true })}
        <main class="flex-1 flex items-center justify-center p-6">
          <div class="bg-white border border-slate-200 rounded-xl p-8 max-w-md w-full text-center space-y-4 shadow-xs">
            <div class="w-8 h-8 mx-auto rounded-full border-2 border-slate-200 border-t-blue-600 animate-spin"></div>
            <h1 class="font-display text-xl font-bold text-slate-900">Establishing Peer Connection</h1>
            <p id="connecting-status" class="text-sm text-slate-600">${escapeHtml(this.connectionStatus)}</p>
            <button id="cancel-connect-btn" type="button" class="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer">
              Cancel
            </button>
          </div>
        </main>
      </div>
    `;
    this.bindCommonHeaderEvents();
    const cancelBtn = document.getElementById('cancel-connect-btn');
    if (cancelBtn) cancelBtn.addEventListener('click', () => this.leaveRoom());
  }

  renderRoom() {
    const state = this.gameState;
    if (!state) return;

    const me = state.players.find((p) => p.id === this.selfId);
    const livingActive = getLivingActivePlayers(state);
    const otherLivingWaiting = livingActive.filter((p) => p.id !== this.selfId && !p.hasPicked);
    const allOthersPickedStore = false; // hidden until resolve, only solo survivor can know for sure
    const isSoloSurvivor = livingActive.length === 1 && me && me.status === 'alive';

    const roomMeta = `Room ${state.roomCode} · ${state.rows}×${state.cols} · ${state.mineCount} Mines`;

    // Determine cell sizing dynamically so Compact/Classic/Large/Custom all fit comfortably
    const cellSizeClass =
      state.cols <= 10
        ? 'w-10 h-10 text-base'
        : state.cols <= 16
          ? 'w-7 h-7 sm:w-8 sm:h-8 text-xs sm:text-sm'
          : state.cols <= 24
            ? 'w-6 h-6 sm:w-7 sm:h-7 text-xs'
            : 'w-5 h-5 sm:w-6 sm:h-6 text-[11px]';

    // Sort players by storedPoints desc, then tempPoints desc
    const sortedPlayers = [...state.players].sort((a, b) => {
      if (b.storedPoints !== a.storedPoints) return b.storedPoints - a.storedPoints;
      return b.tempPoints - a.tempPoints;
    });

    let unrevealedCount = 0;
    let explodedMinesCount = 0;
    let markedCount = 0;
    for (let r = 0; r < state.rows; r += 1) {
      for (let c = 0; c < state.cols; c += 1) {
        const cell = state.board[r][c];
        if (!cell.revealed) {
          unrevealedCount += 1;
          if (cell.autoFlagged || this.localFlags.has(cellKey(r, c))) {
            markedCount += 1;
          }
        } else if (cell.isMine) {
          explodedMinesCount += 1;
        }
      }
    }
    const unmarkedSquares = Math.max(0, unrevealedCount - markedCount);
    const unmarkedMines = Math.max(0, state.mineCount - explodedMinesCount - markedCount);
    const mineRiskPct =
      unmarkedSquares > 0 ? ((unmarkedMines / unmarkedSquares) * 100).toFixed(1) : '0.0';

    const boardHtml = this.buildBoardHtml(state, me, cellSizeClass);
    const playersHtml = this.buildPlayersHtml(state, sortedPlayers);
    const turnBannerHtml = this.buildTurnBannerHtml(state, me, livingActive, otherLivingWaiting);
    const lobbyOrEndHtml = this.buildLobbyOrEndHtml(state, sortedPlayers);

    this.root.innerHTML = `
      <div class="min-h-screen flex flex-col bg-slate-100">
        ${this.renderTopBar({ roomMeta, showLeave: true, showCopy: true })}

        <main class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6">
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <section class="lg:col-span-8 space-y-4">
              ${turnBannerHtml}
              ${lobbyOrEndHtml}

              <div class="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 shadow-xs space-y-4">
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="space-y-1 text-xs font-medium text-slate-600 tabular-nums">
                    <div class="flex flex-wrap items-center gap-2.5">
                      <span>Round ${state.round}</span>
                      <span aria-hidden="true">·</span>
                      <span>${state.revealedSafeCount}/${state.totalSafeCount} safe cleared</span>
                      <span aria-hidden="true">·</span>
                      <span>${markedCount}/${state.mineCount} marked</span>
                    </div>
                    <div class="flex flex-wrap items-center gap-2.5 font-mono text-slate-700">
                      <span>${unrevealedCount} unrevealed (${unmarkedSquares} unmarked)</span>
                      <span aria-hidden="true">·</span>
                      <span>${unmarkedMines} unmarked ${unmarkedMines === 1 ? 'mine' : 'mines'}</span>
                      <span aria-hidden="true">·</span>
                      <span class="font-semibold text-slate-900">${mineRiskPct}% mine risk (${unmarkedMines}/${unmarkedSquares})</span>
                    </div>
                  </div>

                  <div class="flex items-center gap-2">
                    <button
                      id="flag-mode-btn"
                      type="button"
                      class="px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        this.flagMode
                          ? 'bg-amber-50 border-amber-400 text-amber-900'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }"
                    >
                      ${this.flagMode ? 'Flag Mode: On' : 'Flag Mode: Off'}
                    </button>

                    ${
                      state.status === 'PLAYING' && me && me.status === 'alive'
                        ? `
                          <button
                            id="store-points-btn"
                            type="button"
                            class="px-3.5 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              me.pendingAction?.type === 'store'
                                ? 'bg-teal-700 text-white'
                                : 'bg-slate-900 hover:bg-slate-800 text-white'
                            }"
                          >
                            ${
                              me.pendingAction?.type === 'store'
                                ? 'Storing This Round (Click to Undo)'
                                : `Store ${formatPoints(me.tempPoints)} pts`
                            }
                          </button>
                        `
                        : ''
                    }
                  </div>
                </div>

                ${
                  state.status === 'PLAYING' && me && me.status === 'alive'
                    ? `<p class="text-xs text-slate-500">
                        ${
                          isSoloSurvivor
                            ? 'Only 1 living player remains — storing now ends the game immediately without banking temporary points.'
                            : `Storing banks ${formatPoints(me.tempPoints)} unbanked pts permanently and halves your share (${formatShare(me.share)} → ${formatShare(me.share * 0.5)}). Right-click squares to flag mines.`
                        }
                      </p>`
                    : ''
                }

                <div class="overflow-x-auto pb-1 flex justify-center">
                  <div
                    id="minesweeper-grid"
                    class="ms-board-frame inline-grid p-1.5 rounded-lg"
                    style="grid-template-columns: repeat(${state.cols}, minmax(0, 1fr)); gap: 2px;"
                    oncontextmenu="return false;"
                  >
                    ${boardHtml}
                  </div>
                </div>
              </div>
            </section>

            <aside class="lg:col-span-4 space-y-4">
              <div class="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-4">
                <div class="flex items-center justify-between">
                  <h2 class="font-display text-lg font-bold text-slate-900">Players</h2>
                  <span class="text-xs font-medium text-slate-500 tabular-nums">${state.players.filter((p) => p.connected).length} online</span>
                </div>
                <div class="divide-y divide-slate-100">
                  ${playersHtml}
                </div>
              </div>

              <div class="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-3">
                <h2 class="font-display text-lg font-bold text-slate-900">Round Log</h2>
                ${
                  state.eventsLog && state.eventsLog.length > 0
                    ? `<div class="space-y-3 max-h-64 overflow-y-auto pr-1">
                        ${state.eventsLog
                          .map(
                            (entry) => `
                              <div class="text-xs space-y-1 pb-2.5 border-b border-slate-100 last:border-b-0 last:pb-0">
                                <div class="font-mono font-bold text-slate-500 tabular-nums">Round ${entry.round}</div>
                                ${entry.notes.map((n) => `<p class="text-slate-700 leading-relaxed">${escapeHtml(n)}</p>`).join('')}
                              </div>
                            `
                          )
                          .join('')}
                      </div>`
                    : `<p class="text-xs text-slate-500">Pick any unrevealed square to start the first round.</p>`
                }
              </div>

              <div class="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-2 text-xs text-slate-600 leading-relaxed">
                <div class="font-semibold text-slate-900">Quick Rules</div>
                <p>First pick starts a 15s countdown for other players. All picks reveal together.</p>
                <p>Hitting a mine clears all unstored points, halves your stored points, and halves your share. Clearing all safe squares automatically banks everyone's unbanked points; if all players store in the same round, the game ends immediately before temporary points are banked.</p>
              </div>
            </aside>
          </div>
        </main>
      </div>
    `;

    this.bindCommonHeaderEvents();
    this.bindRoomEvents();
    this.updateCountdownElements();
  }

  buildTurnBannerHtml(state, me, livingActive, otherLivingWaiting) {
    if (state.status !== 'PLAYING') return '';

    if (me && me.status === 'eliminated') {
      return `
        <div class="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold text-red-700">You hit a mine and are out for this match</div>
            <p class="text-xs text-slate-600">Your final score is your ${formatPoints(me.storedPoints)} stored points. Spectating remaining players.</p>
          </div>
          ${
            state.turnPhase === 'COUNTDOWN'
              ? `<div class="text-right">
                  <div id="countdown-text" class="font-mono text-lg font-bold text-blue-700 tabular-nums">15.0s</div>
                  <div class="w-28 h-1.5 bg-slate-200 rounded-full overflow-hidden mt-1">
                    <div id="countdown-bar" class="h-full bg-blue-600 origin-left" style="transform: scaleX(1);"></div>
                  </div>
                </div>`
              : ''
          }
        </div>
      `;
    }

    if (state.turnPhase === 'WAITING_FIRST_PICK') {
      return `
        <div class="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="text-sm font-semibold text-slate-900">Waiting for the first pick of Round ${state.round}</div>
            <p class="text-xs text-slate-600">
              ${
                livingActive.length > 1
                  ? 'Whoever picks first starts the 15-second timer for everyone else.'
                  : 'Click a square on the board to sweep.'
              }
            </p>
          </div>
          <div class="text-xs font-mono font-medium text-slate-500 tabular-nums">15.0s timer ready</div>
        </div>
      `;
    }

    // COUNTDOWN phase
    const waitingNames = otherLivingWaiting.map((p) => p.name).join(', ');
    const statusLine = me?.pendingAction
      ? otherLivingWaiting.length > 0
        ? `Your move is locked in. Waiting for ${escapeHtml(waitingNames)}.`
        : 'Resolving round...'
      : 'Pick a square to sweep or click Store before time runs out.';

    return `
      <div class="bg-white border border-blue-200 rounded-xl p-4 space-y-2.5">
        <div class="flex items-center justify-between gap-4">
          <div class="min-w-0">
            <div class="text-sm font-semibold text-slate-900">
              ${me?.pendingAction ? 'Move Locked In' : 'Choose Your Move'}
            </div>
            <p class="text-xs text-slate-600 truncate">${statusLine}</p>
          </div>
          <div id="countdown-text" class="font-mono text-xl font-bold text-blue-700 tabular-nums shrink-0">
            ${((state.remainingMs || 0) / 1000).toFixed(1)}s
          </div>
        </div>
        <div class="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
          <div id="countdown-bar" class="h-full bg-blue-600 origin-left transition-none" style="transform: scaleX(1);"></div>
        </div>
      </div>
    `;
  }

  buildLobbyOrEndHtml(state, sortedPlayers) {
    if (state.status === 'LOBBY') {
      const isHost = this.role === 'host';
      const lobbyPresetList = [
        ...Object.values(BOARD_PRESETS).map((p) => ({ key: p.key, label: p.label })),
        { key: 'custom', label: 'Custom' },
      ];
      const presetOptions = lobbyPresetList
        .map(
          (p) => `
            <button
              type="button"
              data-lobby-preset="${p.key}"
              class="lobby-preset-btn px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                state.presetKey === p.key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }"
            >
              ${escapeHtml(p.label)}
            </button>
          `
        )
        .join('');

      const lobbyCustom = sanitizeCustomConfig(state.customConfig || this.customConfig);
      const lobbyCustomHtml =
        isHost && state.presetKey === 'custom'
          ? `
            <div class="w-full pt-3 border-t border-slate-100 flex flex-wrap items-end gap-3">
              <label class="space-y-1">
                <span class="block text-xs text-slate-600">Rows (6–24)</span>
                <input id="lobby-custom-rows" type="number" min="6" max="24" value="${lobbyCustom.rows}" class="w-20 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900" />
              </label>
              <label class="space-y-1">
                <span class="block text-xs text-slate-600">Cols (6–30)</span>
                <input id="lobby-custom-cols" type="number" min="6" max="30" value="${lobbyCustom.cols}" class="w-20 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900" />
              </label>
              <label class="space-y-1">
                <span class="block text-xs text-slate-600">Mines</span>
                <input id="lobby-custom-mines" type="number" min="1" max="${lobbyCustom.rows * lobbyCustom.cols - 1}" value="${lobbyCustom.mines}" class="w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 border border-slate-300 rounded-lg text-slate-900" />
              </label>
              <button id="lobby-apply-custom-btn" type="button" class="px-3.5 py-1.5 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer">
                Apply Size
              </button>
              <span class="text-xs font-mono text-slate-500 tabular-nums pb-1.5">
                ${((lobbyCustom.mines / (lobbyCustom.rows * lobbyCustom.cols)) * 100).toFixed(1)}% density
              </span>
            </div>
          `
          : '';

      return `
        <div class="bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-4">
            <div class="space-y-1">
              <h1 class="font-display text-xl font-bold text-slate-900">Lobby Open · Share Code "${escapeHtml(state.roomCode)}"</h1>
              <p class="text-xs text-slate-600">
                ${
                  isHost
                    ? 'Start whenever you are ready. Friends can still join mid-game using the invite link.'
                    : 'Waiting for the room host to start the match.'
                }
              </p>
            </div>
            ${
              isHost
                ? `<div class="flex flex-wrap items-center gap-3">
                    <div class="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
                      ${presetOptions}
                    </div>
                    <button id="host-start-btn" type="button" class="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer">
                      Start Match
                    </button>
                  </div>`
                : ''
            }
          </div>
          ${lobbyCustomHtml}
        </div>
      `;
    }

    if (state.status === 'GAME_OVER') {
      const topScore = sortedPlayers[0]?.storedPoints ?? 0;
      const winners = sortedPlayers.filter((p) => p.storedPoints === topScore);
      const reasonText =
        state.endReason === 'BOARD_CLEARED'
          ? 'All safe squares cleared (unbanked points banked)'
          : state.endReason === 'ALL_STORED'
            ? 'All living players stored simultaneously (unbanked points forfeited)'
            : 'All players hit a mine';

      const winnerLabel =
        topScore <= 0 && winners.length === sortedPlayers.length
          ? 'No stored points scored'
          : winners.length === 1
            ? `${winners[0].name} wins with ${formatPoints(topScore)} stored pts`
            : `Tie between ${winners.map((w) => w.name).join(' & ')} (${formatPoints(topScore)} stored pts)`;

      return `
        <div class="bg-white border border-slate-200 rounded-xl p-5 shadow-xs flex flex-wrap items-center justify-between gap-4">
          <div class="space-y-1">
            <div class="text-xs font-medium text-slate-500">Match Complete · ${escapeHtml(reasonText)}</div>
            <h1 class="font-display text-xl font-bold text-slate-900">${escapeHtml(winnerLabel)}</h1>
          </div>
          ${
            this.role === 'host'
              ? `<button id="play-again-btn" type="button" class="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer">
                  Play Again
                </button>`
              : `<span class="text-xs text-slate-500">Waiting for host to start a rematch</span>`
          }
        </div>
      `;
    }

    return '';
  }

  buildBoardHtml(state, me, cellSizeClass) {
    const canInteract = state.status === 'PLAYING' && me && me.status === 'alive';
    const selectedR = me?.pendingAction?.type === 'sweep' ? me.pendingAction.r : -1;
    const selectedC = me?.pendingAction?.type === 'sweep' ? me.pendingAction.c : -1;
    const prevRound = state.status === 'GAME_OVER' ? state.round : state.round - 1;

    const parts = [];
    for (let r = 0; r < state.rows; r += 1) {
      for (let c = 0; c < state.cols; c += 1) {
        const cell = state.board[r][c];
        const key = cellKey(r, c);
        const isFlagged = this.localFlags.has(key);
        const isSelected = r === selectedR && c === selectedC;

        if (!cell.revealed) {
          const isAutoFlagged = Boolean(cell.autoFlagged);
          const classes = ['ms-cell', cellSizeClass];
          if (isAutoFlagged) {
            classes.push('ms-cell-auto-flagged');
          } else if (isSelected) {
            classes.push('ms-cell-selected');
          } else if (isFlagged) {
            classes.push('ms-cell-flagged');
          } else {
            classes.push('ms-cell-hidden');
          }
          const inner = isAutoFlagged
            ? `<span class="text-red-600" aria-label="Auto-flagged mine">&#9873;</span>`
            : isSelected
              ? `<span class="w-2.5 h-2.5 rounded-full bg-blue-600"></span>`
              : isFlagged
                ? `<span class="text-amber-700" aria-label="Flagged">&#9873;</span>`
                : '';
          const cellDisabled = !canInteract || isAutoFlagged;
          parts.push(
            `<button type="button" data-r="${r}" data-c="${c}" class="${classes.join(' ')}" ${
              cellDisabled ? 'disabled' : ''
            } ${isAutoFlagged ? 'title="Auto-flagged mine"' : ''} aria-label="Row ${r + 1} Column ${c + 1}${
              isAutoFlagged ? ' Auto-flagged mine' : isFlagged ? ' Flagged' : ''
            }">${inner}</button>`
          );
        } else if (cell.isMine) {
          const hitClass = cell.explodedBy && cell.explodedBy.length > 0 ? 'ms-cell-mine-hit' : 'ms-cell-mine-shown';
          parts.push(
            `<div class="ms-cell ${cellSizeClass} ${hitClass}" aria-label="Mine">&#10038;</div>`
          );
        } else {
          const isFresh = cell.revealedInRound === prevRound;
          const numClass = cell.adjacentMines > 0 ? `ms-num-${cell.adjacentMines}` : '';
          const freshClass = isFresh ? 'ms-cell-fresh' : '';
          const text = cell.adjacentMines > 0 ? String(cell.adjacentMines) : '';

          // Small marker dot if a player directly swept this cell in the latest resolved round
          const recentSweepers = (cell.sweptBy || []).filter((s) => s.round === prevRound);
          const markerHtml =
            recentSweepers.length > 0
              ? `<span class="absolute top-0.5 right-0.5 flex gap-0.5">${recentSweepers
                  .slice(0, 3)
                  .map(
                    (s) =>
                      `<span class="w-1.5 h-1.5 rounded-full" style="background-color: ${escapeHtml(s.color)}" title="${escapeHtml(s.name)}"></span>`
                  )
                  .join('')}</span>`
              : '';

          parts.push(
            `<div class="ms-cell ${cellSizeClass} ms-cell-revealed ${freshClass} ${numClass}">${text}${markerHtml}</div>`
          );
        }
      }
    }
    return parts.join('');
  }

  buildPlayersHtml(state, sortedPlayers) {
    return sortedPlayers
      .map((p) => {
        const isMe = p.id === this.selfId;
        let statusLabel = 'Ready';
        let statusColor = 'text-slate-500';

        if (!p.connected) {
          statusLabel = 'Offline';
          statusColor = 'text-slate-400';
        } else if (p.status === 'eliminated') {
          statusLabel = 'Eliminated';
          statusColor = 'text-red-600';
        } else if (state.status === 'PLAYING') {
          if (p.hasPicked) {
            statusLabel = 'Locked in';
            statusColor = 'text-teal-700 font-semibold';
          } else {
            statusLabel = 'Choosing';
            statusColor = 'text-amber-700';
          }
        }

        return `
          <div class="py-3 first:pt-0 last:pb-0 flex items-center justify-between gap-3 ${!p.connected ? 'opacity-60' : ''}">
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-2">
                <span class="w-2.5 h-2.5 rounded-sm shrink-0" style="background-color: ${escapeHtml(p.color)}"></span>
                <span class="text-sm font-semibold text-slate-900 truncate">
                  ${escapeHtml(p.name)}${isMe ? ' (You)' : ''}
                </span>
              </div>
              <div class="text-xs flex items-center gap-1.5 text-slate-500 tabular-nums">
                <span class="${statusColor}">${statusLabel}</span>
                <span aria-hidden="true">·</span>
                <span class="font-mono">Share ${formatShare(p.share)}</span>
              </div>
            </div>

            <div class="text-right shrink-0 tabular-nums">
              <div class="font-mono text-sm font-bold text-slate-900">${formatPoints(p.storedPoints)} pts</div>
              <div class="font-mono text-xs text-slate-500">
                ${p.tempPoints > 0 ? `+${formatPoints(p.tempPoints)} unbanked` : '0 unbanked'}
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  bindCommonHeaderEvents() {
    const soundBtn = document.getElementById('sound-toggle-btn');
    if (soundBtn) {
      soundBtn.addEventListener('click', () => {
        sound.toggleMute();
        soundBtn.textContent = sound.muted ? 'Sound Off' : 'Sound On';
      });
    }

    const leaveBtn = document.getElementById('leave-room-btn');
    if (leaveBtn) {
      leaveBtn.addEventListener('click', () => this.leaveRoom());
    }

    const brandLink = document.getElementById('brand-home-link');
    if (brandLink) {
      brandLink.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.screen !== 'HOME') {
          this.leaveRoom();
        }
      });
    }

    const copyBtn = document.getElementById('copy-invite-btn');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => this.copyInviteLink());
    }
  }

  bindRoomEvents() {
    const hostStartBtn = document.getElementById('host-start-btn');
    if (hostStartBtn) {
      hostStartBtn.addEventListener('click', () => {
        if (this.session) this.session.hostStartGame();
      });
    }

    const playAgainBtn = document.getElementById('play-again-btn');
    if (playAgainBtn) {
      playAgainBtn.addEventListener('click', () => {
        this.localFlags.clear();
        if (this.session) this.session.hostStartGame();
      });
    }

    document.querySelectorAll('.lobby-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.session) {
          this.session.hostChangePreset(btn.dataset.lobbyPreset, this.customConfig);
        }
      });
    });

    const lobbyApplyCustomBtn = document.getElementById('lobby-apply-custom-btn');
    if (lobbyApplyCustomBtn) {
      lobbyApplyCustomBtn.addEventListener('click', () => {
        const rEl = document.getElementById('lobby-custom-rows');
        const cEl = document.getElementById('lobby-custom-cols');
        const mEl = document.getElementById('lobby-custom-mines');
        const nextCustom = sanitizeCustomConfig({
          rows: rEl?.value,
          cols: cEl?.value,
          mines: mEl?.value,
        });
        this.customConfig = nextCustom;
        if (this.session) {
          this.session.hostChangePreset('custom', nextCustom);
        }
      });
    }

    const flagBtn = document.getElementById('flag-mode-btn');
    if (flagBtn) {
      flagBtn.addEventListener('click', () => {
        this.flagMode = !this.flagMode;
        this.render();
      });
    }

    const storeBtn = document.getElementById('store-points-btn');
    if (storeBtn) {
      storeBtn.addEventListener('click', () => {
        if (!this.session || !this.gameState) return;
        const me = this.gameState.players.find((p) => p.id === this.selfId);
        if (!me || me.status !== 'alive') return;
        sound.playSelect();
        if (me.pendingAction?.type === 'store') {
          this.session.sendClearAction();
        } else {
          this.session.sendStore();
        }
      });
    }

    const grid = document.getElementById('minesweeper-grid');
    if (grid) {
      grid.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-r][data-c]');
        if (!btn || btn.disabled) return;
        const r = Number(btn.dataset.r);
        const c = Number(btn.dataset.c);
        this.handleCellClick(r, c);
      });

      grid.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const btn = e.target.closest('button[data-r][data-c]');
        if (!btn) return;
        const r = Number(btn.dataset.r);
        const c = Number(btn.dataset.c);
        this.toggleLocalFlag(r, c);
      });
    }
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new SweepShareApp(appRoot);
}
