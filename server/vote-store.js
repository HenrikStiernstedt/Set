import path from 'node:path';
import { createAtomicJsonStore } from './atomic-json-store.js';

function isVoteDocument(document) {
  return document?.schemaVersion === 1
    && Array.isArray(document.votes)
    && document.votes.every((vote) => vote
      && typeof vote.galleryId === 'string'
      && typeof vote.cardId === 'string'
      && typeof vote.usernameKey === 'string'
      && [-1, 0, 1].includes(vote.rating)
      && typeof vote.weird === 'boolean'
      && typeof vote.interesting === 'boolean');
}

export function normalizeUsername(value) {
  if (typeof value !== 'string') return null;
  const displayName = value.trim().normalize('NFKC');
  if (!displayName || displayName.length > 24 || /[\u0000-\u001f\u007f]/u.test(displayName)) return null;
  return {
    displayName,
    key: displayName.toLocaleLowerCase('und'),
  };
}

function emptyVote(galleryId, cardId, usernameKey) {
  return { galleryId, cardId, usernameKey, rating: 0, weird: false, interesting: false };
}

export async function createVoteStore(directory) {
  const file = await createAtomicJsonStore(
    path.join(directory, 'card-votes.json'),
    { schemaVersion: 1, votes: [] },
    isVoteDocument,
  );

  return {
    get warning() {
      return file.warning;
    },
    async getVote(galleryId, cardId, username) {
      const identity = normalizeUsername(username);
      if (!identity) return null;
      const { votes } = await file.snapshot();
      const vote = votes.find((entry) => entry.galleryId === galleryId
        && entry.cardId === cardId
        && entry.usernameKey === identity.key);
      return vote
        ? { rating: vote.rating, weird: vote.weird, interesting: vote.interesting, updatedAt: vote.updatedAt ?? null }
        : { rating: 0, weird: false, interesting: false, updatedAt: null };
    },
    async setVote(galleryId, cardId, username, { rating, weird, interesting }) {
      const identity = normalizeUsername(username);
      if (!identity) return { ok: false, error: 'Enter a name of 1–24 characters without control characters.' };
      if (![-1, 0, 1].includes(rating) || typeof weird !== 'boolean' || typeof interesting !== 'boolean') {
        return { ok: false, error: 'Vote values are invalid.' };
      }
      const updatedAt = new Date().toISOString();
      const vote = {
        galleryId,
        cardId,
        username: identity.displayName,
        usernameKey: identity.key,
        rating,
        weird,
        interesting,
        updatedAt,
      };
      await file.update((document) => {
        const index = document.votes.findIndex((entry) => entry.galleryId === galleryId
          && entry.cardId === cardId
          && entry.usernameKey === identity.key);
        if (index === -1) document.votes.push(vote);
        else document.votes[index] = vote;
      });
      return { ok: true, vote: { rating, weird, interesting, updatedAt } };
    },
    async feedback(galleryId) {
      const { votes } = await file.snapshot();
      const feedbackByCard = new Map();
      for (const vote of votes) {
        if (vote.galleryId !== galleryId) continue;
        let feedback = feedbackByCard.get(vote.cardId);
        if (!feedback) {
          feedback = { cardId: vote.cardId, likes: 0, dislikes: 0, netPopularity: 0, weird: 0, interesting: 0, votes: 0 };
          feedbackByCard.set(vote.cardId, feedback);
        }
        if (vote.rating === 1) feedback.likes += 1;
        if (vote.rating === -1) feedback.dislikes += 1;
        feedback.netPopularity += vote.rating;
        if (vote.weird) feedback.weird += 1;
        if (vote.interesting) feedback.interesting += 1;
        feedback.votes += 1;
      }
      return [...feedbackByCard.values()];
    },
    async details(galleryId, { cardId, username } = {}) {
      const { votes } = await file.snapshot();
      const nameFilter = typeof username === 'string' ? username.trim().normalize('NFKC').toLocaleLowerCase('und') : '';
      return votes.filter((vote) => vote.galleryId === galleryId
        && (!cardId || vote.cardId === cardId)
        && (!nameFilter || vote.usernameKey.includes(nameFilter)))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    },
    async export() {
      return file.snapshot();
    },
    async clear() {
      let removed = 0;
      await file.update((document) => {
        removed = document.votes.length;
        document.votes = [];
      }, { discardBackup: true });
      return { removed };
    },
  };
}
