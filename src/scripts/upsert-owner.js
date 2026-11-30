import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import { User } from "../models/user.model.js";
import { hashPassword } from "../utils/security.js";

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  const email = "admin@gmail.com";
  const defaultPassword = "Admin@123";
  const passwordHash = await hashPassword(defaultPassword);

  const user = await User.findOneAndUpdate(
    { email },
    {
      $set: {
        displayName: "Divyraj (Owner Admin)",
        email,
        role: "owner_admin",
        status: "active",
        passwordHash,
        mustChangePassword: false,
        mfaEnabled: false,
      },
    },
    { upsert: true, new: true }
  );

  console.log("Upserted user:", user.email, "Role:", user.role, "Status:", user.status);
  await mongoose.disconnect();
}

run().catch(console.error);
