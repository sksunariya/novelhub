// Full-novel purchases: one real-money order that unlocks every chapter of a
// novel, including chapters published after the purchase.
//
// How it fits the existing money model (docs/monetization-architecture.md §6):
//
// - The order goes through the same PayPal create/capture/webhook path as a
//   credit pack. `orderService.creditOrder` hands a novel order to `fulfil`
//   below instead of crediting a wallet, so the client capture and the webhook
//   still converge on one guarded step.
// - No credits are involved, so there is no CreditBucket and nothing deferred.
//   The cash is recognized at once as RevenueEvents (kind NOVEL_PURCHASE),
//   spread over the chapters that are paid at the moment of purchase, pro-rata
//   by their list price. Chapters published later earn nothing from this order:
//   the money was already recognized.
// - Refunds post negative events against those same rows, ratioed like
//   `revenueService.reverseOrder`, and a full refund revokes the entitlement.

const Order = require('../models/Order');
const Novel = require('../models/Novel');
const Chapter = require('../models/Chapter');
const NovelAccess = require('../models/NovelAccess');
const Counter = require('../models/Counter');
const RevenueEvent = require('../models/RevenueEvent');
const settingsService = require('./settingsService');
const { resolveChapterPrice } = require('../utils/chapterPricing');
const {
  ORDER_STATUS,
  ORDER_KINDS,
  REVENUE_EVENT_KINDS,
  MICROS_PER_CENT,
} = require('../config/constants');

const NOVEL_SOURCE = 'novel';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * The novel's whole-book price in USD cents, or 0 when it is not for sale.
 * null on the novel means "use the site default"; an explicit 0 opts out.
 */
const resolvePriceUsdCents = (novel, defaultUsdCents) => {
  const own = novel && novel.fullNovelPriceUsdCents;
  if (own !== null && own !== undefined) return Math.max(0, Math.round(Number(own) || 0));
  return Math.max(0, Math.round(Number(defaultUsdCents) || 0));
};

/** Does this user hold a live full-novel entitlement? */
const ownsNovel = async (userId, novelId) => {
  if (!userId || !novelId) return false;
  const row = await NovelAccess.findOne({ user: userId, novel: novelId, revokedAt: null }).select('_id');
  return Boolean(row);
};

/**
 * What the novel page shows. Never throws for a missing feature — it reports
 * `available: false` so the button simply does not render.
 */
const offerFor = async ({ novel, user, ipCountry = '' }) => {
  const { ROLES } = require('../config/constants');
  const snapshot = await settingsService.snapshot();
  const priceUsdCents = resolvePriceUsdCents(novel, snapshot.get('pricing.defaultFullNovelUsdCents'));
  const owned = user ? await ownsNovel(user._id, novel._id) : false;
  const offer = (available, reason = undefined) => ({ available, owned, priceUsdCents, reason });

  // Every check createOrder makes, so the page never shows a button that fails.
  const storeOpen =
    Boolean(snapshot.get('monetization.enabled')) &&
    Boolean(snapshot.get('store.enabled')) &&
    !snapshot.get('monetization.readOnlyMode');
  if (!storeOpen || priceUsdCents <= 0) return offer(false, 'not_for_sale');
  if (priceUsdCents < snapshot.get('credits.minPurchaseUsdCents')) return offer(false, 'not_for_sale');
  if (priceUsdCents > snapshot.get('credits.maxPurchaseUsdCents')) return offer(false, 'not_for_sale');
  const restricted = snapshot.get('geo.restrictedCountries') || [];
  if (ipCountry && restricted.includes(ipCountry)) return offer(false, 'region');
  if (!(await Chapter.countDocuments({ novel: novel._id, published: true }))) return offer(false, 'no_chapters');

  // Nothing to sell to someone who already reads it all without paying.
  if (user && user.role === ROLES.SUPERADMIN) return offer(false, 'reads_free');
  if (user) {
    const sub = await require('./accessService').subscriptionContext(user, novel);
    if (sub.unmetered) return offer(false, 'subscription');
  }
  return offer(true);
};

