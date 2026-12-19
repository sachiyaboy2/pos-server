import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
dotenv.config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
  quiet: true,
});
export function config() {
  const secret = process.env.JWT_SECRET || "";
  if (secret.length < 32 || secret.startsWith("replace-this"))
    throw new Error(
      "Set JWT_SECRET to a unique random string (32+ characters) in server/.env",
    );
  return {
    secret,
    origin: process.env.CLIENT_ORIGIN || "http://localhost:5173",
    production: process.env.NODE_ENV === "production",
    mongo:
      process.env.MONGODB_URI ||
      "mongodb://127.0.0.1:27017/valyza?replicaSet=rs0",
    port: Number(process.env.PORT || 5000),
  };
}
