// Creates the unique segment_id indexes in the EngageBot research database, so a droid resending
// a segment gets a 409 instead of a duplicate. When EngageBot also copies its research data to
// Zhang's cluster, the same indexes are created there too. Safe to re-run:
//   npm run create-emotion-indexes

require('dotenv').config();
require('../db/dns');
const emotionConn = require('../db/emotion');
const models = require('../models/emotion');
const MirrorJob = require('../models/emotion/MirrorJob');

async function main() {
  await emotionConn.asPromise();
  console.log(`Main copy (${emotionConn.label}):`);
  for (const [name, Model] of Object.entries({ ...models, MirrorJob })) {
    await Model.createIndexes();
    console.log(`  Indexes ready: ${name} (${Model.collection.name})`);
  }

  if (emotionConn.mirror) {
    await emotionConn.mirror.asPromise();
    console.log("Copy (Zhang's cluster):");
    for (const [name, Model] of Object.entries(models)) {
      await emotionConn.mirror.db.collection(Model.collection.collectionName)
        .createIndex({ segment_id: 1 }, { unique: true });
      console.log(`  Indexes ready: ${name} (${Model.collection.collectionName})`);
    }
  }
  process.exit(0);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
