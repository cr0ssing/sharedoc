import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Config } from "./config.ts";

/**
 * Object layout:
 *   docs/{id}/v{n}/pages/{path}  rendered, policy-checked HTML (a converted PDF's without its pictures)
 *   docs/{id}/v{n}/pdf-images/{path}  a converted PDF's pictures and where they go (pdf/images.ts)
 *   docs/{id}/v{n}/src/{path}    original upload (a PDF's bytes)
 *   docs/{id}/snapshots/{commentId}/{uploadId}.jpg  snapshot picture of a root comment
 *   docs/{id}/images/{commentId}/{imageId}.jpg       image attached to a comment
 *   avatars/{userId}/{hash}      account avatar (fetched from the provider's picture claim)
 */
export interface Storage {
  ensureBucket(): Promise<void>;
  /** Throws unless the bucket is reachable with the configured credentials (health check). */
  ping(signal: AbortSignal): Promise<void>;
  put(key: string, body: string, contentType: string): Promise<void>;
  get(key: string): Promise<string | null>;
  /** Binary objects (avatars). */
  putBytes(key: string, body: Uint8Array, contentType: string): Promise<void>;
  getBytes(key: string): Promise<{ body: Uint8Array; contentType: string } | null>;
  /** An object as a stream (downloads), with its length when the store reports one. */
  getStream(key: string): Promise<{ body: ReadableStream<Uint8Array>; length: number | undefined } | null>;
  /** An object's length without its body (HEAD requests), or null when it does not exist. */
  head(key: string): Promise<{ length: number | undefined } | null>;
  /** Deletes every object under `prefix`; throws if any object could not be deleted. */
  deletePrefix(prefix: string): Promise<number>;
}

export const keys = {
  page: (docId: string, version: number, path: string) => `docs/${docId}/v${version}/pages/${path}`,
  source: (docId: string, version: number, path: string) => `docs/${docId}/v${version}/src/${path}`,
  pdfImages: (docId: string, version: number, path: string) => `docs/${docId}/v${version}/pdf-images/${path}`,
  doc: (docId: string) => `docs/${docId}/`,
  version: (docId: string, version: number) => `docs/${docId}/v${version}/`,
  snapshot: (docId: string, commentId: string, uploadId: string) =>
    `docs/${docId}/snapshots/${commentId}/${uploadId}.jpg`,
  image: (docId: string, commentId: string, imageId: string) =>
    `docs/${docId}/images/${commentId}/${imageId}.jpg`,
  avatar: (userId: string, contentHash: string) => `avatars/${userId}/${contentHash}`,
  avatars: (userId: string) => `avatars/${userId}/`,
};

export function createStorage(cfg: Config["s3"]): Storage {
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: cfg.forcePathStyle,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // RustFS / MinIO don't need the newer default checksum headers
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  const Bucket = cfg.bucket;

  return {
    async ensureBucket() {
      try {
        await client.send(new HeadBucketCommand({ Bucket }));
      } catch {
        try {
          await client.send(new CreateBucketCommand({ Bucket }));
        } catch (err) {
          const name = (err as { name?: string }).name;
          if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
        }
      }
    },
    async ping(signal) {
      await client.send(new HeadBucketCommand({ Bucket }), { abortSignal: signal });
    },
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async get(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        return (await res.Body?.transformToString("utf-8")) ?? null;
      } catch (err) {
        if (err instanceof NoSuchKey || (err as { name?: string }).name === "NoSuchKey") return null;
        throw err;
      }
    },
    async putBytes(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
    },
    async getBytes(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        if (!res.Body) return null;
        return {
          body: await res.Body.transformToByteArray(),
          contentType: res.ContentType ?? "application/octet-stream",
        };
      } catch (err) {
        if (err instanceof NoSuchKey || (err as { name?: string }).name === "NoSuchKey") return null;
        throw err;
      }
    },
    async getStream(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        if (!res.Body) return null;
        return {
          body: res.Body.transformToWebStream() as ReadableStream<Uint8Array>,
          length: res.ContentLength,
        };
      } catch (err) {
        if (err instanceof NoSuchKey || (err as { name?: string }).name === "NoSuchKey") return null;
        throw err;
      }
    },
    async head(key) {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { length: res.ContentLength };
      } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === "NotFound" || e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404)
          return null;
        throw err;
      }
    },
    async deletePrefix(prefix) {
      let deleted = 0;
      let token: string | undefined;
      do {
        const list = await client.send(
          new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }),
        );
        const objects = (list.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
        if (objects.length) {
          // DeleteObjects reports per-object failures in a 200 response; Quiet mode lists only those.
          const res = await client.send(
            new DeleteObjectsCommand({ Bucket, Delete: { Objects: objects, Quiet: true } }),
          );
          const failed = res.Errors ?? [];
          if (failed.length) {
            const first = failed[0];
            throw new Error(
              `failed to delete ${failed.length} object(s), e.g. ${first?.Key}: ${first?.Code} ${first?.Message ?? ""}`,
            );
          }
          deleted += objects.length;
        }
        token = list.IsTruncated ? list.NextContinuationToken : undefined;
      } while (token);
      return deleted;
    },
  };
}
