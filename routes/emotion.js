const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const emotionConn = require('../db/emotion');
const SessionReport = require('../models/SessionReport');
const {
  Segment, SegmentModality, VoiceFeature, OpenFaceFeature, PoseFeature, Transcript, FaceLandmark, EmotionPrediction,
} = require('../models/emotion');
const { verifyDroid } = require('../middleware/droidAuth');
const { verifyToken, verifyDroidOrToken, adminOnly, isTeacher, canAccessClass } = require('../middleware/auth');
const { summarizeSession } = require('../services/sessionSummary');
const mirror = require('../services/emotionMirror');
const sendError = require('../utils/sendError');

// Optional per-segment feature blocks and the collection each one is written to
const FEATURE_MODELS = {
  modalities: SegmentModality,
  voice: VoiceFeature,
  openface: OpenFaceFeature,
  pose: PoseFeature,
  transcript: Transcript,
  landmarks: FaceLandmark,
  prediction: EmotionPrediction,
};

const FREE_TIER_BYTES = 512 * 1024 * 1024;

function requireEmotionDb(req, res, next) {
  if (!emotionConn.isReady()) {
    return res.status(503).json({ message: 'Research database unavailable' });
  }
  next();
}

// session_id is the id of the class's SessionReport, which is how a session is tied to a class.
async function canAccessSession(req, sessionId) {
  if (!isTeacher(req)) return true;
  if (!mongoose.isValidObjectId(sessionId)) return false;
  const report = await SessionReport.findById(sessionId, 'classGroup').lean();
  return Boolean(report) && canAccessClass(req, report.classGroup);
}

// POST /api/emotion/segments — written by droid/feature pipeline
// Body: { segment: {...}, modalities?, voice?, openface?, pose?, transcript?, landmarks?, prediction? }
// EngageBot droids never send transcript (the mic only measures noise level).
// All documents for one segment are written in a single transaction: all or nothing.
// When EngageBot has its own research cluster, the segment is also queued in the same transaction
// and copied to Zhang's cluster in the background (services/emotionMirror.js).
router.post('/segments', verifyDroid, async (req, res) => {
  if (!emotionConn.isReady()) {
    return res.status(503).json({ message: 'Research database unavailable' });
  }

  const { segment, ...features } = req.body || {};
  if (!segment || typeof segment !== 'object') {
    return res.status(400).json({ message: 'segment object required' });
  }

  const unknown = Object.keys(features).filter(k => !FEATURE_MODELS[k]);
  if (unknown.length) {
    return res.status(400).json({ message: `Unknown feature blocks: ${unknown.join(', ')}` });
  }

  for (const [key, block] of Object.entries(features)) {
    if (block?.segment_id && block.segment_id !== segment.segment_id) {
      return res.status(400).json({ message: `${key}.segment_id does not match segment.segment_id` });
    }
  }

  // Reject unknown fields here: Zhang's format has a field named `schema`, which makes Mongoose's
  // strict:'throw' crash with a TypeError instead of a clean StrictModeError.
  for (const [key, block] of [['segment', segment], ...Object.entries(features)]) {
    if (!block) continue;
    const Model = key === 'segment' ? Segment : FEATURE_MODELS[key];
    const extra = Object.keys(block).filter(f => Model.schema.pathType(f) === 'adhocOrUndefined');
    if (extra.length) {
      return res.status(400).json({ message: `${key}: unknown fields ${extra.join(', ')}` });
    }
  }

  try {
    // If the droid sends an EngageBot SessionReport id as session_id, take the start time from it
    if (!segment.session_start_time && mongoose.isValidObjectId(segment.session_id)) {
      const report = await SessionReport.findById(segment.session_id, 'startedAt').lean();
      if (report?.startedAt) segment.session_start_time = report.startedAt;
    }

    const written = ['segment'];
    const dbSession = await emotionConn.startSession();
    try {
      await dbSession.withTransaction(async () => {
        await Segment.create([segment], { session: dbSession });
        for (const [key, block] of Object.entries(features)) {
          if (!block) continue;
          await FEATURE_MODELS[key].create([{ ...block, segment_id: segment.segment_id }], { session: dbSession });
          written.push(key);
        }
        await mirror.queueSegment(segment.segment_id, dbSession);
      });
    } finally {
      await dbSession.endSession();
    }

    res.status(201).json({ segment_id: segment.segment_id, written });
    mirror.kick();
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ message: `Segment ${segment.segment_id} already exists` });
    }
    if (['ValidationError', 'StrictModeError', 'CastError'].includes(err.name)) {
      return res.status(400).json({ message: err.message });
    }
    sendError(res, err);
  }
});

