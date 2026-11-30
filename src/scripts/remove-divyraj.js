import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(process.cwd(), "tanker-backend/.env") });

import { User } from "../models/user.model.js";

async function removeUser() {
  const uri = process.env.MONGODB_URI;
  console.log("Connecting to MongoDB URI...");
  await mongoose.connect(uri);
  const res = await User.deleteOne({ email: "admin@gmail.com" });
  console.log("Deleted count:", res.deletedCount);
  const remaining = await User.find({}, "email displayName role").lean();
  console.log("Remaining users:", remaining);
  await mongoose.disconnect();
}

removeUser().catch(console.error);
