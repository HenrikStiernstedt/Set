import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSetGalleryServer } from './index.js';
import { createHistoryStore } from './history-store.js';
import { createVoteStore } from './vote-store.js';

async function makeFixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'set-gallery-history-'));
  const root = path.join(temporary, 'galleries');
  const galleryDirectory = path.join(root, 'animals');
  await fs.mkdir(path.join(galleryDirectory, 'images'), { recursive: true });
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const categories = ['color', 'number', 'shape', 'shade'].map((id) => ({
    id,
    name: id,
    values: ['one', 'two', 'three'].map((value) => ({ id: value, label: value })),
  }));
  const manifest = { schemaVersion: 1, id: 'animals', name: 'Animals', categories, cards: [] };
  for (let index = 0; index < 81; index += 1) {
    const digits = [Math.floor(index / 27), Math.floor(index / 9) % 3, Math.floor(index / 3) % 3, index % 3];
    const cardId = `card-${String(index).padStart(3, '0')}`;
    const image = `images/${cardId}.png`;
    await fs.writeFile(path.join(galleryDirectory, image), Buffer.from(`image ${index}`));
    manifest.cards.push({
      id: cardId,
      image,
      features: Object.fromEntries(categories.map((category, categoryIndex) => [category.id, category.values[digits[categoryIndex]].id])),
    });
  }
  await fs.writeFile(path.join(galleryDirectory, 'set-gallery.json'), JSON.stringify(manifest));
  return { temporary, root, manifest };
}

function selectionFor(manifest) {
  return {
    categoryIds: manifest.categories.map((category) => category.id),
    valuesByCategory: Object.fromEntries(manifest.categories.map((category) => [category.id, category.values.map((value) => value.id)])),
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test('history store recovers from a valid backup and marks active games interrupted', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'set-gallery-history-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const record = {
    id: 'game-one',
    mode: 'solo',
    sessionId: 'session-one',
    galleryId: 'animals',
    galleryName: 'Animals',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    lastUpdatedAt: '2026-01-01T00:00:05.000Z',
    durationSeconds: 5,
    status: 'active',
    outcome: null,
    setup: { categories: [] },
    players: [{ id: 'solo', displayName: 'Solo', score: 1, sets: 1, mistakes: 0 }],
  };
  const filePath = path.join(directory, 'game-history.json');
  await fs.writeFile(`${filePath}.bak`, JSON.stringify({ schemaVersion: 1, games: [record] }));
  await fs.writeFile(filePath, '{broken');

  const history = await createHistoryStore(directory);
  const result = await history.query({ limit: 10, offset: 0 });
  assert.equal(history.warning, 'Recovered game-history.json from its last-known-good backup.');
  assert.equal(result.games[0].status, 'interrupted');
  assert.equal(result.games[0].endedAt, record.lastUpdatedAt);
  assert.equal(result.games[0].players[0].score, 1);

  const unrecoverableDirectory = path.join(directory, 'unrecoverable');
  await fs.mkdir(unrecoverableDirectory);
  await fs.writeFile(path.join(unrecoverableDirectory, 'game-history.json'), '{broken');
  await assert.rejects(createHistoryStore(unrecoverableDirectory), /Persistent data is corrupt/);
});

test('vote store normalizes usernames and replaces one current vote per card', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'set-gallery-vote-store-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const votes = await createVoteStore(directory);

  await votes.setVote('animals', 'card-001', '  Alex ', { rating: 1, weird: true, interesting: false });
  await votes.setVote('animals', 'card-001', 'alex', { rating: -1, weird: false, interesting: true });

  assert.deepEqual(await votes.getVote('animals', 'card-001', 'ALEX'), {
    rating: -1, weird: false, interesting: true, updatedAt: (await votes.getVote('animals', 'card-001', 'alex')).updatedAt,
  });
  assert.deepEqual(await votes.feedback('animals'), [{
    cardId: 'card-001', likes: 0, dislikes: 1, netPopularity: -1, weird: 0, interesting: 1, votes: 1,
  }]);
  assert.equal((await votes.details('animals')).length, 1);
  assert.equal((await votes.setVote('animals', 'card-001', 'x'.repeat(25), {
    rating: 1, weird: false, interesting: false,
  })).ok, false);
  assert.deepEqual(await votes.clear(), { removed: 1 });
  assert.deepEqual(await votes.feedback('animals'), []);
});

