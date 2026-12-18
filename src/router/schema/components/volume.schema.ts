import { HOT_VOLUME_ABSOLUTE_TARGET_MAX_LENGTH } from "@nosana/kit";
import { Static, Type } from "@sinclair/typebox";

import { VolumeProvider, VolumeType } from "../../../types/index.js";
import { MAX_VOLUME_NAME_LENGTH } from "../../../volumes/validate.js";

export const VOLUME_NAME_SCHEMA_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$";

export const VolumeNameSchema = Type.String({
  minLength: 1,
  maxLength: MAX_VOLUME_NAME_LENGTH,
  pattern: VOLUME_NAME_SCHEMA_PATTERN,
  description: `Logical volume identifier (1-${MAX_VOLUME_NAME_LENGTH} chars, starting with an alphanumeric character and containing only letters, digits, "_", ".", or "-").`,
});

export const S3VolumeAuthSchema = Type.Object({
  REGION: Type.String({ minLength: 1 }),
  ACCESS_KEY_ID: Type.String({ minLength: 1 }),
  SECRET_ACCESS_KEY: Type.String({ minLength: 1 }),
});

export const S3VolumeWithBucketSchema = Type.Object({
  type: Type.Literal(VolumeType.S3),
  bucket: Type.String({ minLength: 1 }),
  url: Type.Optional(Type.String({ minLength: 1 })),
  IAM: S3VolumeAuthSchema,
});

export const S3VolumeWithUriSchema = Type.Object({
  type: Type.Literal(VolumeType.S3),
  url: Type.String({ minLength: 1 }),
  IAM: S3VolumeAuthSchema,
});

export const S3VolumeDefinitionSchema = Type.Union([
  S3VolumeWithBucketSchema,
  S3VolumeWithUriSchema,
]);

export type S3VolumeDefinitionInput = Static<typeof S3VolumeDefinitionSchema>;

/** Optional top-level persistent S3 volume map on deployment create. */
export const DeploymentVolumesMapSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: MAX_VOLUME_NAME_LENGTH }),
  S3VolumeDefinitionSchema,
  {
    description:
      "Persistent S3 volumes attached to this deployment, keyed by logical volume name. Overrides matching entries inside `job_definition.volumes`. Requires `confidential: true`.",
  }
);

export type DeploymentVolumesMap = Static<typeof DeploymentVolumesMapSchema>;

/** Per-op hot-mount target matching the node Job API `POST /volumes` `ops` entry. */
export const VolumeOpTargetSchema = Type.Object({
  id: Type.String({ minLength: 1, description: "ID of a `container/run` operation in the active revision." }),
  target: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: HOT_VOLUME_ABSOLUTE_TARGET_MAX_LENGTH,
      description:
        "Where the operation sees the volume (defaults to the volume name): a relative subpath under `/mnt/nosana/volumes`, or an absolute path elsewhere in the container (not `/`, and not on, over or under `/proc`, `/sys`, `/dev` or `/mnt/nosana/volumes`), mounted over whatever is there. See `hotVolumeTargetProblem` in `@nosana/kit`.",
    })
  ),
  readonly: Type.Optional(Type.Boolean({ description: "Mount read-only when true. Defaults to false." })),
});

export type VolumeOpTargetInput = Static<typeof VolumeOpTargetSchema>;

/** Redacted public view of a volume attached to a deployment (credentials are never returned). */
export const DeploymentVolumeSummarySchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  provider: Type.Literal(VolumeProvider.BYO),
  type: Type.Literal(VolumeType.S3),
  bucket: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
  region: Type.String(),
  ops: Type.Optional(Type.Array(VolumeOpTargetSchema)),
  created_at: Type.String({ format: "date-time" }),
  updated_at: Type.String({ format: "date-time" }),
});

export type DeploymentVolumeSummarySchemaType = Static<typeof DeploymentVolumeSummarySchema>;

export const MountedVolumeOpViewSchema = Type.Object({
  id: Type.String(),
  target: Type.String(),
  path: Type.String(),
  readonly: Type.Boolean(),
});

export const MountedVolumeViewSchema = Type.Object({
  name: Type.String(),
  type: Type.Literal(VolumeType.S3),
  mountedAt: Type.Optional(Type.String()),
  ops: Type.Array(MountedVolumeOpViewSchema),
});

/** Per running job outcome of a hot volume operation. */
export const JobVolumeResultSchema = Type.Object({
  job: Type.String(),
  node: Type.String(),
  status: Type.Union([
    Type.Literal("mounted"),
    Type.Literal("already_mounted"),
    Type.Literal("unmounted"),
    Type.Literal("not_mounted"),
    Type.Literal("failed"),
  ]),
  mounted: Type.Optional(MountedVolumeViewSchema),
  flushed: Type.Optional(Type.Boolean()),
  flushError: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

export type JobVolumeResultReply = Static<typeof JobVolumeResultSchema>;

export const AttachDeploymentVolumeBodySchema = Type.Object({
  name: VolumeNameSchema,
  volume: S3VolumeDefinitionSchema,
  ops: Type.Optional(
    Type.Array(VolumeOpTargetSchema, {
      minItems: 1,
      description:
        "Operations to hot-mount this volume into, and where each sees it. Omit to mount into every eligible `container/run` op in the active revision, under `/mnt/nosana/volumes/<name>`.",
    })
  ),
});

export type AttachDeploymentVolumeBody = Static<typeof AttachDeploymentVolumeBodySchema>;

export const UpdateDeploymentVolumeBodySchema = Type.Object({
  volume: Type.Optional(S3VolumeDefinitionSchema),
  ops: Type.Optional(
    Type.Array(VolumeOpTargetSchema, {
      minItems: 1,
      description: "Updated per-op hot-mount targets. Omit to keep existing op targeting.",
    })
  ),
});

export type UpdateDeploymentVolumeBody = Static<typeof UpdateDeploymentVolumeBodySchema>;

export const DeploymentVolumeMutationResultSchema = Type.Object({
  volume: DeploymentVolumeSummarySchema,
  updated_at: Type.String({ format: "date-time" }),
  jobs: Type.Array(JobVolumeResultSchema, {
    description: "Per running job whose node Job API was contacted to apply the volume change.",
  }),
});

export type DeploymentVolumeMutationResult = Static<typeof DeploymentVolumeMutationResultSchema>;

export const DeploymentVolumeDetachResultSchema = Type.Object({
  name: Type.String(),
  updated_at: Type.String({ format: "date-time" }),
  jobs: Type.Array(JobVolumeResultSchema, {
    description: "Per running job whose node Job API was contacted to flush and unmount the volume.",
  }),
});

export type DeploymentVolumeDetachResult = Static<typeof DeploymentVolumeDetachResultSchema>;
