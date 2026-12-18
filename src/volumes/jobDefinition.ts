import type { JobDefinition, S3VolumeDefinition, VolumeDefinition, VolumeDefinitions } from "@nosana/kit";

/** Type guard for persistent S3 volume declarations in `JobDefinition.volumes`. */
export function isS3VolumeDefinition(value: unknown): value is S3VolumeDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "s3"
  );
}

/**
 * Splits persistent S3 volume configs out of top-level `jobDefinition.volumes`.
 * Local volume declarations (`type: "local"`) and every op-level `op.args.volumes`
 * mount remain untouched on the revision's `job_definition`.
 */
export function extractS3Volumes(jobDefinition: JobDefinition): {
  jobDefinition: JobDefinition;
  volumes: Record<string, S3VolumeDefinition>;
} {
  const declared = jobDefinition.volumes;
  if (!declared) return { jobDefinition, volumes: {} };

  const extracted: Record<string, S3VolumeDefinition> = {};
  const remaining: VolumeDefinitions = {};

  for (const [name, definition] of Object.entries(declared)) {
    if (isS3VolumeDefinition(definition)) {
      extracted[name] = definition;
    } else {
      remaining[name] = definition;
    }
  }

  if (Object.keys(extracted).length === 0) {
    return { jobDefinition, volumes: {} };
  }

  const rest = { ...jobDefinition };
  delete rest.volumes;
  const cleaned: JobDefinition =
    Object.keys(remaining).length > 0 ? { ...rest, volumes: remaining } : rest;

  return { jobDefinition: cleaned, volumes: extracted };
}

/** Returns `jobDefinition` with all `type: "s3"` top-level volume declarations removed. */
export function stripS3Volumes(jobDefinition: JobDefinition): JobDefinition {
  return extractS3Volumes(jobDefinition).jobDefinition;
}

/**
 * Merges decrypted deployment-level S3 volumes back into a revision's
 * `job_definition.volumes` (preserving any `type: "local"` declarations).
 * Returns the original object untouched when there are no S3 volumes.
 */
export function injectS3Volumes(
  jobDefinition: JobDefinition,
  volumes: Readonly<Record<string, S3VolumeDefinition>>
): JobDefinition {
  if (Object.keys(volumes).length === 0) return jobDefinition;

  const merged: Record<string, VolumeDefinition> = {
    ...(jobDefinition.volumes ?? {}),
    ...volumes,
  };

  return {
    ...jobDefinition,
    volumes: merged as VolumeDefinitions,
  };
}

/** Returns true when `jobDefinition.volumes` contains at least one S3 volume. */
export function hasS3Volumes(jobDefinition: JobDefinition | undefined): boolean {
  const declared = jobDefinition?.volumes;
  if (!declared) return false;
  return Object.values(declared).some(isS3VolumeDefinition);
}

/**
 * Combines inline `job_definition.volumes` S3 entries with top-level `volumes`
 * from a create request. Top-level entries override inline entries of the same name.
 */
export function mergeTopLevelVolumes(
  inlineVolumes: Readonly<Record<string, S3VolumeDefinition>>,
  topLevelVolumes?: Readonly<Record<string, S3VolumeDefinition>>
): Record<string, S3VolumeDefinition> {
  if (!topLevelVolumes) return { ...inlineVolumes };
  return { ...inlineVolumes, ...topLevelVolumes };
}
