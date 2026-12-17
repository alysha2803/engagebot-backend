const mongoose = require('mongoose');
const emotionConn = require('../../db/emotion');

// Work still to be copied to Zhang's cluster. Kept on EngageBot's own cluster only, never copied.
// A job holds no research data, just which segment to copy; services/emotionMirror.js reads the
// current documents when it runs, so a retry always sends the latest version.
//   kind 'segment': copy the segment and all its feature documents
//   kind 'label':   copy the teacher's correction on the segment's prediction
const mirrorJobSchema = new mongoose.Schema({
  kind: { type: String, enum: ['segment', 'label'], required: true },
  segment_id: { type: String, required: true },
  queuedAt: { type: Date, required: true },      // changes when the job is queued again
  nextAttemptAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
  lastError: { type: String, default: null },
}, { versionKey: false });

mirrorJobSchema.index({ kind: 1, segment_id: 1 }, { unique: true });
mirrorJobSchema.index({ nextAttemptAt: 1 });

module.exports = emotionConn.model('MirrorJob', mirrorJobSchema, 'mirror_queue');
