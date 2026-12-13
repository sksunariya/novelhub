// Full-novel purchases.
//
// Pure: every model and service the purchase path touches is stubbed, so this
// runs in the unit config. What it pins down is the money: the cash splits
// exactly across chapters, a replayed capture grants once, refunds reverse
// incrementally, and only a full refund takes the novel back.

const mockStore = {
  deletedChapters: [],
  claims: new Map(),
  access: [],
  events: [],
  chapters: [],
};

jest.mock('../src/services/settingsService', () => {
  const values = {
    'monetization.enabled': true,
    'store.enabled': true,
    'monetization.readOnlyMode': false,
    'pricing.defaultFullNovelUsdCents': 999,
    'credits.perUsd': 100,
  };
  return {
    __values: values,
    snapshot: async () => ({ get: (key) => values[key] }),
    get: async (key) => values[key],
    clearCache: () => {},
  };
});

jest.mock('../src/models/NovelAccess', () => ({
  create: jest.fn(async (doc) => {
    if (mockStore.access.some((row) => row.user === doc.user && row.novel === doc.novel)) {
      throw Object.assign(new Error('dup'), { code: 11000 });
    }
    const row = { revokedAt: null, ...doc, save: async () => {} };
    mockStore.access.push(row);
    return row;
  }),
  findOne: jest.fn((filter) => {
    const match = () =>
      mockStore.access.find(
        (row) =>
          row.user === filter.user &&
          row.novel === filter.novel &&
          (!('revokedAt' in filter) || row.revokedAt === filter.revokedAt)
      ) || null;
    const promise = Promise.resolve(match());
    promise.select = async () => match();
    return promise;
  }),
  updateOne: jest.fn(async (filter, update) => {
    const row = mockStore.access.find((r) => r.order === filter.order && r.revokedAt === null);
    if (!row) return { modifiedCount: 0 };
    Object.assign(row, update.$set);
    return { modifiedCount: 1 };
  }),
}));

jest.mock('../src/models/Chapter', () => ({
  find: (filter) => ({
    select: () => ({
      sort: () => {
        const live = filter.published ? mockStore.chapters : [];
        const promise = Promise.resolve(live);
        promise.setOptions = async () => mockStore.deletedChapters;
        return promise;
      },
    }),
  }),
  countDocuments: async () => mockStore.chapters.length,
}));
jest.mock('../src/models/Novel', () => ({
  findById: () => ({ setOptions: async () => ({ _id: 'novel-1', title: 'N', slug: 'n' }) }),
}));
jest.mock('../src/models/Order', () => ({
  // Emulates the unique partial index on novelClaimKey.
  updateOne: jest.fn(async (filter, update) => {
    if (update.$unset) {
      mockStore.claims.delete(filter._id);
      return { modifiedCount: 1 };
    }
    const key = update.$set.novelClaimKey;
    if ([...mockStore.claims.entries()].some(([id, k]) => k === key && id !== filter._id)) {
      throw Object.assign(new Error('dup'), { code: 11000 });
    }
    if (mockStore.claims.has(filter._id)) return { modifiedCount: 0 };
    mockStore.claims.set(filter._id, key);
    return { modifiedCount: 1 };
  }),
  findById: () => ({ select: async () => null }),
}));
jest.mock('../src/models/Counter', () => ({ next: async () => 1 }));
jest.mock('../src/models/RevenueEvent', () => ({
  find: (filter) => {
    const rows = mockStore.events.filter((event) => {
      if (event.order !== filter.order) return false;
      if (filter.kind && event.kind !== filter.kind) return false;
      if (filter.attributedUsdMicros.$gt !== undefined) return event.attributedUsdMicros > 0;
      return event.attributedUsdMicros < 0;
    });
    const promise = Promise.resolve(rows);
    promise.select = async () => rows;
    return promise;
  },
}));