const orderNumber = async () => {
  const seq = await Counter.next('order');
  return `NH-${new Date().getFullYear()}-${String(seq).padStart(7, '0')}`;
};

/**
 * Create a full-novel order and its PayPal counterpart.
 *
 * Mirrors orderService.createOrder: the price is recomputed here from the
 * novel and the live rate, anything the client sent is ignored, and capture
 * verifies against what is locked on the order.
 */
const createOrder = async ({ user, novel, currencyCode, ipCountry, ipAddress, userAgent, returnUrl, cancelUrl }) => {
  const paypalService = require('./paypalService');
  const fxService = require('./fxService');

  const snapshot = await settingsService.snapshot();
  if (!snapshot.get('monetization.enabled')) throw fail('Purchases are unavailable', 503);
  if (snapshot.get('monetization.readOnlyMode')) throw fail('Purchases are temporarily paused', 503);
  if (!snapshot.get('store.enabled')) throw fail('The store is closed', 503);

  const restricted = snapshot.get('geo.restrictedCountries') || [];
  if (ipCountry && restricted.includes(ipCountry)) {
    throw fail('Purchases are not available in your region', 403);
  }

  if (!novel || !novel.published) throw fail('Novel not found', 404);
  const priceUsdCents = resolvePriceUsdCents(novel, snapshot.get('pricing.defaultFullNovelUsdCents'));
  if (priceUsdCents <= 0) throw fail('This novel is not sold as a whole', 404);
  if (await ownsNovel(user._id, novel._id)) throw fail('You already own this novel', 409);

  // Revenue is booked against chapters, so there has to be at least one.
  const chapterCount = await Chapter.countDocuments({ novel: novel._id, published: true });
  if (!chapterCount) throw fail('This novel has no chapters yet', 409);

  const min = snapshot.get('credits.minPurchaseUsdCents');
  const max = snapshot.get('credits.maxPurchaseUsdCents');
  if (priceUsdCents < min) throw fail('This novel is below the minimum purchase amount', 400);
  if (priceUsdCents > max) throw fail('This novel exceeds the maximum purchase amount', 400);

  const currency = await fxService.resolveCurrency({ requested: currencyCode, user, ipCountry });
  const quote = await fxService.quote(priceUsdCents, currency, { snapshot });

  const ttlMinutes = snapshot.get('store.orderQuoteTtlMinutes');
  const order = new Order({
    orderNumber: await orderNumber(),
    user: user._id,
    kind: ORDER_KINDS.NOVEL,
    novel: novel._id,
    novelSnapshot: { id: novel._id, title: novel.title, slug: novel.slug, priceUsdCents },
    credits: 0,
    bonusCredits: 0,
    totalCredits: 0,
    baseUsdCents: priceUsdCents,
    discountUsdCents: 0,
    netUsdCents: priceUsdCents,
    chargeCurrency: quote.settle.currency,
    chargeAmountMinor: quote.settle.amountMinor,
    chargeDecimals: quote.settle.decimals,
    displayCurrency: quote.display.code,
    displayAmountMinor: quote.display.minor,
    isEstimateDisplay: quote.isEstimate,
    fxRateUsed: quote.rateUsed,
    fxMarkupPct: currency.markupPct,
    fxRateAt: quote.rateAt,
    quoteExpiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
    ipAddress,
    ipCountry: ipCountry || '',
    userAgent: (userAgent || '').slice(0, 300),
  });
  order.log('created', 'client', { novelId: String(novel._id) });

  const paypalOrder = await paypalService.createOrder({
    order,
    description: `Full novel — ${novel.title}`,
    returnUrl,
    cancelUrl,
  });

  order.paypalOrderId = paypalOrder.id;
  order.log('paypal_order_created', 'client', { paypalOrderId: paypalOrder.id, status: paypalOrder.status });
  await order.save();

  // A reader can only have one checkout open per novel. Earlier unpaid ones
  // are cancelled, and captureOrder refuses a cancelled order, so an old
  // PayPal window from another tab can no longer take money. Done only after
  // the new checkout exists, so a PayPal failure here loses nothing.
  await Order.updateMany(
    {
      _id: { $ne: order._id },
      user: user._id,
      novel: novel._id,
      kind: ORDER_KINDS.NOVEL,
      status: { $in: [ORDER_STATUS.CREATED, ORDER_STATUS.APPROVED] },
      creditedAt: null,
      novelClaimKey: { $exists: false },
    },
    { $set: { status: ORDER_STATUS.CANCELLED, failureReason: 'replaced by a newer checkout' } }
  );

  return { order, paypalOrder };
};

