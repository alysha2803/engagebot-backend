require('dotenv').config();
require('./db/dns');
const mongoose = require('mongoose');
const app = require('./app');
const emotionMirror = require('./services/emotionMirror');

mongoose.connect(process.env.MONGO_URI)
  .then(() => {
    console.log('MongoDB connected');
    const port = process.env.PORT || 5000;
    app.listen(port, () => console.log(`EngageBot API running on port ${port}`));
    emotionMirror.start(); // copies research data to Zhang's cluster, when set up
  })
  .catch(err => {
    console.error('MongoDB connection failed:', err.message);
    process.exit(1);
  });
