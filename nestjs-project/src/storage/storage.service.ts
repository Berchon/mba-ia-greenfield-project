import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'stream';
import storageConfig from '../config/storage.config';
import { INTERNAL_S3_CLIENT, PUBLIC_S3_CLIENT } from './storage.constants';

export interface CreateMultipartUploadParams {
  bucket: string;
  key: string;
  contentType: string;
}

export interface PresignUploadPartParams {
  bucket: string;
  key: string;
  uploadId: string;
  partNumber: number;
  expiresIn?: number;
}

export interface ListPartsParams {
  bucket: string;
  key: string;
  uploadId: string;
}

export interface UploadedPartInfo {
  partNumber: number;
  etag: string;
  size: number;
}

export interface CompleteMultipartUploadPart {
  partNumber: number;
  etag: string;
}

export interface CompleteMultipartUploadParams {
  bucket: string;
  key: string;
  uploadId: string;
  parts: CompleteMultipartUploadPart[];
}

export interface AbortMultipartUploadParams {
  bucket: string;
  key: string;
  uploadId: string;
}

export interface PutObjectParams {
  bucket: string;
  key: string;
  body: Buffer | Uint8Array | Readable;
  contentType: string;
  contentLength?: number;
}

export interface ObjectLocationParams {
  bucket: string;
  key: string;
}

export interface HeadObjectResult {
  contentLength: number;
  contentType?: string;
  etag?: string;
}

export interface GetObjectStreamParams {
  bucket: string;
  key: string;
  range?: string;
}

export interface GetObjectStreamResult {
  body: Readable;
  contentLength?: number;
  contentRange?: string;
  contentType?: string;
  etag?: string;
}

export interface InternalPresignedGetUrlParams {
  bucket: string;
  key: string;
  expiresIn?: number;
}

@Injectable()
export class StorageService implements OnModuleDestroy {
  constructor(
    @Inject(INTERNAL_S3_CLIENT) private readonly internalClient: S3Client,
    @Inject(PUBLIC_S3_CLIENT) private readonly publicClient: S3Client,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  onModuleDestroy(): void {
    this.internalClient.destroy();
    this.publicClient.destroy();
  }

  async createMultipartUpload(
    params: CreateMultipartUploadParams,
  ): Promise<{ uploadId: string }> {
    const response = await this.internalClient.send(
      new CreateMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
        ContentType: params.contentType,
      }),
    );

    if (!response.UploadId) {
      throw new Error(
        `S3 CreateMultipartUpload did not return an UploadId for ${params.bucket}/${params.key}`,
      );
    }

    return { uploadId: response.UploadId };
  }

  async getPresignedUploadPartUrl(
    params: PresignUploadPartParams,
  ): Promise<{ url: string; expiresIn: number }> {
    const expiresIn = params.expiresIn ?? this.config.presignTtlSeconds;
    const command = new UploadPartCommand({
      Bucket: params.bucket,
      Key: params.key,
      UploadId: params.uploadId,
      PartNumber: params.partNumber,
    });

    const url = await getSignedUrl(this.publicClient, command, { expiresIn });
    return { url, expiresIn };
  }

  async listParts(params: ListPartsParams): Promise<UploadedPartInfo[]> {
    const parts: UploadedPartInfo[] = [];
    let partNumberMarker: string | undefined;

    do {
      const response = await this.internalClient.send(
        new ListPartsCommand({
          Bucket: params.bucket,
          Key: params.key,
          UploadId: params.uploadId,
          PartNumberMarker: partNumberMarker,
        }),
      );

      for (const part of response.Parts ?? []) {
        if (
          part.PartNumber !== undefined &&
          part.ETag !== undefined &&
          part.Size !== undefined
        ) {
          parts.push({
            partNumber: part.PartNumber,
            etag: part.ETag,
            size: part.Size,
          });
        }
      }

      partNumberMarker = response.IsTruncated
        ? response.NextPartNumberMarker
        : undefined;
    } while (partNumberMarker !== undefined);

    return parts;
  }

  async completeMultipartUpload(
    params: CompleteMultipartUploadParams,
  ): Promise<{ etag?: string; location?: string }> {
    const sortedParts = [...params.parts].sort(
      (a, b) => a.partNumber - b.partNumber,
    );

    const response = await this.internalClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
        UploadId: params.uploadId,
        MultipartUpload: {
          Parts: sortedParts.map((part) => ({
            PartNumber: part.partNumber,
            ETag: part.etag,
          })),
        },
      }),
    );

    return {
      etag: response.ETag,
      location: response.Location,
    };
  }

  async abortMultipartUpload(
    params: AbortMultipartUploadParams,
  ): Promise<void> {
    await this.internalClient.send(
      new AbortMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
        UploadId: params.uploadId,
      }),
    );
  }

  async putObject(params: PutObjectParams): Promise<{ etag?: string }> {
    const response = await this.internalClient.send(
      new PutObjectCommand({
        Bucket: params.bucket,
        Key: params.key,
        Body: params.body,
        ContentType: params.contentType,
        ContentLength: params.contentLength,
      }),
    );

    return { etag: response.ETag };
  }

  async headObject(params: ObjectLocationParams): Promise<HeadObjectResult> {
    const response = await this.internalClient.send(
      new HeadObjectCommand({
        Bucket: params.bucket,
        Key: params.key,
      }),
    );

    return {
      contentLength: response.ContentLength ?? 0,
      contentType: response.ContentType,
      etag: response.ETag,
    };
  }

  async getObjectStream(
    params: GetObjectStreamParams,
  ): Promise<GetObjectStreamResult> {
    const response = await this.internalClient.send(
      new GetObjectCommand({
        Bucket: params.bucket,
        Key: params.key,
        Range: params.range,
      }),
    );

    if (!(response.Body instanceof Readable)) {
      throw new Error(
        `S3 GetObject did not return a Readable stream for ${params.bucket}/${params.key}`,
      );
    }

    return {
      body: response.Body,
      contentLength: response.ContentLength,
      contentRange: response.ContentRange,
      contentType: response.ContentType,
      etag: response.ETag,
    };
  }

  async deleteObject(params: ObjectLocationParams): Promise<void> {
    await this.internalClient.send(
      new DeleteObjectCommand({
        Bucket: params.bucket,
        Key: params.key,
      }),
    );
  }

  async getInternalPresignedGetUrl(
    params: InternalPresignedGetUrlParams,
  ): Promise<{ url: string; expiresIn: number }> {
    const expiresIn = params.expiresIn ?? this.config.presignTtlSeconds;
    const command = new GetObjectCommand({
      Bucket: params.bucket,
      Key: params.key,
    });

    const url = await getSignedUrl(this.internalClient, command, { expiresIn });
    return { url, expiresIn };
  }
}
