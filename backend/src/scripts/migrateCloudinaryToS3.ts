/**
 * Copy legacy Cloudinary and local upload files into the private S3 bucket.
 *
 * Dry-run (default, no writes):
 *   npm run migrate:s3:dry-run
 *
 * Apply (updates MongoDB only after the uploaded object size matches):
 *   npm run migrate:s3
 *
 * Resume is automatic. Completed ids are stored in .migrate-s3-checkpoint.json.
 * Rollback restores previous MongoDB fields from .migrate-s3-rollback.json and does not delete S3 objects:
 *   npx tsx src/scripts/migrateCloudinaryToS3.ts --rollback
 *
 * This script never deletes the source file or Cloudinary asset.
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { connectDB } from "../config/db.js";
import { Company } from "../models/Company.js";
import { User } from "../models/User.js";
import { AssessmentSession } from "../models/AssessmentSession.js";
import { s3Service } from "../services/s3.service.js";
import mongoose from "mongoose";

const checkpointPath = path.resolve(process.cwd(), ".migrate-s3-checkpoint.json");
const rollbackPath = path.resolve(process.cwd(), ".migrate-s3-rollback.json");

type Checkpoint = { completed: string[] };
type RollbackRow = {
  id: string;
  collection: "companies" | "users" | "assessments";
  previousUrl?: string;
  previousPublicId?: string;
  previousS3Key?: string;
  questionId?: string;
  newKey: string;
};

function loadJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function saveJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function isLegacyRemote(url?: string | null): boolean {
  if (!url) return false;
  if (url.includes("X-Amz-Signature")) return false;
  return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("/uploads/");
}

async function readSource(url: string): Promise<Buffer | null> {
  if (url.startsWith("/uploads/") || url.includes("/uploads/")) {
    const name = decodeURIComponent(url.split("/uploads/").pop() || "");
    const localPath = path.join(s3Service.getUploadsDir(), name.replace(/\//g, path.sep));
    const flat = path.join(s3Service.getUploadsDir(), path.basename(name));
    const candidate = fs.existsSync(localPath) ? localPath : flat;
    if (!fs.existsSync(candidate)) return null;
    return fs.promises.readFile(candidate);
  }
  const response = await fetch(url);
  if (!response.ok) return null;
  return Buffer.from(await response.arrayBuffer());
}

async function copyVerified(key: string, body: Buffer, contentType: string, apply: boolean) {
  const sha256 = crypto.createHash("sha256").update(body).digest("hex");
  if (!apply) return { sha256, bytes: body.length };
  await s3Service.putObject(key, body, contentType);
  const head = await s3Service.headObject(key);
  if (head.contentLength !== body.length) {
    throw new Error(`Size mismatch for ${key}: uploaded ${body.length}, stored ${head.contentLength}`);
  }
  return { sha256, bytes: body.length };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const rollback = process.argv.includes("--rollback");
  const dryRun = !apply && !rollback;

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is required");
  }
  if ((apply || dryRun) && !s3Service.isConfigured()) {
    throw new Error("Set AWS_REGION and AWS_S3_BUCKET_NAME before running the migration");
  }

  await connectDB();
  const checkpoint = loadJson<Checkpoint>(checkpointPath, { completed: [] });
  const done = new Set(checkpoint.completed);
  const rollbackRows = loadJson<RollbackRow[]>(rollbackPath, []);

  if (rollback) {
    for (const row of rollbackRows) {
      if (row.collection === "companies") {
        await Company.updateOne(
          { _id: row.id },
          { $set: { logo: { url: row.previousUrl, publicId: row.previousPublicId } } }
        );
      } else if (row.collection === "users") {
        await User.updateOne(
          { _id: row.id },
          { $set: { avatar: { url: row.previousUrl, publicId: row.previousPublicId } } }
        );
      } else if (row.questionId) {
        await AssessmentSession.updateOne(
          { _id: row.id, "answers.questionId": row.questionId },
          {
            $set: {
              "answers.$.evidenceAttachmentUrl": row.previousUrl,
              "answers.$.s3Key": row.previousS3Key,
            },
          }
        );
      }
      console.log(`[rollback] restored ${row.collection} ${row.id} ${row.questionId || ""}`.trim());
    }
    await mongoose.disconnect();
    return;
  }

  let planned = 0;
  let copied = 0;
  let skipped = 0;

  const companies = await Company.find({ "logo.url": { $exists: true, $ne: "" } }).select("logo");
  for (const company of companies) {
    const id = `company:${company._id.toString()}`;
    const url = company.logo?.url;
    if (done.has(id) || !isLegacyRemote(url) || s3Service.isManagedObjectKey(company.logo?.publicId)) {
      skipped += 1;
      continue;
    }
    planned += 1;
    const key = `images/organizations/${company._id.toString()}/migrated_${crypto.randomBytes(4).toString("hex")}.bin`;
    const body = await readSource(url!);
    if (!body) {
      console.warn(`[migrate] missing source for ${id}`);
      continue;
    }
    const verified = await copyVerified(key, body, "application/octet-stream", apply);
    console.log(`[migrate] ${dryRun ? "dry-run" : "copied"} ${id} ${verified.bytes} bytes sha256=${verified.sha256}`);
    if (apply) {
      rollbackRows.push({
        id: company._id.toString(),
        collection: "companies",
        previousUrl: url,
        previousPublicId: company.logo?.publicId,
        newKey: key,
      });
      await Company.updateOne({ _id: company._id }, { $set: { "logo.publicId": key }, $unset: { "logo.url": "" } });
      done.add(id);
      checkpoint.completed = Array.from(done);
      saveJson(checkpointPath, checkpoint);
      saveJson(rollbackPath, rollbackRows);
      copied += 1;
    }
  }

  const users = await User.find({ "avatar.url": { $exists: true, $ne: "" } }).select("avatar");
  for (const user of users) {
    const id = `user:${user._id.toString()}`;
    const url = user.avatar?.url;
    if (done.has(id) || !isLegacyRemote(url) || s3Service.isManagedObjectKey(user.avatar?.publicId)) {
      skipped += 1;
      continue;
    }
    planned += 1;
    const key = `images/users/${user._id.toString()}/migrated_${crypto.randomBytes(4).toString("hex")}.bin`;
    const body = await readSource(url!);
    if (!body) {
      console.warn(`[migrate] missing source for ${id}`);
      continue;
    }
    const verified = await copyVerified(key, body, "application/octet-stream", apply);
    console.log(`[migrate] ${dryRun ? "dry-run" : "copied"} ${id} ${verified.bytes} bytes sha256=${verified.sha256}`);
    if (apply) {
      rollbackRows.push({
        id: user._id.toString(),
        collection: "users",
        previousUrl: url,
        previousPublicId: user.avatar?.publicId,
        newKey: key,
      });
      await User.updateOne({ _id: user._id }, { $set: { "avatar.publicId": key }, $unset: { "avatar.url": "" } });
      done.add(id);
      checkpoint.completed = Array.from(done);
      saveJson(checkpointPath, checkpoint);
      saveJson(rollbackPath, rollbackRows);
      copied += 1;
    }
  }

  const sessions = await AssessmentSession.find({
    "answers.evidenceAttachmentUrl": { $exists: true, $ne: "" },
  }).select("answers");
  for (const session of sessions) {
    for (const answer of session.answers || []) {
      const id = `evidence:${session._id.toString()}:${answer.questionId}`;
      if (done.has(id) || !isLegacyRemote(answer.evidenceAttachmentUrl) || s3Service.isManagedObjectKey(answer.s3Key)) {
        skipped += 1;
        continue;
      }
      planned += 1;
      const key = `evidence/${session.companyId?.toString() || "unknown"}/${session._id.toString()}/${answer.questionId}/migrated_${crypto.randomBytes(4).toString("hex")}`;
      const body = await readSource(answer.evidenceAttachmentUrl!);
      if (!body) {
        console.warn(`[migrate] missing source for ${id}`);
        continue;
      }
      const verified = await copyVerified(key, body, "application/octet-stream", apply);
      console.log(`[migrate] ${dryRun ? "dry-run" : "copied"} ${id} ${verified.bytes} bytes sha256=${verified.sha256}`);
      if (apply) {
        rollbackRows.push({
          id: session._id.toString(),
          collection: "assessments",
          questionId: answer.questionId,
          previousUrl: answer.evidenceAttachmentUrl,
          previousS3Key: answer.s3Key,
          newKey: key,
        });
        await AssessmentSession.updateOne(
          { _id: session._id, "answers.questionId": answer.questionId },
          { $set: { "answers.$.s3Key": key }, $unset: { "answers.$.evidenceAttachmentUrl": "" } }
        );
        done.add(id);
        checkpoint.completed = Array.from(done);
        saveJson(checkpointPath, checkpoint);
        saveJson(rollbackPath, rollbackRows);
        copied += 1;
      }
    }
  }

  console.log(
    `[migrate] ${dryRun ? "dry-run complete" : "apply complete"} planned=${planned} copied=${copied} skipped=${skipped}. Source files were not deleted.`
  );
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error("[migrate] failed:", err instanceof Error ? err.message : err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