jest.mock('../src/services/revenueService', () => ({
  resolveAttribution: async () => ({ author: null, authorName: 'A' }),
  record: jest.fn(async (event) => {
    if (mockStore.events.some((row) => row.idempotencyKey === event.idempotencyKey)) return null;
    const row = { _id: `ev-${mockStore.events.length + 1}`, ...event };
    mockStore.events.push(row);
    return row;
  }),
}));
jest.mock('../src/services/readTrackingService', () => ({
  recordUnlock: jest.fn(async () => {}),
  recordRevenueOnly: jest.fn(async () => {}),
}));
jest.mock('../src/services/paypalService', () => ({ getOrder: jest.fn() }));
jest.mock('../src/services/accessService', () => ({
  pricingConfig: async () => ({}),
  loadRules: async () => [],
  subscriptionContext: async (user) => ({ unmetered: user && user.subscribed }),
}));
jest.mock('../src/utils/chapterPricing', () => ({
  resolveChapterPrice: ({ chapter }) =>
    chapter.free ? { free: true, priceCredits: 0 } : { free: false, priceCredits: chapter.priceCredits },
}));

const service = require('../src/services/novelPurchaseService');
const { MICROS_PER_CENT, REVENUE_EVENT_KINDS, ORDER_STATUS } = require('../src/config/constants');

const makeOrder = (overrides = {}) => ({
  _id: 'order-1',
  user: 'user-1',
  novel: 'novel-1',
  kind: 'novel',
  netUsdCents: 1000,
  netAfterFeeUsdCents: 0,
  refundedUsdCents: 0,
  creditedAt: null,
  status: ORDER_STATUS.APPROVED,
  events: [],
  log(type) {
    this.events.push(type);
  },
  save: async () => {},
  ...overrides,
});

const novelEvents = (orderId = 'order-1') =>
  mockStore.events.filter((e) => e.order === orderId && e.kind === REVENUE_EVENT_KINDS.NOVEL_PURCHASE);
const sum = (rows) => rows.reduce((total, row) => total + row.attributedUsdMicros, 0);

beforeEach(() => {
  mockStore.deletedChapters = [];
  mockStore.claims = new Map();
  mockStore.access = [];
  mockStore.events = [];
  mockStore.chapters = [
    { _id: 'c1', number: 1, free: true },
    { _id: 'c2', number: 2, priceCredits: 10 },
    { _id: 'c3', number: 3, priceCredits: 20 },
    { _id: 'c4', number: 4, priceCredits: 7 },
  ];
});

describe('resolvePriceUsdCents', () => {
  it('uses the novel price, falls back to the default on null, and treats 0 as not for sale', () => {
    expect(service.resolvePriceUsdCents({ fullNovelPriceUsdCents: 499 }, 999)).toBe(499);
    expect(service.resolvePriceUsdCents({ fullNovelPriceUsdCents: null }, 999)).toBe(999);
    expect(service.resolvePriceUsdCents({}, 999)).toBe(999);
    expect(service.resolvePriceUsdCents({ fullNovelPriceUsdCents: 0 }, 999)).toBe(0);
    expect(service.resolvePriceUsdCents({ fullNovelPriceUsdCents: null }, 0)).toBe(0);
  });
});

describe('fulfil', () => {
  it('grants the novel and splits the cash exactly over the paid chapters by list price', async () => {
    const order = makeOrder();
    const result = await service.fulfil(order);

    expect(result.credited).toBe(true);
    expect(order.creditedAt).toBeInstanceOf(Date);
    expect(order.status).toBe(ORDER_STATUS.CAPTURED);
    expect(mockStore.access).toHaveLength(1);

    const rows = novelEvents();
    // The free chapter earns nothing; the three paid ones share it.
    expect(rows.map((r) => r.chapter).sort()).toEqual(['c2', 'c3', 'c4']);
    expect(sum(rows)).toBe(1000 * MICROS_PER_CENT);
    const c3 = rows.find((r) => r.chapter === 'c3').attributedUsdMicros;
    const c2 = rows.find((r) => r.chapter === 'c2').attributedUsdMicros;
    expect(c3).toBeGreaterThan(c2);
  });

  it('spreads evenly when no chapter is paid yet', async () => {
    mockStore.chapters = [
      { _id: 'c1', number: 1, free: true },
      { _id: 'c2', number: 2, free: true },
      { _id: 'c3', number: 3, free: true },
    ];
    await service.fulfil(makeOrder());
    const rows = novelEvents();
    expect(rows).toHaveLength(3);
    expect(sum(rows)).toBe(1000 * MICROS_PER_CENT);
  });

  it('books net-of-fee cash when the order carries it', async () => {
    await service.fulfil(makeOrder({ netAfterFeeUsdCents: 900 }));
    expect(sum(novelEvents())).toBe(900 * MICROS_PER_CENT);
  });

  it('grants once when the client capture and the webhook both arrive', async () => {
    const order = makeOrder();
    await service.fulfil(order);
    const again = await service.fulfil(order);
    expect(again.alreadyCredited).toBe(true);
    expect(mockStore.access).toHaveLength(1);
    expect(sum(novelEvents())).toBe(1000 * MICROS_PER_CENT);
  });

  it('flags a second paid order for a novel already owned instead of failing', async () => {
    await service.fulfil(makeOrder());
    const second = makeOrder({ _id: 'order-2' });
    const result = await service.fulfil(second);
    expect(result.alreadyOwned).toBe(true);
    expect(second.events).toContain('novel_already_owned');
    expect(second.creditedAt).toBeInstanceOf(Date);
  });
});