const claimKey = (order) => `${order.user}:${order.novel}`;

/**
 * Called before PayPal captures a full-novel order. Throws 409, without
 * capturing, if the reader already owns the novel or another order for it is
 * being paid. Nothing is charged in that case: the PayPal order was only
 * approved, never captured.
 */
const claimForCapture = async (order, { source = 'client' } = {}) => {
  if (order.novelClaimKey) return; // retry of this same order
  const refuse = async (message, reason) => {
    order.status = ORDER_STATUS.CANCELLED;
    order.failureReason = reason;
    order.log('novel_capture_refused', source, { reason });
    await order.save();
    throw fail(message, 409);
  };

  if (await ownsNovel(order.user, order.novel)) {
    await refuse('You already own this novel. You have not been charged.', 'already owned');
  }
  try {
    const result = await Order.updateOne(
      { _id: order._id, novelClaimKey: { $exists: false } },
      { $set: { novelClaimKey: claimKey(order) } }
    );
    if (!result.modifiedCount) {
      // Someone else set it on this same order between the read and now.
      const fresh = await Order.findById(order._id).select('novelClaimKey');
      if (!fresh || !fresh.novelClaimKey) throw fail('Could not reserve this purchase, please retry', 409);
    }
    order.novelClaimKey = claimKey(order);
  } catch (error) {
    if (error.code !== 11000) throw error;
    await refuse(
      'Another payment for this novel is already in progress. You have not been charged.',
      'another order holds the claim'
    );
  }
};

/** Let the reader try again (capture failed) or buy again (fully refunded). */
const releaseClaim = async (order) => {
  if (!order.novelClaimKey) return;
  await Order.updateOne({ _id: order._id }, { $unset: { novelClaimKey: 1 } });
  order.novelClaimKey = undefined;
};

/**
 * After a capture call failed without a usable reply: ask PayPal what really
 * happened. Release only when it says nothing was captured. If PayPal cannot
 * be reached either, keep the claim — a reader briefly unable to retry is far
 * better than one charged twice; the webhook or support settles it.
 */
const releaseClaimIfNotCaptured = async (order) => {
  if (!order.novelClaimKey) return;
  try {
    const remote = await require('./paypalService').getOrder(order.paypalOrderId);
    const captures = ((remote.purchase_units || [])[0]?.payments?.captures) || [];
    const moneyMoved =
      remote.status === 'COMPLETED' || captures.some((c) => ['COMPLETED', 'PENDING'].includes(c.status));
    if (moneyMoved) {
      order.log('capture_reply_lost', 'client', { paypalStatus: remote.status });
      await order.save();
      return;
    }
    await releaseClaim(order);
  } catch (error) {
    order.log('capture_state_unknown', 'client', { message: error.message });
    await order.save().catch(() => {});
  }
};

/** Price, in display form, for the novel page's buy button. */
const quote = async ({ novel, user, currencyCode, ipCountry }) => {
  const fxService = require('./fxService');
  const offer = await offerFor({ novel, user, ipCountry });
  if (!offer.available) return { ...offer, price: null };
  const snapshot = await settingsService.snapshot();
  const currency = await fxService.resolveCurrency({ requested: currencyCode, user, ipCountry });
  const priced = await fxService.quote(offer.priceUsdCents, currency, { snapshot });
  return {
    ...offer,
    price: priced.display,
    chargedIn: priced.settle.currency,
    isEstimate: priced.isEstimate,
  };
};

