const mongoose = require('mongoose');

const chatTurnSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'model'], required: true },
    text: { type: String, required: true, maxlength: 8000 },
    detectedLanguage: { type: String, default: 'en' },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const chatSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    title: { type: String, default: 'New Conversation', maxlength: 140 },
    messages: { type: [chatTurnSchema], default: [] },
    lastActiveAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// Auto-expire inactive chat sessions after 30 days to protect MongoDB Atlas storage
chatSessionSchema.index({ lastActiveAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

module.exports = mongoose.model('ChatSession', chatSessionSchema);
