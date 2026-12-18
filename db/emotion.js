// EngageBot's research database (EngageBot_Emotion). Collections mirror Zhang's Emotion_Data
// format so the two projects can be merged later, but EngageBot never writes to Emotion_Data itself.
//
// Two copies can be kept:
//   OWN_EMOTION_MONGO_URI  EngageBot's own cluster. When set, it is the main copy: uploads,
//                          reports and teacher corrections all use it.
//   EMOTION_MONGO_URI      Zhang's cluster. When OWN_EMOTION_MONGO_URI is set, this becomes a
//                          copy that services/emotionMirror.js keeps up to date. When it is not
//                          set, this is the only copy (the original setup).
//
// Kept apart from the main EngageBot connection so research data never mixes with app data,
// and so an outage on either research cluster does not take the EngageBot API down.
const mongoose = require('mongoose');

const dbName = process.env.EMOTION_DB_NAME || 'EngageBot_Emotion';
const ownUri = process.env.OWN_EMOTION_MONGO_URI;
const zhangUri = process.env.EMOTION_MONGO_URI;

const primaryUri = ownUri || zhangUri;
const mirrorUri = ownUri ? zhangUri : undefined;

const options = {
  dbName,
  autoIndex: false,     // indexes are created on purpose, by scripts/createEmotionIndexes.js
  autoCreate: false,    // collections are created on first insert only
  bufferCommands: false, // fail fast instead of queueing writes while disconnected
};

function open(conn, uri, label) {
  conn.openUri(uri, options)
    .then(() => console.log(`${dbName} connected (${label})`))
    .catch(err => console.error(`${dbName} connection failed (${label}):`, err.message));
}

const emotionConn = mongoose.createConnection();
emotionConn.isReady = () => emotionConn.readyState === 1;
emotionConn.label = ownUri ? 'EngageBot cluster' : "Zhang's cluster";

// Zhang's copy, only when EngageBot also has its own. Written with the plain driver, so no models.
const mirrorConn = mirrorUri ? mongoose.createConnection() : null;
if (mirrorConn) mirrorConn.isReady = () => mirrorConn.readyState === 1;

if (!primaryUri) {
  console.warn('Neither OWN_EMOTION_MONGO_URI nor EMOTION_MONGO_URI is set — research ingestion is disabled');
} else {
  open(emotionConn, primaryUri, emotionConn.label);
  if (mirrorConn) {
    if (mirrorUri === ownUri) console.warn('OWN_EMOTION_MONGO_URI and EMOTION_MONGO_URI are the same — the copy to Zhang will do nothing');
    open(mirrorConn, mirrorUri, "Zhang's cluster, copy");
  } else if (ownUri) {
    console.warn("EMOTION_MONGO_URI not set — research data is kept on EngageBot's cluster only");
  }
}

emotionConn.mirror = mirrorConn;

module.exports = emotionConn;