describe('reverse', () => {
  it('reverses a partial refund incrementally and keeps the novel', async () => {
    const order = makeOrder();
    await service.fulfil(order);
    const total = 1000 * MICROS_PER_CENT;

    order.refundedUsdCents = 300;
    const first = await service.reverse(order, { ratio: 0.3 });
    expect(first.revoked).toBe(false);
    expect(mockStore.access[0].revokedAt).toBeNull();
    const negatives = () => mockStore.events.filter((e) => e.attributedUsdMicros < 0);
    expect(-sum(negatives())).toBeCloseTo(total * 0.3, -1);

    // Replaying the same round reverses nothing more.
    await service.reverse(order, { ratio: 0.3 });
    expect(-sum(negatives())).toBeCloseTo(total * 0.3, -1);

    // Escalating to a full refund reverses the rest and takes the novel back.
    order.refundedUsdCents = 1000;
    const full = await service.reverse(order, { ratio: 1 });
    expect(full.revoked).toBe(true);
    expect(mockStore.access[0].revokedAt).toBeInstanceOf(Date);
    expect(-sum(negatives())).toBe(total);
  });

  it('lets a reader who was refunded buy the novel again', async () => {
    const order = makeOrder();
    await service.fulfil(order);
    order.refundedUsdCents = 1000;
    await service.reverse(order, { ratio: 1 });

    const rebuy = makeOrder({ _id: 'order-2' });
    const result = await service.fulfil(rebuy);
    expect(result.alreadyOwned).toBe(false);
    expect(mockStore.access[0].revokedAt).toBeNull();
    expect(mockStore.access[0].order).toBe('order-2');
  });
});

describe('one purchase per reader per novel', () => {
  it('refuses to capture when the reader already owns the novel, and cancels the order', async () => {
    await service.fulfil(makeOrder());
    const second = makeOrder({ _id: 'order-2' });
    await expect(service.claimForCapture(second)).rejects.toMatchObject({ status: 409 });
    expect(second.status).toBe(ORDER_STATUS.CANCELLED);
  });

  it('refuses a second order while the first is being paid', async () => {
    const first = makeOrder();
    const second = makeOrder({ _id: 'order-2' });
    await service.claimForCapture(first);
    await expect(service.claimForCapture(second)).rejects.toMatchObject({ status: 409 });
    expect(second.status).toBe(ORDER_STATUS.CANCELLED);
  });

  it('lets the same order retry its capture', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    await expect(service.claimForCapture(order)).resolves.toBeUndefined();
  });

  it('frees the claim after a failed capture so the reader can try again', async () => {
    const first = makeOrder();
    await service.claimForCapture(first);
    await service.releaseClaim(first);
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).resolves.toBeUndefined();
  });

  it('frees the claim on a full refund, so the novel can be bought again', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    await service.fulfil(order);
    order.refundedUsdCents = 1000;
    await service.reverse(order, { ratio: 1 });
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).resolves.toBeUndefined();
  });

  it('keeps the claim on a partial refund', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    await service.fulfil(order);
    order.refundedUsdCents = 300;
    await service.reverse(order, { ratio: 0.3 });
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).rejects.toMatchObject({ status: 409 });
  });
});

