import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import {
  VellumError,
  type BlobGetResult,
  type BlobPutInput,
  type BlobStore,
  type S3BlobStoreConfig,
} from "../types.js";

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  if (status === 404) return true;
  const code = e.name ?? e.Code ?? "";
  return code === "NoSuchKey" || code === "NotFound" || code === "NoSuchBucket" || code === "404";
}

function isBucketAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  const code = e.name ?? e.Code ?? "";
  return status === 409 || code === "BucketAlreadyOwnedByYou" || code === "BucketAlreadyExists";
}

function toWebStream(body: unknown, contentLength?: number): ReadableStream<Uint8Array> {
  if (!body) {
    if (contentLength === 0) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
    throw new VellumError("STORAGE_UNAVAILABLE", "S3 response returned missing body stream");
  }
  if (typeof (body as { transformToWebStream?: () => ReadableStream<Uint8Array> }).transformToWebStream === "function") {
    return (body as { transformToWebStream: () => ReadableStream<Uint8Array> }).transformToWebStream();
  }
  if (body instanceof Readable) {
    return Readable.toWeb(body) as ReadableStream<Uint8Array>;
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    return body as ReadableStream<Uint8Array>;
  }
  if (body instanceof Uint8Array) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(body);
        controller.close();
      },
    });
  }
  throw new VellumError("STORAGE_UNAVAILABLE", "Unsupported S3 response body stream type");
}

export class S3BlobStore implements BlobStore {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(config: S3BlobStoreConfig) {
    if (!config.endpoint || !config.bucket || !config.region) {
      throw new VellumError("INVALID_INPUT", "S3 blob config requires endpoint, region, and bucket", {
        field: "blobs",
      });
    }
    this.bucket = config.bucket;
    this.prefix = (config.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: Boolean(config.forcePathStyle),
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  private fullKey(key: string): string {
    const clean = key.replace(/^\/+/, "");
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  private stripPrefix(fullKey: string): string {
    if (!this.prefix) return fullKey;
    const p = `${this.prefix}/`;
    return fullKey.startsWith(p) ? fullKey.slice(p.length) : fullKey;
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw new VellumError("STORAGE_UNAVAILABLE", `S3 head bucket failed: ${(err as Error).message}`);
      }
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      if (isBucketAlreadyExistsError(err)) return;
      throw new VellumError("STORAGE_UNAVAILABLE", `S3 create bucket failed: ${(err as Error).message}`);
    }
  }

  async put(input: BlobPutInput): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(input.key),
          Body: input.body,
          ContentLength: input.body.byteLength,
          ContentType: input.contentType,
          Metadata: { sha256: input.sha256 },
        }),
      );
    } catch (err) {
      throw new VellumError("STORAGE_UNAVAILABLE", `S3 put failed: ${(err as Error).message}`);
    }
  }

  async get(key: string): Promise<BlobGetResult | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
        }),
      );
      const contentLength = res.ContentLength !== undefined ? Number(res.ContentLength) : undefined;
      return {
        stream: toWebStream(res.Body, contentLength),
        bytes: contentLength ?? -1,
        contentType: res.ContentType,
      };
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw new VellumError("STORAGE_UNAVAILABLE", `S3 get failed: ${(err as Error).message}`);
    }
  }

  async head(key: string): Promise<{ exists: boolean; bytes?: number }> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
        }),
      );
      return {
        exists: true,
        bytes: res.ContentLength !== undefined ? Number(res.ContentLength) : undefined,
      };
    } catch (err) {
      if (isNotFoundError(err)) return { exists: false };
      throw new VellumError("STORAGE_UNAVAILABLE", `S3 head failed: ${(err as Error).message}`);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
        }),
      );
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw new VellumError("STORAGE_UNAVAILABLE", `S3 delete failed: ${(err as Error).message}`);
    }
  }

  async *listKeys(prefix?: string): AsyncIterable<{ key: string; bytes: number; lastModified?: string }> {
    const fullPrefix = prefix ? this.fullKey(prefix) : this.prefix ? `${this.prefix}/` : undefined;
    let continuationToken: string | undefined;
    while (true) {
      let res;
      try {
        res = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: fullPrefix,
            ContinuationToken: continuationToken,
          }),
        );
      } catch (err) {
        throw new VellumError("STORAGE_UNAVAILABLE", `S3 list failed: ${(err as Error).message}`);
      }
      for (const obj of res.Contents ?? []) {
        if (!obj.Key) continue;
        yield {
          key: this.stripPrefix(obj.Key),
          bytes: Number(obj.Size ?? 0),
          lastModified: obj.LastModified ? obj.LastModified.toISOString() : undefined,
        };
      }
      if (!res.IsTruncated || !res.NextContinuationToken) break;
      continuationToken = res.NextContinuationToken;
    }
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}

export function resolveBlobStore(blobs?: BlobStore | S3BlobStoreConfig): BlobStore | null {
  if (!blobs) return null;
  if ("driver" in blobs && blobs.driver === "s3") {
    return new S3BlobStore(blobs);
  }
  return blobs as BlobStore;
}
