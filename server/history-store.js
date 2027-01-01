import { createHash } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createAtomicJsonStore } from './atomic-json-store.js';

function isHistoryDocument(document) {
  return document?.schemaVersion === 1
    && Array.isArray(document.games)
    && document.games.every((game) => game
      && typeof game.id === 'string'
      && game.mode === 'solo'
      && typeof game.sessionId === 'string'
      && typeof game.galleryId === 'string'
      && typeof game.galleryName === 'string'
      && typeof game.startedAt === 'string'
      && (game.endedAt === null || typeof game.endedAt === 'string')
      && typeof game.lastUpdatedAt === 'string'
      && Number.isSafeInteger(game.durationSeconds)
      && game.durationSeconds >= 0
      && ['active', 'won', 'completed', 'abandoned', 'interrupted'].includes(game.status)
      && (game.outcome === null || ['won', 'completed', 'abandoned', 'interrupted'].includes(game.outcome))
      && Array.isArray(game.setup?.categories)
      && Array.isArray(game.players)
      && game.players.every((player) => player
        && typeof player.id === 'string'
        && typeof player.displayName === 'string'
        && Number.isSafeInteger(player.score)
        && Number.isSafeInteger(player.sets)
        && Number.isSafeInteger(player.mistakes)));
}

function setupSnapshot(game) {
  return {
    categories: game.selectedCategoryLabels.map((category) => ({
      id: category.id,
      name: category.name,
      values: category.values.map((value) => ({ id: value.id, label: value.label })),
    })),
  };
}

function buildRecord(game, status = 'active', updatedAt = new Date().toISOString()) {
  const endedAt = ['won', 'completed', 'abandoned', 'interrupted'].includes(status) ? updatedAt : null;
  return {
    id: game.id,
    mode: 'solo',
    sessionId: game.sessionId,
    galleryId: game.galleryId,
    galleryName: game.galleryName,
    startedAt: game.createdAt,
    endedAt,
    lastUpdatedAt: updatedAt,
    durationSeconds: Math.max(0, Math.floor(game.elapsedSeconds
      ?? (performance.now() - game.startedAtMonotonicMs) / 1000)),
    status,
    outcome: status === 'active' ? null : status,
    setup: setupSnapshot(game),
    players: [{
      id: 'solo',
      displayName: 'Solo',
      score: game.score,
      sets: game.score,
      mistakes: game.mistakes,
    }],
  };
}

function terminalStatus(game) {
  if (game.status === 'active') return 'active';
  return game.outcome === 'won' ? 'won' : 'completed';
}

