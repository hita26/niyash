const mongoose = require('mongoose');

const aiQueryLogSchema = new mongoose.Schema(
  {
    query: { type: String, required: true, trim: true, maxlength: 500 },
    detectedLanguage: { type: String, default: 'en', trim: true },
    isPharma: { type: Boolean, default: false },
    matchedCount: { type: Number, default: 0 },
    usedFallback: { type: Boolean, default: false },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

// Auto-expire AI analytics logs after 60 days to protect storage
aiQueryLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 60 * 60 });
aiQueryLogSchema.index({ isPharma: 1, matchedCount: 1, createdAt: -1 });

module.exports = mongoose.model('AiQueryLog', aiQueryLogSchema);
