import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import { User } from "../models/user.model.js";

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  const users = await User.find({}, "email displayName role status mustChangePassword").lean();
  console.log("ALL USERS IN DB:");
  console.log(JSON.stringify(users, null, 2));
  await mongoose.disconnect();
}

run().catch(console.error);
