import type { Collection } from "mongodb";

export const VolumeProvider = {
  BYO: "byo",
} as const;

export type VolumeProvider = (typeof VolumeProvider)[keyof typeof VolumeProvider];

export const VolumeType = {
  S3: "s3",
} as const;

export type VolumeType = (typeof VolumeType)[keyof typeof VolumeType];

/** Encrypted S3 IAM credentials stored at rest in `volumes`. */
export type StoredS3VolumeAuth = {
  region: string;
  /** Encrypted via `encryptWithKey`. */
  access_key_id: string;
  /** Encrypted via `encryptWithKey`. */
  secret_access_key: string;
};

/** Stored S3 volume config inside `volumes.config`. */
export type StoredS3VolumeConfig = {
  /** Bucket name with optional prefix (`S3VolumeWithBucket`). */
  bucket?: string;
  /** Custom S3-compatible endpoint URL or `s3://bucket[/prefix]` URI. */
  url?: string;
  iam: StoredS3VolumeAuth;
};

/**
 * Standalone persistent volume resource, owned by a user/wallet.
 * Currently `provider: "byo"` (bring-your-own S3 bucket); structured as a
 * standalone entity so deployment-manager-managed buckets can plug into the
 * same collection without migrating attachments.
 */
export type VolumeDocument = {
  id: string;
  owner: string;
  provider: VolumeProvider;
  type: VolumeType;
  config: StoredS3VolumeConfig;
  created_at: Date;
  updated_at: Date;
};

export type VolumesCollection = Collection<VolumeDocument>;

/** Where one operation sees a deployment volume; the target defaults to `/mnt/nosana/volumes/<name>`. */
export type VolumeOpTarget = {
  id: string;
  target?: string;
  readonly?: boolean;
};

/**
 * Attaches a standalone volume (`volumes.id`) to a deployment under a
 * deployment-local logical `name` (the key in `JobDefinition.volumes` and
 * `/volumes/:name` on the node Job API). All deployment volumes are treated
 * uniformly regardless of whether they were declared at creation, on a
 * revision, or attached via the volumes endpoint.
 */
export type DeploymentVolumeDocument = {
  deployment: string;
  owner: string;
  name: string;
  volume_id: string;
  /** Optional explicit per-op targets for `/volumes`; defaults to eligible container/run ops. */
  ops?: VolumeOpTarget[];
  created_at: Date;
  updated_at: Date;
};

export type DeploymentVolumesCollection = Collection<DeploymentVolumeDocument>;