describe('review fixes', () => {
  const paypal = require('../src/services/paypalService');
  const readTracking = require('../src/services/readTrackingService');

  it('does not count a full-novel purchase as chapter unlocks', async () => {
    await service.fulfil(makeOrder());
    expect(readTracking.recordUnlock).not.toHaveBeenCalled();
    expect(readTracking.recordRevenueOnly).toHaveBeenCalled();
  });

  it('treats a crashed-and-retried fulfilment of the same order as a retry, not a second purchase', async () => {
    const order = makeOrder();
    // First attempt saved ownership, then died before marking the order done.
    mockStore.access.push({ user: 'user-1', novel: 'novel-1', order: 'order-1', revokedAt: null, save: async () => {} });
    const result = await service.fulfil(order);
    expect(result.alreadyOwned).toBe(false);
    expect(order.events).not.toContain('novel_already_owned');
    expect(sum(novelEvents())).toBe(1000 * MICROS_PER_CENT);
  });

  it('still books the money when the chapters were deleted before payment', async () => {
    mockStore.deletedChapters = mockStore.chapters;
    mockStore.chapters = [];
    await service.fulfil(makeOrder());
    expect(sum(novelEvents())).toBe(1000 * MICROS_PER_CENT);
  });

  it('keeps the claim when the capture reply was lost but PayPal took the money', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    paypal.getOrder.mockResolvedValueOnce({ status: 'COMPLETED' });
    await service.releaseClaimIfNotCaptured(order);
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).rejects.toMatchObject({ status: 409 });
  });

  it('keeps the claim when PayPal cannot be asked', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    paypal.getOrder.mockRejectedValueOnce(new Error('timeout'));
    await service.releaseClaimIfNotCaptured(order);
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).rejects.toMatchObject({ status: 409 });
  });

  it('releases the claim when PayPal confirms nothing was captured', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    paypal.getOrder.mockResolvedValueOnce({ status: 'APPROVED', purchase_units: [{ payments: { captures: [] } }] });
    await service.releaseClaimIfNotCaptured(order);
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).resolves.toBeUndefined();
  });

  it('releases the claim on a full refund of an order that was never granted', async () => {
    const order = makeOrder();
    await service.claimForCapture(order);
    // Amount mismatch: captured, never fulfilled, then refunded by support.
    order.refundedUsdCents = 1000;
    await service.reverse(order, { ratio: 1 });
    await expect(service.claimForCapture(makeOrder({ _id: 'order-2' }))).resolves.toBeUndefined();
  });
});

describe('offerFor', () => {
  const settings = require('../src/services/settingsService');
  const novel = { _id: 'novel-1', fullNovelPriceUsdCents: null };
  beforeEach(() => {
    Object.assign(settings.__values, {
      'credits.minPurchaseUsdCents': 100,
      'credits.maxPurchaseUsdCents': 50000,
      'geo.restrictedCountries': ['XX'],
    });
  });

  it('is available for an ordinary reader', async () => {
    expect(await service.offerFor({ novel, user: { _id: 'u', role: 'user' } })).toMatchObject({ available: true });
  });

  it('is not offered below the minimum purchase', async () => {
    const offer = await service.offerFor({ novel: { ...novel, fullNovelPriceUsdCents: 50 }, user: null });
    expect(offer.available).toBe(false);
  });

  it('is not offered in a restricted country', async () => {
    expect((await service.offerFor({ novel, user: null, ipCountry: 'XX' })).reason).toBe('region');
  });

  it('is not offered when the novel has no chapters', async () => {
    mockStore.chapters = [];
    expect((await service.offerFor({ novel, user: null })).reason).toBe('no_chapters');
  });

  it('is not offered to the owner account or to a covering subscriber', async () => {
    expect((await service.offerFor({ novel, user: { _id: 's', role: 'superadmin' } })).available).toBe(false);
    expect((await service.offerFor({ novel, user: { _id: 'u', role: 'user', subscribed: true } })).reason).toBe(
      'subscription'
    );
  });
});