// GET /api/emotion/sessions/:sessionId
// Every segment of a class session with its emotion prediction and noise level, in time order.
router.get('/sessions/:sessionId', verifyToken, requireEmotionDb, async (req, res) => {
  try {
    if (!(await canAccessSession(req, req.params.sessionId))) {
      return res.status(403).json({ message: 'You are not assigned to this class' });
    }
    const segments = await Segment.find({ session_id: req.params.sessionId })
      .sort({ start_offset_sec: 1 }).lean();
    const ids = segments.map(s => s.segment_id);

    const [predictions, noise] = await Promise.all([
      EmotionPrediction.find({ segment_id: { $in: ids } }).lean(),
      VoiceFeature.find({ segment_id: { $in: ids } }, 'segment_id energy_mean energy_std pause_ratio').lean(),
    ]);
    const predictionBySegment = new Map(predictions.map(p => [p.segment_id, { ...p, _id: undefined }]));
    const noiseBySegment = new Map(noise.map(n => [n.segment_id, { ...n, _id: undefined, segment_id: undefined }]));

    res.json({
      session_id: req.params.sessionId,
      segments: segments.map(s => ({
        ...s,
        _id: undefined,
        prediction: predictionBySegment.get(s.segment_id) || null,
        noise: noiseBySegment.get(s.segment_id) || null,
      })),
    });
  } catch (err) {
    sendError(res, err);
  }
});

// POST /api/emotion/sessions/:sessionId/summarize
// Writes the session's results into its SessionReport, so dashboards can show them.
// Body: { complete?: true } also marks the session as completed.
router.post('/sessions/:sessionId/summarize', verifyDroidOrToken, requireEmotionDb, async (req, res) => {
  try {
    const { sessionId } = req.params;
    if (!mongoose.isValidObjectId(sessionId)) return res.status(404).json({ message: 'Session report not found' });
    if (!(await canAccessSession(req, sessionId))) {
      return res.status(403).json({ message: 'You are not assigned to this class' });
    }
    const report = await summarizeSession(sessionId, { complete: req.body?.complete === true });
    if (!report) return res.status(404).json({ message: 'Session report not found' });
    res.json(report.toPublic());
  } catch (err) {
    sendError(res, err);
  }
});

// PATCH /api/emotion/predictions/:segmentId/label
// Teacher corrects (or clears, with null) the predicted emotion for one student segment.
router.patch('/predictions/:segmentId/label', verifyToken, requireEmotionDb, async (req, res) => {
  try {
    const { label } = req.body || {};
    if (label !== null && (typeof label !== 'string' || !label.trim())) {
      return res.status(400).json({ message: 'label must be a non-empty string or null' });
    }
    const segment = await Segment.findOne({ segment_id: req.params.segmentId }, 'session_id').lean();
    if (segment && !(await canAccessSession(req, segment.session_id))) {
      return res.status(403).json({ message: 'You are not assigned to this class' });
    }
    const prediction = await EmotionPrediction.findOneAndUpdate(
      { segment_id: req.params.segmentId },
      { teacher_label: label === null ? null : label.trim() },
      { new: true },
    ).lean();
    if (!prediction) return res.status(404).json({ message: 'Prediction not found' });
    await mirror.queueLabel(req.params.segmentId);
    res.json({ ...prediction, _id: undefined });
    mirror.kick();
  } catch (err) {
    sendError(res, err);
  }
});

async function storageOf(conn, cluster) {
  const stats = await conn.db.stats();
  const usedBytes = stats.dataSize + stats.indexSize;
  return {
    cluster,
    database: conn.name,
    dataSizeBytes: stats.dataSize,
    indexSizeBytes: stats.indexSize,
    usedBytes,
    freeTierLimitBytes: FREE_TIER_BYTES,
    percentOfFreeTier: Math.round((usedBytes / FREE_TIER_BYTES) * 1000) / 10,
  };
}

// GET /api/emotion/storage
// Size of the EngageBot research database against the Atlas free tier (512 MB), plus the copy on
// Zhang's cluster and how much is still waiting to be copied there, when that copy is set up.
// The limit is shared with everything else on the same cluster, so treat these as lower bounds.
router.get('/storage', verifyToken, adminOnly, requireEmotionDb, async (req, res) => {
  try {
    const main = await storageOf(emotionConn, emotionConn.label);
    const copy = mirror.isEnabled()
      ? {
          ...(mirror.isConnected() ? await storageOf(emotionConn.mirror, "Zhang's cluster") : { cluster: "Zhang's cluster", connected: false }),
          ...(await mirror.status()),
        }
      : null;
    // The main copy's figures stay at the top level, as before.
    res.json({ ...main, zhangCopy: copy });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