function setupKey(record) {
  const categories = [...record.setup.categories]
    .map((category) => ({
      id: category.id,
      values: category.values.map((value) => value.id).sort(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return createHash('sha256')
    .update(JSON.stringify({ galleryId: record.galleryId, mode: record.mode, categories }))
    .digest('hex')
    .slice(0, 24);
}

function matchesDate(value, date, inclusiveEnd = false) {
  if (!date) return true;
  const timestamp = Date.parse(value);
  const bound = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || !Number.isFinite(bound)) return false;
  return inclusiveEnd ? timestamp < bound + 86400000 : timestamp >= bound;
}

export async function createHistoryStore(directory) {
  const file = await createAtomicJsonStore(
    path.join(directory, 'game-history.json'),
    { schemaVersion: 1, games: [] },
    isHistoryDocument,
  );

  await file.update((document) => {
    let changed = false;
    for (const game of document.games) {
      if (game.status !== 'active') continue;
      game.status = 'interrupted';
      game.outcome = 'interrupted';
      game.endedAt = game.lastUpdatedAt;
      changed = true;
    }
    return changed;
  });

  async function interruptActive() {
    await file.update((document) => {
      let changed = false;
      for (const game of document.games) {
        if (game.status !== 'active') continue;
        game.status = 'interrupted';
        game.outcome = 'interrupted';
        game.endedAt = game.lastUpdatedAt;
        changed = true;
      }
      return changed;
    });
  }

  return {
    get warning() {
      return file.warning;
    },
    async start(game) {
      const record = buildRecord(game, 'active', game.createdAt);
      await file.update((document) => {
        if (document.games.some((entry) => entry.id === record.id)) throw new Error('A history record already exists for this game.');
        document.games.push(record);
      });
    },
    async progress(game) {
      await file.update((document) => {
        const record = document.games.find((entry) => entry.id === game.id && entry.status === 'active');
        if (!record) return false;
        const updated = buildRecord(game, terminalStatus(game));
        Object.assign(record, updated);
        return true;
      });
    },
    async restart(previousGame, nextGame) {
      const now = new Date().toISOString();
      const nextRecord = buildRecord(nextGame, 'active', nextGame.createdAt);
      await file.update((document) => {
        const previous = document.games.find((entry) => entry.id === previousGame.id && entry.status === 'active');
        if (previous) Object.assign(previous, buildRecord(previousGame, 'abandoned', now));
        if (document.games.some((entry) => entry.id === nextRecord.id)) throw new Error('A history record already exists for this game.');
        document.games.push(nextRecord);
      });
    },
    async abandon(game) {
      await file.update((document) => {
        const record = document.games.find((entry) => entry.id === game.id && entry.status === 'active');
        if (!record) return false;
        Object.assign(record, buildRecord(game, 'abandoned'));
        return true;
      });
    },
    interruptActive,
    async query({ mode, galleryId, status, from, to, player, sessionId, limit, offset }) {
      const document = await file.snapshot();
      let games = document.games.filter((game) => (!mode || game.mode === mode)
        && (!galleryId || game.galleryId === galleryId)
        && (!status || game.status === status)
        && matchesDate(game.startedAt, from)
        && matchesDate(game.startedAt, to, true)
        && (!sessionId || game.sessionId === sessionId)
        && (!player || game.players.some((entry) => entry.displayName.toLocaleLowerCase('und').includes(player.toLocaleLowerCase('und')))));
      games.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
      const total = games.length;
      const wins = document.games.filter((game) => game.mode === 'solo' && game.status === 'won')
        .sort((left, right) => left.durationSeconds - right.durationSeconds
          || left.players[0].mistakes - right.players[0].mistakes
          || left.startedAt.localeCompare(right.startedAt))
        .slice(0, 10);
      return {
        games: games.slice(offset, offset + limit),
        total,
        offset,
        limit,
        leaderboard: wins,
        warning: file.warning,
      };
    },
    async sessionSummary(sessionId) {
      const { games } = await file.snapshot();
      const rounds = games.filter((game) => game.sessionId === sessionId)
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
      if (!rounds.length) return null;
      const totals = new Map();
      for (const round of rounds) {
        for (const player of round.players) {
          let total = totals.get(player.id);
          if (!total) {
            total = { id: player.id, displayName: player.displayName, score: 0, sets: 0, mistakes: 0 };
            totals.set(player.id, total);
          }
          total.score += player.score;
          total.sets += player.sets;
          total.mistakes += player.mistakes;
        }
      }
      return {
        sessionId,
        mode: rounds[0].mode,
        galleryId: rounds[0].galleryId,
        galleryName: rounds[0].galleryName,
        roundCount: rounds.length,
        players: [...totals.values()],
        rounds,
      };
    },
    async clear() {
      let removed = 0;
      await file.update((document) => {
        removed = document.games.length;
        document.games = [];
      }, { discardBackup: true });
      return { removed };
    },
    async popularSetups({ galleryId, mode, limit, offset }) {
      const { games } = await file.snapshot();
      const grouped = new Map();
      for (const game of games) {
        if (game.galleryId !== galleryId || game.mode !== mode) continue;
        const id = setupKey(game);
        let group = grouped.get(id);
        if (!group) {
          group = { setupId: id, mode, galleryId, setup: game.setup, count: 0, lastPlayedAt: game.startedAt };
          grouped.set(id, group);
        }
        group.count += 1;
        if (game.startedAt > group.lastPlayedAt) group.lastPlayedAt = game.startedAt;
      }
      return [...grouped.values()]
        .sort((left, right) => right.count - left.count || left.setupId.localeCompare(right.setupId))
        .slice(offset, offset + limit);
    },
    async recentSetups({ galleryId, mode, limit, offset }) {
      const { games } = await file.snapshot();
      const grouped = new Map();
      for (const game of games) {
        if (game.galleryId !== galleryId || game.mode !== mode) continue;
        const id = setupKey(game);
        let group = grouped.get(id);
        if (!group) {
          group = { setupId: id, mode, galleryId, setup: game.setup, count: 0, lastPlayedAt: game.startedAt };
          grouped.set(id, group);
        }
        group.count += 1;
        if (game.startedAt > group.lastPlayedAt) {
          group.lastPlayedAt = game.startedAt;
          group.setup = game.setup;
        }
      }
      return [...grouped.values()]
        .sort((left, right) => right.lastPlayedAt.localeCompare(left.lastPlayedAt) || left.setupId.localeCompare(right.setupId))
        .slice(offset, offset + limit);
    },
  };
}
