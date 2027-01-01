import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { requireGameAccess, requireLocalAccess } from './security.js';
import { readAppConfig, resolveServerConfig } from './config.js';
import { createGalleryCatalog } from './gallery-service.js';
import { analyzeDeckReadiness, isSafeGalleryId, rankValueAlternatives } from './gallery-validation.js';
import { createSoloGame, dealThree, findRevealCards, resolveGameAsset, serializeGame, serializeReadiness, submitSet } from './game-engine.js';
import { applyGalleryFileDrops, applyGalleryFilenameTags, previewGalleryFileDrops, previewGalleryFilenameTags, saveFilenameProfile } from './filename-tagging.js';
import { assignGalleryCardValues, replaceGalleryCardImage, saveGalleryMobileColumns } from './editor-mutations.js';
import { createHistoryStore } from './history-store.js';
import { createVoteStore, normalizeUsername } from './vote-store.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(currentDir, '..', 'dist');
const { bindAddress, networkMode, allowLanFullAccess: configuredLanFullAccess, port } = resolveServerConfig();

function configuredGalleryRoots() {
  const config = readAppConfig();
  return Array.isArray(config.galleryRoots)
    ? config.galleryRoots.filter((root) => typeof root === 'string' && root.trim()).map((root) => path.resolve(currentDir, '..', root))
    : [];
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, limitBytes = 131072) {
  return new Promise((resolve, reject) => {
    let body = '';
    let oversized = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (oversized) return;
      body += chunk;
      if (Buffer.byteLength(body) > limitBytes) {
        oversized = true;
        body = '';
      }
    });
    req.on('end', () => {
      if (oversized) {
        const error = new Error('Request body is too large.');
        error.statusCode = 413;
        reject(error);
        return;
      }
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        const error = new Error('Request body must be valid JSON.');
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function isWithinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function serveGameImage(res, game, card) {
  try {
    const canonicalPath = await fs.promises.realpath(card.canonicalPath);
    if (!game.allowedRoots.some((root) => isWithinRoot(root, canonicalPath))
      || !(await fs.promises.stat(canonicalPath)).isFile()) {
      sendJson(res, 404, { error: 'Image not found.' });
      return;
    }
    res.writeHead(200, {
      'content-type': contentType(canonicalPath),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(canonicalPath).pipe(res);
  } catch {
    sendJson(res, 404, { error: 'Image not found.' });
  }
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.css': 'text/css; charset=utf-8',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
  })[extension] ?? 'application/octet-stream';
}

function gameMutationSnapshot(game) {
  return {
    board: [...game.board],
    remainingDeck: [...game.remainingDeck],
    score: game.score,
    mistakes: game.mistakes,
    status: game.status,
    outcome: game.outcome,
  };
}

function restoreGameMutation(game, snapshot) {
  Object.assign(game, snapshot);
}

function annotateSetupAvailability(template, entry) {
  const categories = Array.isArray(entry.manifest.categories)
    ? entry.manifest.categories.filter((category) => category && typeof category.id === 'string')
    : [];
  const categoriesById = new Map(categories.map((category) => [category.id, category]));
  const missingCategoryIds = [];
  const missingValues = [];
  const renamedCategoryIds = [];
  const renamedValues = [];
  for (const category of template.setup.categories) {
    const current = categoriesById.get(category.id);
    if (!current) {
      missingCategoryIds.push(category.id);
      continue;
    }
    if (current.name !== category.name) renamedCategoryIds.push(category.id);
    const valuesById = new Map((Array.isArray(current.values) ? current.values : [])
      .filter((value) => value && typeof value.id === 'string')
      .map((value) => [value.id, value]));
    for (const value of category.values) {
      const currentValue = valuesById.get(value.id);
      if (!currentValue) missingValues.push({ categoryId: category.id, valueId: value.id });
      else if (currentValue.label !== value.label) renamedValues.push({ categoryId: category.id, valueId: value.id });
    }
  }
  const hasMissing = missingCategoryIds.length > 0 || missingValues.length > 0;
  return {
    ...template,
    available: !hasMissing,
    availability: hasMissing ? 'stale' : renamedCategoryIds.length || renamedValues.length ? 'renamed' : 'available',
    missingCategoryIds,
    missingValues,
    renamedCategoryIds,
    renamedValues,
  };
}

function isDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function serveBuiltApp(req, res, pathname, distDirectory = distDir) {
  if (req.method !== 'GET' || !fs.existsSync(path.join(distDirectory, 'index.html'))) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  let relativePath;
  try {
    relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    sendJson(res, 400, { error: 'Invalid asset path.' });
    return;
  }
  const requestedPath = path.resolve(distDirectory, relativePath);
  if (requestedPath !== distDirectory && !requestedPath.startsWith(`${distDirectory}${path.sep}`)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const filePath = fs.existsSync(requestedPath) && fs.statSync(requestedPath).isFile()
    ? requestedPath
    : path.join(distDirectory, 'index.html');
  res.writeHead(200, { 'content-type': contentType(filePath), 'x-content-type-options': 'nosniff' });
  fs.createReadStream(filePath).pipe(res);
}

export function createSetGalleryServer(options = {}) {
  const catalog = createGalleryCatalog(options.galleryRoots ?? configuredGalleryRoots());
  const staticDirectory = options.staticDirectory ?? distDir;
  const gameNetworkMode = options.networkMode ?? networkMode;
  const lanFullAccess = options.allowLanFullAccess ?? configuredLanFullAccess;
  const requireLocal = (req, res, next) => requireLocalAccess(req, res, next, gameNetworkMode, lanFullAccess);
  const dataDirectory = path.resolve(options.dataDirectory ?? path.join(currentDir, '..', 'data'));
  const persistenceReady = Promise.all([
    createHistoryStore(dataDirectory),
    createVoteStore(dataDirectory),
  ]);
  const games = new Map();
  function withPersistence(res, operation) {
    void persistenceReady.then(([history, votes]) => operation(history, votes)).catch((error) => {
      if (res.headersSent) return;
      if (error.statusCode) {
        sendJson(res, error.statusCode, { error: error.message });
        return;
      }
      console.error('Set Gallery persistence operation failed:', error);
      sendJson(res, 503, { error: 'Persistent local data is unavailable; the requested change was not saved.' });
    });
  }

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL' });
      return;
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { status: 'ok', mode: 'local', service: 'set-gallery' });
      return;
    }

    if (pathname === '/api/local/health' && req.method === 'GET') {
      requireLocal(req, res, () => sendJson(res, 200, {
        status: 'ok',
        access: gameNetworkMode === 'lan' && lanFullAccess ? 'lan-full-access' : 'loopback-only',
      }));
      return;
    }

    if (pathname === '/api/games/active' && req.method === 'GET') {
      requireLocal(req, res, () => {
        const activeGames = [...games.values()]
          .filter((game) => game.mode === 'solo' && game.status === 'active')
          .map((game) => {
            const snapshot = serializeGame(game);
            return {
              id: snapshot.id,
              gallery: snapshot.gallery,
              categories: snapshot.categories,
              startedAt: game.createdAt,
              elapsedSeconds: snapshot.elapsedSeconds,
              score: snapshot.score,
              mistakes: snapshot.mistakes,
              targetSets: snapshot.targetSets,
            };
          });
        sendJson(res, 200, { games: activeGames });
      });
      return;
    }

    if (pathname === '/api/history' && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const params = url.searchParams;
        const mode = params.get('mode');
        const status = params.get('status');
        const from = params.get('from');
        const to = params.get('to');
        const limitValue = Number(params.get('limit') ?? 50);
        const offsetValue = Number(params.get('offset') ?? 0);
        if (mode && !['solo', 'multiplayer'].includes(mode)) return sendJson(res, 400, { error: 'Invalid history mode.' });
        if (status && !['active', 'won', 'completed', 'abandoned', 'interrupted'].includes(status)) return sendJson(res, 400, { error: 'Invalid history status.' });
        if ([from, to].some((value) => value && !isDateOnly(value))
          || (from && to && from > to)) return sendJson(res, 400, { error: 'History dates must be valid YYYY-MM-DD values with From no later than To.' });
        if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 100
          || !Number.isSafeInteger(offsetValue) || offsetValue < 0) return sendJson(res, 400, { error: 'Invalid history pagination.' });
        const result = await history.query({
          mode,
          galleryId: params.get('galleryId') || null,
          status,
          from,
          to,
          player: params.get('player') || null,
          sessionId: params.get('sessionId') || null,
          limit: limitValue,
          offset: offsetValue,
        });
        sendJson(res, 200, result);
      }));
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([0-9a-f-]+)$/.exec(pathname);
    if (sessionMatch && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history) => {
        const summary = await history.sessionSummary(sessionMatch[1]);
        if (!summary) return sendJson(res, 404, { error: 'Session not found.' });
        sendJson(res, 200, summary);
      }));
      return;
    }

    if (pathname === '/api/history' && req.method === 'DELETE') {
      requireLocal(req, res, () => withPersistence(res, async (history) => {
        const body = await readJsonBody(req);
        if (body.confirm !== 'CLEAR') return sendJson(res, 400, { error: 'History clear requires explicit confirmation.' });
        sendJson(res, 200, { cleared: true, ...(await history.clear()) });
      }));
      return;
    }

    const setupListMatch = /^\/api\/galleries\/([^/]+)\/(popular-setups|recent-setups)$/.exec(pathname);
    if (setupListMatch && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history) => {
        let galleryId;
        try { galleryId = decodeURIComponent(setupListMatch[1]); } catch {
          return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        }
        if (!isSafeGalleryId(galleryId)) return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        const entry = await catalog.getEntry(galleryId);
        if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        const mode = url.searchParams.get('mode') ?? 'solo';
        if (!['solo', 'multiplayer'].includes(mode)) return sendJson(res, 400, { error: 'Invalid setup-list mode.' });
        const configuredLimit = Number(readAppConfig().popularSetupLimit ?? 10);
        const limitValue = Number(url.searchParams.get('limit') ?? (Number.isInteger(configuredLimit) ? configuredLimit : 10));
        const offsetValue = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 100
          || !Number.isSafeInteger(offsetValue) || offsetValue < 0) return sendJson(res, 400, { error: 'Invalid setup-list pagination.' });
        const list = setupListMatch[2] === 'popular-setups'
          ? await history.popularSetups({ galleryId, mode, limit: limitValue, offset: offsetValue })
          : await history.recentSetups({ galleryId, mode, limit: limitValue, offset: offsetValue });
        sendJson(res, 200, {
          setups: list.map((template) => annotateSetupAvailability(template, entry)),
          warning: history.warning,
        });
      }));
      return;
    }

    if (pathname === '/api/galleries/available' && req.method === 'GET') {
      void catalog.rescan().then(() => catalog.getAvailable())
        .then((galleries) => sendJson(res, 200, { galleries }))
        .catch(() => sendJson(res, 500, { error: 'Gallery scan failed.' }));
      return;
    }

    const galleryReadinessMatch = /^\/api\/galleries\/([^/]+)\/readiness$/.exec(pathname);
    if (galleryReadinessMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => {
        void readJsonBody(req).then(async (body) => {
          const galleryId = decodeURIComponent(galleryReadinessMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const readiness = analyzeDeckReadiness(entry.manifest, body.selection, entry.usableCards, { random: () => 0 });
          const recommendations = readiness.ready || readiness.errors.length
            ? { recommendations: [], evaluatedCount: 0, truncated: false, errors: [] }
            : rankValueAlternatives(entry.manifest, body.selection?.categoryIds, body.selection?.valuesByCategory, entry.usableCards);
          sendJson(res, 200, { readiness: serializeReadiness(readiness, entry.manifest), recommendations });
        }).catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Invalid request body.' }));
      }, gameNetworkMode);
      return;
    }

    if (pathname === '/api/games' && req.method === 'POST') {
      requireGameAccess(req, res, () => {
        withPersistence(res, async (history) => {
          const body = await readJsonBody(req);
          if (!isSafeGalleryId(body.galleryId)) return sendJson(res, 400, { error: 'Invalid gallery ID.' });
          const entry = await catalog.getEntry(body.galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const selection = { ...body.selection, acknowledgeVariation: body.acknowledgeVariation === true };
          const result = createSoloGame({
            manifest: entry.manifest,
            usableCards: entry.usableCards,
            allowedRoots: await catalog.getRoots(),
            selection,
            startingBoardSize: body.startingBoardSize,
            targetSets: body.targetSets ?? 5,
            random: () => randomInt(0, 0x100000000) / 0x100000000,
          });
          if (!result.ok) return sendJson(res, result.status, { error: result.error, code: result.code, readiness: result.readiness });
          await history.start(result.game);
          games.set(result.game.id, result.game);
          sendJson(res, 201, { game: serializeGame(result.game) });
        });
      }, gameNetworkMode);
      return;
    }

    const gameMatch = /^\/api\/games\/([0-9a-f-]+)\/match$/.exec(pathname);
    if (gameMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => {
        withPersistence(res, async (history) => {
          const body = await readJsonBody(req);
          const game = games.get(gameMatch[1]);
          if (!game) return sendJson(res, 404, { error: 'Game not found.' });
          const snapshot = gameMutationSnapshot(game);
          const result = submitSet(game, body.cardIds);
          if (!result.ok) return sendJson(res, result.status, { error: result.error });
          try {
            await history.progress(game);
          } catch (error) {
            restoreGameMutation(game, snapshot);
            throw error;
          }
          sendJson(res, 200, { valid: result.valid, matched: result.matched ?? [], game: result.game });
        });
      }, gameNetworkMode);
      return;
    }

    const gameDealMatch = /^\/api\/games\/([0-9a-f-]+)\/deal$/.exec(pathname);
    if (gameDealMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => withPersistence(res, async (history) => {
        const game = games.get(gameDealMatch[1]);
        if (!game) return sendJson(res, 404, { error: 'Game not found.' });
        const snapshot = gameMutationSnapshot(game);
        const result = dealThree(game);
        if (!result.ok) return sendJson(res, result.status, { error: result.error });
        try {
          await history.progress(game);
        } catch (error) {
          restoreGameMutation(game, snapshot);
          throw error;
        }
        sendJson(res, 200, { dealt: result.dealt, game: result.game });
      }), gameNetworkMode);
      return;
    }

    const gameAbandonMatch = /^\/api\/games\/([0-9a-f-]+)\/abandon$/.exec(pathname);
    if (gameAbandonMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => withPersistence(res, async (history) => {
        const game = games.get(gameAbandonMatch[1]);
        if (!game) return sendJson(res, 404, { error: 'Game not found.' });
        await history.abandon(game);
        games.delete(game.id);
        sendJson(res, 200, { abandoned: true });
      }), gameNetworkMode);
      return;
    }

    const gameHintMatch = /^\/api\/games\/([0-9a-f-]+)\/hint$/.exec(pathname);
    if (gameHintMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => {
        void readJsonBody(req).then((body) => {
          const game = games.get(gameHintMatch[1]);
          if (!game) return sendJson(res, 404, { error: 'Game not found.' });
          const mode = body.mode;
          const countByMode = { revealOne: 1, revealTwo: 2, revealThree: 3 };
          if (!countByMode[mode]) return sendJson(res, 400, { error: 'Unsupported hint mode.' });
          const revealCards = findRevealCards(game.board, game.categoryIds);
          const revealIds = revealCards.slice(0, countByMode[mode]).map((card) => card.id);
          sendJson(res, 200, { mode, revealIds });
        }).catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Invalid request body.' }));
      }, gameNetworkMode);
      return;
    }

    const gameGetMatch = /^\/api\/games\/([0-9a-f-]+)$/.exec(pathname);
    if (gameGetMatch && req.method === 'GET') {
      requireGameAccess(req, res, () => {
        const game = games.get(gameGetMatch[1]);
        if (!game) return sendJson(res, 404, { error: 'Game not found.' });
        sendJson(res, 200, { game: serializeGame(game) });
      }, gameNetworkMode);
      return;
    }

    const assetMatch = /^\/api\/games\/([0-9a-f-]+)\/assets\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (assetMatch && req.method === 'GET') {
      const game = games.get(assetMatch[1]);
      const card = game && resolveGameAsset(game, assetMatch[2]);
      if (!card) return sendJson(res, 404, { error: 'Image not found.' });
      void serveGameImage(res, game, card);
      return;
    }

    const gameVoteMatch = /^\/api\/games\/([0-9a-f-]+)\/cards\/([A-Za-z0-9_-]+)\/vote$/.exec(pathname);
    if (gameVoteMatch && ['GET', 'POST'].includes(req.method)) {
      requireGameAccess(req, res, () => withPersistence(res, async (history, votes) => {
        const game = games.get(gameVoteMatch[1]);
        const card = game && resolveGameAsset(game, gameVoteMatch[2]);
        if (!card) return sendJson(res, 404, { error: 'Game card not found.' });
        if (req.method === 'GET') {
          const username = new URL(req.url ?? '/', 'http://localhost').searchParams.get('username');
          if (!normalizeUsername(username)) return sendJson(res, 400, { error: 'Enter a valid username to retrieve your vote.' });
          return sendJson(res, 200, { vote: await votes.getVote(game.galleryId, card.id, username) });
        }
        const body = await readJsonBody(req);
        const result = await votes.setVote(game.galleryId, card.id, body.username, body);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        sendJson(res, 200, { vote: result.vote });
      }), gameNetworkMode);
      return;
    }

    const localCardVoteMatch = /^\/api\/local\/galleries\/([^/]+)\/cards\/([^/]+)\/vote$/.exec(pathname);
    if (localCardVoteMatch && ['GET', 'POST'].includes(req.method)) {
      requireLocal(req, res, () => withPersistence(res, async (history, votes) => {
        let galleryId;
        let cardId;
        try {
          galleryId = decodeURIComponent(localCardVoteMatch[1]);
          cardId = decodeURIComponent(localCardVoteMatch[2]);
        } catch {
          return sendJson(res, 400, { error: 'Invalid gallery or card ID.' });
        }
        if (!isSafeGalleryId(galleryId) || !isSafeGalleryId(cardId)) return sendJson(res, 400, { error: 'Invalid gallery or card ID.' });
        const entry = await catalog.getEntry(galleryId);
        if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
        if (!entry.manifest.cards.some((card) => card.id === cardId)) return sendJson(res, 404, { error: 'Gallery card not found.' });
        if (req.method === 'GET') {
          const username = new URL(req.url ?? '/', 'http://localhost').searchParams.get('username');
          if (!normalizeUsername(username)) return sendJson(res, 400, { error: 'Enter a valid username to retrieve your vote.' });
          return sendJson(res, 200, { vote: await votes.getVote(galleryId, cardId, username) });
        }
        const body = await readJsonBody(req);
        const result = await votes.setVote(galleryId, cardId, body.username, body);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        sendJson(res, 200, { vote: result.vote });
      }));
      return;
    }

    const feedbackMatch = /^\/api\/local\/galleries\/([^/]+)\/card-feedback$/.exec(pathname);
    if (feedbackMatch && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history, votes) => {
        let galleryId;
        try { galleryId = decodeURIComponent(feedbackMatch[1]); } catch {
          return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        }
        if (!isSafeGalleryId(galleryId)) return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        if (!await catalog.getEntry(galleryId)) return sendJson(res, 404, { error: 'Gallery not found.' });
        sendJson(res, 200, { feedback: await votes.feedback(galleryId), warning: votes.warning });
      }));
      return;
    }

    const voteDetailsMatch = /^\/api\/local\/galleries\/([^/]+)\/card-votes$/.exec(pathname);
    if (voteDetailsMatch && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history, votes) => {
        let galleryId;
        try { galleryId = decodeURIComponent(voteDetailsMatch[1]); } catch {
          return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        }
        if (!isSafeGalleryId(galleryId)) return sendJson(res, 400, { error: 'Invalid gallery ID.' });
        if (!await catalog.getEntry(galleryId)) return sendJson(res, 404, { error: 'Gallery not found.' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        sendJson(res, 200, {
          votes: await votes.details(galleryId, {
            cardId: url.searchParams.get('cardId') || null,
            username: url.searchParams.get('username') || null,
          }),
          warning: votes.warning,
        });
      }));
      return;
    }

    if (pathname === '/api/local/card-votes/export' && req.method === 'GET') {
      requireLocal(req, res, () => withPersistence(res, async (history, votes) => {
        const exported = await votes.export();
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="set-gallery-card-votes.json"',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(exported, null, 2));
      }));
      return;
    }

    if (pathname === '/api/local/card-votes' && req.method === 'DELETE') {
      requireLocal(req, res, () => withPersistence(res, async (history, votes) => {
        const body = await readJsonBody(req);
        if (body.confirm !== 'CLEAR') return sendJson(res, 400, { error: 'Vote clear requires explicit confirmation.' });
        sendJson(res, 200, { cleared: true, ...(await votes.clear()) });
      }));
      return;
    }

    const gameRestartMatch = /^\/api\/games\/([0-9a-f-]+)\/restart$/.exec(pathname);
    if (gameRestartMatch && req.method === 'POST') {
      requireGameAccess(req, res, () => withPersistence(res, async (history) => {
        const previous = games.get(gameRestartMatch[1]);
        if (!previous) return sendJson(res, 404, { error: 'Game not found.' });
        await catalog.rescan();
        const entry = await catalog.getEntry(previous.galleryId);
        if (!entry) return sendJson(res, 404, { error: 'Gallery is no longer available.' });
        const result = createSoloGame({
          manifest: entry.manifest,
          usableCards: entry.usableCards,
          allowedRoots: await catalog.getRoots(),
          selection: { categoryIds: previous.categoryIds, valuesByCategory: previous.valuesByCategory, acknowledgeVariation: true },
          startingBoardSize: previous.startingBoardSize,
          targetSets: previous.targetSets,
          sessionId: previous.sessionId,
          random: () => randomInt(0, 0x100000000) / 0x100000000,
        });
        if (!result.ok) return sendJson(res, result.status, { error: result.error, readiness: result.readiness });
        await history.restart(previous, result.game);
        games.delete(previous.id);
        games.set(result.game.id, result.game);
        sendJson(res, 201, { game: serializeGame(result.game) });
      }), gameNetworkMode);
      return;
    }

    if (pathname === '/api/galleries' && req.method === 'GET') {
      requireLocal(req, res, () => {
        void catalog.rescan().then((entries) => entries.map((entry) => catalog.getLocalSummary(entry)))
          .then((galleries) => sendJson(res, 200, { galleries }))
          .catch(() => sendJson(res, 500, { error: 'Gallery scan failed.' }));
      });
      return;
    }

    const validateMatch = /^\/api\/galleries\/([^/]+)\/validate$/.exec(pathname);
    if (validateMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        let galleryId;
        try { galleryId = decodeURIComponent(validateMatch[1]); } catch {
          sendJson(res, 400, { error: 'Invalid gallery ID.' });
          return;
        }
        if (!isSafeGalleryId(galleryId)) {
          sendJson(res, 400, { error: 'Invalid gallery ID.' });
          return;
        }
        void catalog.rescan().then(() => catalog.getEntry(galleryId))
          .then((entry) => {
            if (!entry) {
              sendJson(res, 404, { error: 'Gallery not found.' });
              return;
            }
            sendJson(res, 200, { gallery: catalog.getLocalSummary(entry) });
          })
          .catch(() => sendJson(res, 500, { error: 'Gallery validation failed.' }));
      });
      return;
    }

    const fileDropPreviewMatch = /^\/api\/galleries\/([^/]+)\/editor\/file-drop-preview$/.exec(pathname);
    if (fileDropPreviewMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(fileDropPreviewMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const preview = await previewGalleryFileDrops(entry, Array.isArray(body.files) ? body.files : (body.droppedFiles ?? []));
          sendJson(res, 200, preview);
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'File drop preview failed.' }));
      });
      return;
    }

    const editorAssignmentsMatch = /^\/api\/galleries\/([^/]+)\/editor\/assignments$/.exec(pathname);
    if (editorAssignmentsMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(editorAssignmentsMatch[1]);
          await catalog.rescan();
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const result = await assignGalleryCardValues(entry, body);
          if (!result.ok) return sendJson(res, result.status ?? 422, result);
          if (result.changed) await catalog.rescan();
          sendJson(res, 200, { saved: true, ...result });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Assignment update failed.' }));
      });
      return;
    }

    const editorImageReplaceMatch = /^\/api\/galleries\/([^/]+)\/editor\/cards\/([^/]+)\/image$/.exec(pathname);
    if (editorImageReplaceMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(editorImageReplaceMatch[1]);
          const cardId = decodeURIComponent(editorImageReplaceMatch[2]);
          await catalog.rescan();
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req, 12 * 1024 * 1024);
          const result = await replaceGalleryCardImage(entry, { ...body, cardId });
          if (!result.ok) return sendJson(res, result.status ?? 422, result);
          await catalog.rescan();
          sendJson(res, 200, { saved: true, ...result });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Image replacement failed.' }));
      });
      return;
    }

    const fileDropApplyMatch = /^\/api\/galleries\/([^/]+)\/editor\/file-drop-apply$/.exec(pathname);
    if (fileDropApplyMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(fileDropApplyMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const result = await applyGalleryFileDrops(entry, body);
          if (!result.ok) return sendJson(res, result.status ?? 422, result);
          await catalog.rescan();
          sendJson(res, 200, { applied: true, ...result });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'File drop apply failed.' }));
      });
      return;
    }

    const galleryEditorViewMatch = /^\/api\/galleries\/([^/]+)\/editor\/view$/.exec(pathname);
    if (galleryEditorViewMatch && req.method === 'GET') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(galleryEditorViewMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const view = await catalog.getEditorView(galleryId);
          if (!view) return sendJson(res, 404, { error: 'Gallery view is unavailable.' });
          sendJson(res, 200, view);
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Gallery view failed.' }));
      });
      return;
    }

    const galleryEditorImageMatch = /^\/api\/galleries\/([^/]+)\/editor\/images\/(.+)$/.exec(pathname);
    if (galleryEditorImageMatch && req.method === 'GET') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(galleryEditorImageMatch[1]);
          const relativePath = decodeURIComponent(galleryEditorImageMatch[2]).replace(/^\/+/, '');
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const target = path.resolve(path.dirname(entry.manifestPath), relativePath);
          if (!isWithinRoot(path.dirname(entry.manifestPath), target)) return sendJson(res, 404, { error: 'Image not found.' });
          try {
            const stat = await fs.promises.stat(target);
            if (!stat.isFile()) throw new Error('Not a file');
            const buffer = await fs.promises.readFile(target);
            res.writeHead(200, { 'content-type': contentType(target), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
            res.end(buffer);
          } catch {
            sendJson(res, 404, { error: 'Image not found.' });
          }
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Gallery image request failed.' }));
      });
      return;
    }

    const filenameProfileMatch = /^\/api\/galleries\/([^/]+)\/editor\/filename-profile$/.exec(pathname);
    if (filenameProfileMatch && ['GET', 'PATCH'].includes(req.method)) {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(filenameProfileMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          if (req.method === 'GET') return sendJson(res, 200, { profile: entry.manifest.filenameTagging ?? { enabled: false, delimiter: '_', slots: [] } });
          const body = await readJsonBody(req);
          const result = await saveFilenameProfile(entry, body.profile);
          if (!result.ok) return sendJson(res, 422, { error: 'Filename profile is invalid.', errors: result.errors });
          await catalog.rescan();
          sendJson(res, 200, { profile: body.profile, saved: true });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Filename profile request failed.' }));
      });
      return;
    }

    const mobileColumnsMatch = /^\/api\/galleries\/([^/]+)\/editor\/mobile-columns$/.exec(pathname);
    if (mobileColumnsMatch && req.method === 'PATCH') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(mobileColumnsMatch[1]);
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const result = await saveGalleryMobileColumns(entry, body.mobileColumns);
          if (!result.ok) return sendJson(res, 422, { error: 'Mobile grid setting is invalid.', errors: result.errors });
          await catalog.rescan();
          sendJson(res, 200, { mobileColumns: result.mobileColumns, saved: true });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Mobile grid setting could not be saved.' }));
      });
      return;
    }

    const filenamePreviewMatch = /^\/api\/galleries\/([^/]+)\/editor\/filename-preview$/.exec(pathname);
    if (filenamePreviewMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(filenamePreviewMatch[1]);
          await catalog.rescan();
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const preview = await previewGalleryFilenameTags(entry, body.assetPaths);
          if (preview.errors.length) return sendJson(res, 422, preview);
          sendJson(res, 200, preview);
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Filename preview failed.' }));
      });
      return;
    }

    const filenameApplyMatch = /^\/api\/galleries\/([^/]+)\/editor\/filename-apply$/.exec(pathname);
    if (filenameApplyMatch && req.method === 'POST') {
      requireLocal(req, res, () => {
        void (async () => {
          const galleryId = decodeURIComponent(filenameApplyMatch[1]);
          await catalog.rescan();
          const entry = await catalog.getEntry(galleryId);
          if (!entry) return sendJson(res, 404, { error: 'Gallery not found.' });
          const body = await readJsonBody(req);
          const result = await applyGalleryFilenameTags(entry, body.decisions ?? {});
          if (!result.ok) return sendJson(res, result.status ?? 422, result);
          await catalog.rescan();
          sendJson(res, 200, { applied: true, ...result });
        })().catch((error) => sendJson(res, error.statusCode ?? 400, { error: error.message || 'Filename tag apply failed.' }));
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'API route not found' });
      return;
    }

    serveBuiltApp(req, res, pathname, staticDirectory);
  });
  server.persistenceReady = persistenceReady;
  server.interruptActiveGames = async () => {
    const [history] = await persistenceReady;
    await history.interruptActive();
  };
  return server;
}

const server = createSetGalleryServer();

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void server.persistenceReady.then(() => {
    server.listen(port, bindAddress, () => {
      const displayAddress = bindAddress.includes(':') ? `[${bindAddress}]` : bindAddress;
      if (networkMode === 'lan' && configuredLanFullAccess) {
        console.warn('WARNING: Full unauthenticated LAN access is enabled, including local administration and gallery file editing.');
      }
      console.log(`Set Gallery server listening at http://${displayAddress}:${port}`);
    });
  }).catch((error) => {
    console.error('Unable to load persistent Set Gallery data:', error);
    process.exitCode = 1;
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => {
      void server.interruptActiveGames().then(() => process.exit(0)).catch((error) => {
        console.error('Unable to mark active games interrupted:', error);
        process.exit(1);
      });
    }));
  }
}