/**
 * Split `totalMicros` over the novel's chapters as they stand now.
 *
 * Paid chapters share it pro-rata by list price, the same basis bulk unlock
 * uses. If nothing is paid yet (all free so far), it is spread evenly over the
 * published chapters so the cash still lands on the novel and its author.
 * The last share absorbs the rounding remainder so the parts sum exactly.
 */
const allocate = async (novel, totalMicros) => {
  const accessService = require('./accessService');
  const fields = 'number title accessType priceCredits freeAfterDays earlyAccessUntil originalNumber publishedAt createdAt';
  let chapters = await Chapter.find({ novel: novel._id, published: true }).select(fields).sort({ number: 1 });
  // The novel or its chapters were removed between checkout and payment. The
  // money still arrived and must land on the ledger, so book it against the
  // chapters as they were.
  if (!chapters.length) {
    chapters = await Chapter.find({ novel: novel._id })
      .select(fields)
      .sort({ number: 1 })
      .setOptions({ withDeleted: true });
  }
  if (!chapters.length) return [];

  const [config, rules] = await Promise.all([accessService.pricingConfig(), accessService.loadRules()]);
  const now = new Date();
  let weighted = chapters
    .map((chapter) => {
      const priced = resolveChapterPrice({ novel, chapter, rules, config, now });
      return { chapter, weight: priced.free ? 0 : priced.priceCredits || 0 };
    })
    .filter((entry) => entry.weight > 0);
  if (!weighted.length) weighted = chapters.map((chapter) => ({ chapter, weight: 1 }));

  const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0);
  let given = 0;
  return weighted.map((entry, index) => {
    const isLast = index === weighted.length - 1;
    const micros = isLast ? totalMicros - given : Math.floor((totalMicros * entry.weight) / totalWeight);
    given += micros;
    return { chapter: entry.chapter, micros };
  });
};

/**
 * Grant the novel for a captured order. Called by orderService.creditOrder.
 *
 * Safe to call any number of times from either path: `creditedAt` short-
 * circuits repeats, the NovelAccess unique index stops a second grant, and
 * every revenue event carries an idempotency key.
 */
