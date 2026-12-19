import mongoose from "mongoose";
import { config } from "./config.js";
import { initModels } from "./models.js";
import { createApp } from "./app.js";
import { startBackupScheduler, stopBackupScheduler } from "./backups.js";
import dns from "node:dns";

dns.setServers(["1.1.1.1", "8.8.8.8"]);
const cfg = config();
await mongoose.connect(cfg.mongo);
const hello = await mongoose.connection.db.admin().command({ hello: 1 });
if (!hello.setName && hello.msg !== "isdbgrid")
  throw new Error(
    "MongoDB replica set required. Use Atlas or the documented local replica set.",
  );
await initModels();
startBackupScheduler();
const server = createApp().listen(cfg.port, () =>
  console.log(`VALYZA POS API: http://localhost:${cfg.port}`),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopBackupScheduler();
    server.close(async () => {
      await mongoose.disconnect();
      process.exit(0);
    });
  });
