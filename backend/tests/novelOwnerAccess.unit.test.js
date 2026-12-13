// A reader who bought the whole novel owns every chapter, including ones
// published after the purchase, without a ChapterAccess row or a debit.
// Early access still applies: they get a chapter when everyone else does.

jest.mock('../src/services/settingsService', () => {
  const registry = require('../src/config/settingsRegistry');
  const values = { ...registry.defaults(), 'monetization.enabled': true };
  return {
    snapshot: async () => ({ get: (key) => values[key], all: () => ({ ...values }), section: () => ({}) }),
    clearCache: () => {},
    get: async (key) => values[key],
    getMany: async (keys) => keys.reduce((acc, key) => ({ ...acc, [key]: values[key] }), {}),
  };
});
jest.mock('../src/models/PricingRule', () => ({ find: () => ({ sort: async () => [] }) }));
jest.mock('../src/models/ChapterAccess', () => ({
  find: () => ({ select: async () => [] }),
  findOne: async () => null,
  create: jest.fn(async () => {
    throw new Error('a full-novel owner must not create ChapterAccess rows');
  }),
}));
jest.mock('../src/services/creditService', () => ({
  getBalance: async () => 0,
  debit: jest.fn(async () => {
    throw new Error('a full-novel owner must not be charged');
  }),
}));
jest.mock('../src/services/subscriptionService', () => ({ activeFor: async () => null }));
jest.mock('../src/models/NovelAccess', () => ({
  findOne: (filter) => ({
    select: async () => (filter.user === 'owner' && filter.novel === 'novel-1' && filter.revokedAt === null ? { _id: 'na' } : null),
  }),
}));

const accessService = require('../src/services/accessService');
const { GATE_REASONS } = require('../src/config/constants');

const owner = { _id: 'owner', role: 'user' };
const stranger = { _id: 'stranger', role: 'user' };
const novel = { _id: 'novel-1', monetization: {} };
// Chapter 500 is past the default free count, so it is priced for everyone else.
const paid = { _id: 'c-500', number: 500, priceCredits: 50 };
const embargoed = { _id: 'c-501', number: 501, priceCredits: 50, earlyAccessUntil: new Date(Date.now() + 86400000) };

describe('full-novel ownership', () => {
  it('opens a priced chapter for the owner and still prices it for others', async () => {
    const mine = await accessService.resolveAccess({ novel, chapter: paid, user: owner });
    expect(mine.locked).toBe(false);
    expect(mine.owned).toBe(true);
    expect(mine.viaNovelPurchase).toBe(true);

    const theirs = await accessService.resolveAccess({ novel, chapter: paid, user: stranger });
    expect(theirs.locked).toBe(true);
    expect(theirs.priceCredits).toBeGreaterThan(0);
  });

  it('keeps early access closed for the owner until release', async () => {
    const access = await accessService.resolveAccess({ novel, chapter: embargoed, user: owner });
    expect(access.locked).toBe(true);
    expect(access.reason).toBe(GATE_REASONS.EARLY_ACCESS);
  });

  it('marks every chapter owned in the list', async () => {
    const rows = await accessService.resolveNovelChapters({ novel, chapters: [paid], user: owner });
    expect(rows[0].owned).toBe(true);
    expect(rows[0].locked).toBe(false);
  });

  it('treats an unlock as already owned and does not charge', async () => {
    const result = await accessService.unlockChapter({ user: owner, novel, chapter: paid });
    expect(result.alreadyOwned).toBe(true);
  });

  it('quotes nothing payable in a bulk unlock', async () => {
    const quote = await accessService.quoteBulk({ user: owner, novel, chapters: [paid] });
    expect(quote.chapterCount).toBe(0);
    expect(quote.ownsFullNovel).toBe(true);
  });
});
