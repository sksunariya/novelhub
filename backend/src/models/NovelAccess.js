const mongoose = require('mongoose');

// A reader who bought a whole novel.
//
// Separate from ChapterAccess on purpose: a full-novel purchase covers chapters
// that do not exist yet, so it cannot be expressed as one row per chapter.
// Access checks treat a live row here as owning every chapter of the novel.
//
// The unique (user, novel) index is the double-fulfilment guard, the same way
// ChapterAccess's index guards a double unlock.
const novelAccessSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    novel: { type: mongoose.Schema.Types.ObjectId, ref: 'Novel', required: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
    priceUsdCents: { type: Number, default: 0 },
    purchasedAt: { type: Date, default: Date.now },
    // Set when the order is fully refunded or reversed. Kept rather than
    // deleted so support can see the history.
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

novelAccessSchema.index({ user: 1, novel: 1 }, { unique: true });
novelAccessSchema.index({ order: 1 }, { sparse: true });

module.exports = mongoose.model('NovelAccess', novelAccessSchema);