const fulfil = async (order, { source = 'client' } = {}) => {
  if (order.creditedAt) return { credited: false, alreadyCredited: true };
  const revenueService = require('./revenueService');
  const readTracking = require('./readTrackingService');

  const novel = await Novel.findById(order.novel).setOptions({ withDeleted: true });

  let alreadyOwned = false;
  try {
    await NovelAccess.create({
      user: order.user,
      novel: order.novel,
      order: order._id,
      priceUsdCents: order.netUsdCents,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    // A revoked row (earlier order refunded) is re-activated by this order.
    // A live one means two orders were paid for the same novel; keep the
    // money recorded and flag the order for support to refund.
    const existing = await NovelAccess.findOne({ user: order.user, novel: order.novel });
    if (existing && String(existing.order) === String(order._id)) {
      // A retry of this same order after a crash part-way through: not a
      // second purchase. Carry on and finish booking its revenue.
    } else if (existing && existing.revokedAt) {
      existing.revokedAt = null;
      existing.order = order._id;
      existing.priceUsdCents = order.netUsdCents;
      existing.purchasedAt = new Date();
      await existing.save();
    } else {
      alreadyOwned = true;
      order.log('novel_already_owned', source, { note: 'paid twice for the same novel; refund one order' });
    }
  }

  // Cash basis matches credit packs: net of fees when the admin deducts them.
  const cashMicros = (order.netAfterFeeUsdCents || order.netUsdCents) * MICROS_PER_CENT;
  let events = 0;
  if (novel && cashMicros > 0) {
    const shares = (await allocate(novel, cashMicros)).filter((share) => share.micros > 0);
    if (!shares.length) order.log('novel_revenue_unallocated', source, { cashMicros });
    const attribution = await revenueService.resolveAttribution(novel._id);
    const creditsPerUsd = await settingsService.get('credits.perUsd');
    const book = async (share) => {
      const written = await revenueService.record({
        chapter: share.chapter._id,
        novel: novel._id,
        chapterNumber: share.chapter.number,
        user: order.user,
        kind: REVENUE_EVENT_KINDS.NOVEL_PURCHASE,
        source: NOVEL_SOURCE,
        creditsSpent: 0,
        attributedUsdMicros: share.micros,
        grantFundedCredits: 0,
        order: order._id,
        idempotencyKey: `novel-order:${order._id}:${share.chapter._id}`,
        attribution,
        creditsPerUsd,
      });
      if (written) {
        events += 1;
        // Revenue only: a full-novel purchase is not an unlock of each chapter.
        await readTracking.recordRevenueOnly({
          chapter: share.chapter._id,
          novel: novel._id,
          chapterNumber: share.chapter.number,
          attributedUsdMicros: share.micros,
        });
      }
    };
    // In parallel batches: a long novel has thousands of chapters, and the
    // reader is waiting on this capture request.
    const BATCH = 50;
    for (let index = 0; index < shares.length; index += BATCH) {
      await Promise.all(shares.slice(index, index + BATCH).map(book));
    }
  } else if (!novel) {
    order.log('novel_missing_at_fulfilment', source, {});
  }

  order.creditedAt = new Date();
  order.status = ORDER_STATUS.CAPTURED;
  order.log('novel_granted', source, { alreadyOwned, revenueEvents: events });
  await order.save();

  return { credited: !alreadyOwned, alreadyCredited: false, alreadyOwned };
};

/**
 * Undo a refunded or reversed novel order.
 *
 * Posts negative events against this order's own revenue rows, ratioed by how
 * much was refunded, and incremental across refund rounds (same scheme as
 * revenueService.reverseOrder). A full refund also revokes the entitlement.
 */
const reverse = async (order, { ratio = 1, source = 'webhook' } = {}) => {
  const revenueService = require('./revenueService');
  const capped = Math.max(0, Math.min(1, ratio));

  let reversed = 0;
  let count = 0;
  if (capped > 0) {
    const [positives, prior] = await Promise.all([
      RevenueEvent.find({ order: order._id, kind: REVENUE_EVENT_KINDS.NOVEL_PURCHASE, attributedUsdMicros: { $gt: 0 } }),
      RevenueEvent.find({ order: order._id, attributedUsdMicros: { $lt: 0 } }).select('metadata attributedUsdMicros'),
    ]);
    const done = new Map();
    for (const row of prior) {
      const key = row.metadata && row.metadata.reversalOf ? String(row.metadata.reversalOf) : null;
      if (key) done.set(key, (done.get(key) || 0) + Math.abs(row.attributedUsdMicros));
    }
    const round = order.refundedUsdCents || 0;
    for (const row of positives) {
      const target = Math.round(row.attributedUsdMicros * capped);
      const share = Math.min(target, row.attributedUsdMicros) - (done.get(String(row._id)) || 0);
      if (share <= 0) continue;
      const written = await revenueService.record({
        chapter: row.chapter,
        novel: row.novel,
        chapterNumber: row.chapterNumber,
        user: row.user,
        kind: REVENUE_EVENT_KINDS.REFUND,
        source: row.source,
        creditsSpent: 0,
        attributedUsdMicros: -share,
        grantFundedCredits: 0,
        order: order._id,
        idempotencyKey: `refund:${order._id}:${row._id}:${round}`,
        attribution: { author: row.author, authorName: row.authorName },
        creditsPerUsd: row.creditsPerUsdAtEvent,
        metadata: { reversalOf: row._id, ratio: capped, refundedUsdCents: round },
      });
      if (written) {
        reversed += share;
        count += 1;
      }
    }
  }

  let revoked = false;
  if (capped >= 1) {
    await releaseClaim(order);
    const result = await NovelAccess.updateOne(
      { order: order._id, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    revoked = (result.modifiedCount || 0) > 0;
    if (revoked) order.log('novel_access_revoked', source, {});
  }

  return { reversed, events: count, revoked };
};

module.exports = {
  resolvePriceUsdCents,
  ownsNovel,
  offerFor,
  quote,
  createOrder,
  allocate,
  fulfil,
  reverse,
  claimForCapture,
  releaseClaim,
  releaseClaimIfNotCaptured,
  NOVEL_SOURCE,
};
