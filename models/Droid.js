const mongoose = require('mongoose');

const droidSchema = new mongoose.Schema({
  droidId: { type: String, unique: true },
  serialNumber: { type: String, required: true },
  assignedRoom: { type: String, default: 'Unassigned' },
  firmware: { type: String, default: 'v1.0.0' },
  battery: { type: Number, min: 0, max: 100, default: null }, // null = the droid has no battery reading
  lastPing: { type: String, default: 'Waiting for first ping…' },
  lastPingAt: { type: Date },
  status: { type: String, enum: ['active', 'inactive', 'offline'], default: 'inactive' },
  telemetryNotes: { type: String },  // the admin's own notes; heartbeats never change them
  // The droid's condition, as reported by its last heartbeat (see pi_stream_server.py)
  health: {
    cpuTempC: { type: Number },
    wifiSignalDbm: { type: Number },
    uptimeSec: { type: Number },
    underVoltage: { type: Boolean },  // the power supply is too weak, now or since boot
    cameraOk: { type: Boolean },
    micOk: { type: Boolean },
    inLesson: { type: Boolean },
    ipAddress: { type: String },
  },
}, { timestamps: true });

droidSchema.methods.toPublic = function () {
  const obj = this.toObject();
  obj.id = obj._id.toString();
  delete obj._id;
  delete obj.__v;
  return obj;
};

module.exports = mongoose.model('Droid', droidSchema);