test('history APIs persist starts, outcomes, rematches, abandonment, and setup aggregates', async (t) => {
  const fixture = await makeFixture(t);
  const dataDirectory = path.join(fixture.temporary, 'app-data');
  const server = createSetGalleryServer({ galleryRoots: [fixture.root], dataDirectory });
  const base = await listen(server);
  t.after(() => close(server));
  const selection = selectionFor(fixture.manifest);

  const startedResponse = await fetch(`${base}/api/games`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ galleryId: 'animals', selection, startingBoardSize: 12, targetSets: 1 }),
  });
  assert.equal(startedResponse.status, 201);
  const started = await startedResponse.json();
  const initialHistory = await (await fetch(`${base}/api/history?mode=solo`)).json();
  assert.equal(initialHistory.total, 1);
  assert.equal(initialHistory.games[0].status, 'active');
  assert.equal(initialHistory.games[0].setup.categories.length, 4);
  const sessionId = initialHistory.games[0].sessionId;

  const board = started.game.board;
  let setIds;
  for (let first = 0; first < board.length - 2 && !setIds; first += 1) {
    for (let second = first + 1; second < board.length - 1 && !setIds; second += 1) {
      for (let third = second + 1; third < board.length; third += 1) {
        const cards = [board[first], board[second], board[third]];
        if (selection.categoryIds.every((categoryId) => {
          const values = cards.map((card) => card.features[categoryId].id);
          return values.every((value) => value === values[0]) || new Set(values).size === 3;
        })) {
          setIds = cards.map((card) => card.id);
          break;
        }
      }
    }
  }
  assert.ok(setIds);
  const matchResponse = await fetch(`${base}/api/games/${started.game.id}/match`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cardIds: setIds }),
  });
  assert.equal(matchResponse.status, 200);
  const completedHistory = await (await fetch(`${base}/api/history?mode=solo&status=won`)).json();
  assert.equal(completedHistory.total, 1);
  assert.equal(completedHistory.games[0].players[0].score, 1);
  assert.equal(completedHistory.leaderboard[0].id, started.game.id);

  const restartResponse = await fetch(`${base}/api/games/${started.game.id}/restart`, { method: 'POST', body: '{}' });
  assert.equal(restartResponse.status, 201);
  const restarted = await restartResponse.json();
  const restartedHistory = await (await fetch(`${base}/api/history?mode=solo`)).json();
  assert.equal(restartedHistory.games[0].sessionId, sessionId);
  const popular = await (await fetch(`${base}/api/galleries/animals/popular-setups?mode=solo`)).json();
  assert.equal(popular.setups[0].count, 2);
  assert.equal(popular.setups[0].available, true);

  const abandonResponse = await fetch(`${base}/api/games/${restarted.game.id}/abandon`, { method: 'POST', body: '{}' });
  assert.equal(abandonResponse.status, 200);
  const history = await (await fetch(`${base}/api/history?mode=solo`)).json();
  assert.deepEqual(new Set(history.games.map((entry) => entry.status)), new Set(['won', 'abandoned']));
  const session = await (await fetch(`${base}/api/sessions/${sessionId}`)).json();
  assert.equal(session.roundCount, 2);
  assert.equal(session.players[0].score, 1);
});

test('active games endpoint lists safe resume summaries and removes abandoned games', async (t) => {
  const fixture = await makeFixture(t);
  const server = createSetGalleryServer({
    galleryRoots: [fixture.root],
    dataDirectory: path.join(fixture.temporary, 'app-data'),
  });
  const base = await listen(server);
  t.after(() => close(server));
  const created = await fetch(`${base}/api/games`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      galleryId: 'animals',
      selection: selectionFor(fixture.manifest),
      startingBoardSize: 12,
      targetSets: 5,
    }),
  });
  const { game } = await created.json();

  const listed = await (await fetch(`${base}/api/games/active`)).json();
  assert.equal(listed.games.length, 1);
  assert.equal(listed.games[0].id, game.id);
  assert.equal(listed.games[0].gallery.name, 'Animals');
  assert.equal(listed.games[0].categories.length, 4);
  assert.equal('board' in listed.games[0], false);
  assert.equal((await fetch(`${base}/api/games/${game.id}`)).status, 200);

  await fetch(`${base}/api/games/${game.id}/abandon`, { method: 'POST', body: '{}' });
  assert.deepEqual((await (await fetch(`${base}/api/games/active`)).json()).games, []);
});

