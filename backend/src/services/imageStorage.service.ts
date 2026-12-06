import crypto from "crypto";
import { s3Service, StorageUnavailableError } from "./s3.service.js";

export type ImageAssetKind = "org-logo" | "user-avatar";

export interface StoredImageResult {
  /** Short-lived preview URL. Do not persist. */
  url: string;
  /** Permanent S3 object key. Persist this in publicId. */
  publicId: string;
  s3Key: string;
  bytes: number;
  format?: string;
}

export class ImageStorageNotConfiguredError extends Error {
  code = "STORAGE_NOT_CONFIGURED";
  constructor() {
    super(
      "Image storage is not configured. Set STORAGE_DRIVER=s3, AWS_REGION, and AWS_S3_BUCKET_NAME. On EC2, omit access keys so the instance role is used."
    );
    this.name = "ImageStorageNotConfiguredError";
  }
}

function safeEntitySlug(entityId: string): string {
  return entityId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "unknown";
}

function keyFor(kind: ImageAssetKind, entityId: string): string {
  const folder = kind === "org-logo" ? "images/organizations" : "images/users";
  const stamp = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  return `${folder}/${safeEntitySlug(entityId)}/${stamp}.jpg`;
}

export async function uploadImageBuffer(params: {
  buffer: Buffer;
  kind: ImageAssetKind;
  entityId: string;
  mimeType: string;
}): Promise<StoredImageResult> {
  if (!s3Service.isConfigured() && process.env.STORAGE_DRIVER === "s3") {
    throw new ImageStorageNotConfiguredError();
  }
  if (!s3Service.isConfigured()) {
    throw new ImageStorageNotConfiguredError();
  }
  const s3Key = keyFor(params.kind, params.entityId);
  try {
    await s3Service.putObject(s3Key, params.buffer, params.mimeType || "image/jpeg");
    const head = await s3Service.headObject(s3Key);
    if (head.contentLength !== params.buffer.length) {
      throw new Error("Uploaded image size did not match the source buffer");
    }
  } catch (err) {
    if (err instanceof StorageUnavailableError || err instanceof ImageStorageNotConfiguredError) throw err;
    throw err;
  }
  const url = await s3Service.getPresignedDownloadUrl(s3Key, 3600);
  return {
    url,
    publicId: s3Key,
    s3Key,
    bytes: params.buffer.length,
    format: "jpg",
  };
}

/**
 * Deletes a replaced image only when it is an object key this service created.
 * Cloudinary public IDs and external URLs are left in place.
 */
export async function deleteStoredImage(publicId: string): Promise<void> {
  if (!s3Service.isManagedObjectKey(publicId) || !publicId.startsWith("images/")) return;
  await s3Service.deleteObject(publicId);
}

export async function signStoredImage<T extends { url?: string; publicId?: string } | null | undefined>(
  asset: T
): Promise<T> {
  if (!asset?.publicId || !s3Service.isManagedObjectKey(asset.publicId)) return asset;
  if (!s3Service.isConfigured()) return asset;
  const url = await s3Service.getPresignedDownloadUrl(asset.publicId, 3600);
  return { ...asset, url };
}

export function isExpiringUrl(value?: string | null): boolean {
  if (!value) return false;
  return value.includes("X-Amz-Algorithm") || value.includes("X-Amz-Signature");
}
