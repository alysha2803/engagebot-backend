// Keeps the copy of EngageBot's research data on Zhang's cluster up to date.
//
// EngageBot's own cluster is the main copy. Every upload and teacher correction is first saved
// there together with a job in `mirror_queue`, so nothing is lost if Zhang's cluster is down,
// full or unreachable. This service then copies the documents across, and retries failed jobs
// with a growing delay (1 min, 2, 4 ... up to 1 hour) until they succeed.
//
// Copies keep the same _id and segment_id as the main copy, so copying twice does nothing.
const emotionConn = require('../db/emotion');
const MirrorJob = require('../models/emotion/MirrorJob');
const dataModels = require('../models/emotion');

const BATCH = 200;                 // jobs per run
const LEASE_MS = 5 * 60 * 1000;    // a claimed job is left alone this long, in case a run dies
const MAX_DELAY_MS = 60 * 60 * 1000;

const mirrorConn = emotionConn.mirror;

function isEnabled() {
  return Boolean(mirrorConn);
}

function isConnected() {
  return Boolean(mirrorConn?.isReady());
}

// Queues a new segment for copying. Pass the upload's transaction session, so the job is saved
// if and only if the segment is.
async function queueSegment(segmentId, session) {
  if (!isEnabled()) return;
  const now = new Date();
  await MirrorJob.create([{ kind: 'segment', segment_id: segmentId, queuedAt: now, nextAttemptAt: now }], { session });
}

// Queues a teacher correction for copying. Re-queuing an existing job resets its timer and marks
// it as changed, so a run already copying the older label will not delete the job.
async function queueLabel(segmentId) {
  if (!isEnabled()) return;
  const now = new Date();
  await MirrorJob.updateOne(
    { kind: 'label', segment_id: segmentId },
    { $set: { queuedAt: now, nextAttemptAt: now } },
    { upsert: true },
  );
}

function isDuplicateOnly(err) {
  const writeErrors = [].concat(err.writeErrors ?? []);
  if (writeErrors.length) return writeErrors.every(e => e.code === 11000);
  return err.code === 11000;
}

async function copySegment(segmentId) {
  for (const Model of Object.values(dataModels)) {
    const docs = await Model.find({ segment_id: segmentId }).lean();
    if (!docs.length) continue;
    try {
      await mirrorConn.db.collection(Model.collection.collectionName).insertMany(docs, { ordered: false });
    } catch (err) {
      if (!isDuplicateOnly(err)) throw err; // already copied by an earlier attempt
    }
  }
}

async function copyLabel(segmentId) {
  const { EmotionPrediction } = dataModels;
  const prediction = await EmotionPrediction.findOne({ segment_id: segmentId }, 'teacher_label').lean();
  if (!prediction) return; // nothing to copy
  const result = await mirrorConn.db.collection(EmotionPrediction.collection.collectionName)
    .updateOne({ segment_id: segmentId }, { $set: { teacher_label: prediction.teacher_label ?? null } });
  if (result.matchedCount === 0) throw new Error('prediction not copied to Zhang\'s cluster yet');
}

function cleanError(err) {
  return String(err?.message || err).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>').slice(0, 300);
}

async function runOnce() {
  if (!isConnected() || !emotionConn.isReady()) return { copied: 0, failed: 0 };
  let copied = 0;
  let failed = 0;

  while (copied + failed < BATCH) {
    const now = new Date();
    const job = await MirrorJob.findOneAndUpdate(
      { nextAttemptAt: { $lte: now } },
      { $set: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) } },
      { sort: { kind: -1, queuedAt: 1 }, new: true }, // segments before labels, oldest first
    ).lean();
    if (!job) break;

    try {
      if (job.kind === 'segment') await copySegment(job.segment_id);
      else await copyLabel(job.segment_id);
      // Only delete if nobody re-queued it meanwhile; otherwise it runs again with the new data.
      await MirrorJob.deleteOne({ _id: job._id, queuedAt: job.queuedAt });
      copied++;
    } catch (err) {
      const attempts = (job.attempts || 0) + 1;
      const delay = Math.min(60 * 1000 * 2 ** (attempts - 1), MAX_DELAY_MS);
      await MirrorJob.updateOne(
        { _id: job._id },
        { $set: { attempts, lastError: cleanError(err), nextAttemptAt: new Date(Date.now() + delay) } },
      );
      failed++;
      console.error(`Copy to Zhang's cluster failed (${job.kind} ${job.segment_id}, attempt ${attempts}):`, cleanError(err));
      break; // the cluster is probably unreachable; the next run tries again
    }
  }
  return { copied, failed };
}

// Runs are queued one after another, so awaiting this waits for any run already in progress.
let chain = Promise.resolve();
function processQueue() {
  if (!isEnabled()) return Promise.resolve({ copied: 0, failed: 0 });
  const run = chain.then(runOnce);
  chain = run.catch(err => console.error('Copy to Zhang\'s cluster stopped:', cleanError(err)));
  return run;
}

// Starts copying in the background without delaying the caller.
function kick() {
  if (isEnabled()) processQueue().catch(() => {});
}

let timer = null;
function start(intervalMs = 60 * 1000) {
  if (!isEnabled() || timer) return;
  timer = setInterval(kick, intervalMs);
  timer.unref();
  kick();
}

function stop() {
  clearInterval(timer);
  timer = null;
}

async function status() {
  if (!isEnabled()) return { configured: false };
  const [pending, failing, oldest, latestFailure] = await Promise.all([
    MirrorJob.countDocuments(),
    MirrorJob.countDocuments({ attempts: { $gt: 0 } }),
    MirrorJob.findOne({}, 'queuedAt', { sort: { queuedAt: 1 } }).lean(),
    MirrorJob.findOne({ attempts: { $gt: 0 } }, 'lastError', { sort: { nextAttemptAt: -1 } }).lean(),
  ]);
  return {
    configured: true,
    connected: isConnected(),
    pendingJobs: pending,       // waiting to be copied to Zhang's cluster
    failingJobs: failing,       // of those, how many have failed at least once
    oldestPendingAt: oldest?.queuedAt ?? null,
    lastError: latestFailure?.lastError ?? null,
  };
}

module.exports = { isEnabled, isConnected, queueSegment, queueLabel, processQueue, kick, start, stop, status };