test('server restart marks durable active games interrupted without restoring their boards', async (t) => {
  const fixture = await makeFixture(t);
  const dataDirectory = path.join(fixture.temporary, 'app-data');
  let server = createSetGalleryServer({ galleryRoots: [fixture.root], dataDirectory });
  t.after(() => server.listening ? close(server) : Promise.resolve());
  const base = await listen(server);
  const created = await fetch(`${base}/api/games`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      galleryId: 'animals',
      selection: selectionFor(fixture.manifest),
      startingBoardSize: 12,
      targetSets: 5,
    }),
  });
  const game = await created.json();
  await close(server);

  server = createSetGalleryServer({ galleryRoots: [fixture.root], dataDirectory });
  const restartedBase = await listen(server);
  const history = await (await fetch(`${restartedBase}/api/history`)).json();
  assert.equal(history.games[0].status, 'interrupted');
  assert.equal((await fetch(`${restartedBase}/api/games/${game.game.id}`)).status, 404);
});

test('clearing history leaves a live board running and stops its deleted record from reappearing', async (t) => {
  const fixture = await makeFixture(t);
  const server = createSetGalleryServer({
    galleryRoots: [fixture.root],
    dataDirectory: path.join(fixture.temporary, 'app-data'),
  });
  const base = await listen(server);
  t.after(() => close(server));
  const created = await fetch(`${base}/api/games`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      galleryId: 'animals',
      selection: selectionFor(fixture.manifest),
      startingBoardSize: 12,
      targetSets: 5,
    }),
  });
  const game = await created.json();

  const deniedClear = await fetch(`${base}/api/history`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(deniedClear.status, 400);
  const clearResponse = await fetch(`${base}/api/history`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: 'CLEAR' }),
  });
  assert.equal(clearResponse.status, 200);
  assert.equal((await fetch(`${base}/api/games/${game.game.id}`)).status, 200);
  assert.equal((await (await fetch(`${base}/api/history`)).json()).total, 0);
  await fetch(`${base}/api/games/${game.game.id}/abandon`, { method: 'POST', body: '{}' });
  assert.equal((await (await fetch(`${base}/api/history`)).json()).total, 0);
});

test('image voting APIs expose own votes and local-only aggregate/detail/export/clear', async (t) => {
  const fixture = await makeFixture(t);
  const server = createSetGalleryServer({
    galleryRoots: [fixture.root],
    dataDirectory: path.join(fixture.temporary, 'app-data'),
  });
  const base = await listen(server);
  t.after(() => close(server));
  const selection = selectionFor(fixture.manifest);
  const created = await (await fetch(`${base}/api/games`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ galleryId: 'animals', selection, startingBoardSize: 12, targetSets: 1 }),
  })).json();
  const card = created.game.board[0];
  const voteUrl = `${base}/api/games/${created.game.id}/cards/${card.assetToken}/vote`;

  const saved = await fetch(voteUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: '  Casey ', rating: 1, weird: true, interesting: false }),
  });
  assert.equal(saved.status, 200);
  const ownVote = await (await fetch(`${voteUrl}?username=casey`)).json();
  assert.equal(ownVote.vote.rating, 1);
  assert.equal(ownVote.vote.weird, true);

  const feedback = await (await fetch(`${base}/api/local/galleries/animals/card-feedback`)).json();
  assert.deepEqual(feedback.feedback[0], {
    cardId: fixture.manifest.cards.find((entry) => entry.id === card.id).id,
    likes: 1, dislikes: 0, netPopularity: 1, weird: 1, interesting: 0, votes: 1,
  });
  const details = await (await fetch(`${base}/api/local/galleries/animals/card-votes?cardId=${card.id}`)).json();
  assert.equal(details.votes[0].username, 'Casey');
  assert.equal((await fetch(`${base}/api/local/card-votes/export`)).status, 200);
  assert.equal((await fetch(`${base}/api/local/card-votes`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: 'CLEAR' }),
  })).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/local/galleries/animals/card-feedback`)).json()).feedback, []);
});
