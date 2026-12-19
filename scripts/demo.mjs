// Temporary local demo only. Data disappears when stopped; no external services required.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import { randomBytes } from "node:crypto";
const repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
process.env.MONGODB_URI = repl.getUri("valyza_demo");
process.env.JWT_SECRET = randomBytes(48).toString("hex");
process.env.CLIENT_ORIGIN =
  process.env.CLIENT_ORIGIN || "http://localhost:5173";
process.env.NODE_ENV = "development";
const { initModels } = await import("../src/models.js");
const { seed } = await import("../src/seed.js");
const { createApp } = await import("../src/app.js");
await mongoose.connect(process.env.MONGODB_URI);
await initModels();
await seed("ValyzaDemo!2026");
const port = Number(process.env.PORT || 5000);
const server = createApp().listen(port, "127.0.0.1", () =>
  console.log(
    `Temporary demo API ready on http://127.0.0.1:${port}\nRun npm run dev in the frontend client folder in another terminal (default setup).\nOwner: owner@demo.valyza.local | Cashier: cashier@demo.valyza.local | Admin: admin@valyza.local\nPassword for demo accounts: ValyzaDemo!2026\nAll demo data disappears when this process stops.`,
  ),
);
for (const sig of ["SIGINT", "SIGTERM"])
  process.on(sig, () =>
    server.close(async () => {
      await mongoose.disconnect();
      await repl.stop();
      process.exit(0);
    }),
  );

