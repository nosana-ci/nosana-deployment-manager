import { generateKeyPairSigner } from "@solana/signers";
import type { UpdateFilter } from "mongodb";
import { createHash, getExposeIdHash, getExposePorts } from "@nosana/kit";
import type { JobDefinition, Operation, OperationArgsMap, S3VolumeDefinition } from "@nosana/kit";

import { getKit } from "../../../../../kit/index.js";
import { createConfidentialJobDefinition } from "../../../../../definitions/confidential.jobdefinition.js";
import { getConfig, setConfig } from "../../../../../config/index.js";
import { extractSsh, injectSsh } from "../../../../../ssh/index.js";
import {
  collectReferencedOpVolumeNames,
  extractS3Volumes,
  mergeTopLevelVolumes,
} from "../../../../../volumes/index.js";
import { DeploymentCreateBody } from "../../../../schema/post/index.schema.js";
import { resolveRotationTime } from "./resolveRotationTime.js";

import {
  DeploymentStatus,
  DeploymentStrategy,
  type Endpoint,
  type RevisionDocument,
  type DeploymentDocument,
  type DeploymentDocumentBase,
} from "../../../../../types/index.js";

/**
 * The write that starts a deployment: STARTING and a new run (see
 * `DeploymentDocumentBase.run`), in one atomic update. Every path that starts
 * a deployment uses it, so no start can leave the run behind.
 */
export function startDeploymentUpdate(updated_at: Date): UpdateFilter<DeploymentDocument> {
  return { $set: { status: DeploymentStatus.STARTING, updated_at }, $inc: { run: 1 } };
}

export function createDeploymentRevisionEndpoints(
  deployment: string,
  vault: string,
  jobDefinition: JobDefinition
) {
  const endpoints: Endpoint[] = [];
  const deploymentHash = createHash(`${deployment}:${vault}`, 45);

  for (const op of jobDefinition.ops) {
    if (op.type === "container/run") {
      const { expose } = op.args as OperationArgsMap["container/run"];

      if (!expose) continue;

      // When an op exposes more than one port, include the port in the hash so each
      // port gets a distinct endpoint instead of colliding on a shared one.
      const exposedPortCount = getExposePorts(
        op as Operation<"container/run">
      ).length;

      if (typeof expose === "number" || typeof expose === "string") {
        endpoints.push({
          opId: op.id,
          port: expose,
          url: `https://${getExposeIdHash(deploymentHash, op.id, exposedPortCount > 1 ? expose : 0)}.${getConfig().frps_public_address}`,
          online: false,
        });
      }

      if (Array.isArray(expose)) {
        for (const service of expose) {
          // @ts-expect-error - Runtime type narrowing, service.port exists when service is an object
          const port = typeof service === "object" ? service.port : service;

          // Skip if port is undefined or null
          if (port === undefined || port === null) {
            continue;
          }

          endpoints.push({
            opId: op.id,
            port,
            url: `https://${getExposeIdHash(deploymentHash, op.id, exposedPortCount > 1 ? port : 0)}.${getConfig().frps_public_address}`,
            online: false,
          });
        }
      }
    }
  }

  return endpoints;
}

/**
 * Whether any `container/run` op exposes a port, i.e. whether this definition can
 * ever produce an FRPS tunnel. `startup_timeout` is meaningless without one — the
 * job could never report that it came online — so creation rejects the pair.
 *
 * Only presence is checked; the shape of each entry is the job definition
 * validation's job.
 */
export function hasExposedPorts(jobDefinition: JobDefinition): boolean {
  return jobDefinition.ops.some((op) => {
    if (op.type !== "container/run") return false;

    const { expose } = op.args as OperationArgsMap["container/run"];

    return Array.isArray(expose) ? expose.length > 0 : expose !== undefined && expose !== null;
  });
}

/**
 * Build the next revision. Any `ssh` block on the submitted definition is split
 * off and handed back as `ssh_public_keys` for the caller to store on the
 * deployment — the revision's `job_definition` never carries keys, so rotating
 * them later doesn't create a revision. For a NON-confidential deployment the
 * revision's PIN does carry them: what gets pinned (and later posted by LIST)
 * is the definition with the effective keys merged in. A confidential
 * deployment's pin contains only retrieval logistics — none of its definition may live on
 * public IPFS; nodes get definition + keys from the authenticated
 * job-definition route instead. `currentPublicKeys` is the deployment's
 * existing set, kept when the submitted definition doesn't mention keys.
 */
export async function createNewDeploymentRevision(
  currentRevision: number,
  deployment: string,
  vault: string,
  submittedJobDefinition: JobDefinition,
  options: {
    confidential: boolean;
    currentPublicKeys?: string[];
    knownS3VolumeNames?: readonly string[];
  }
): Promise<{
  revision: RevisionDocument;
  endpoints: Endpoint[];
  ssh_public_keys?: string[];
  s3_volumes: Record<string, S3VolumeDefinition>;
}> {
  const kit = getKit();
  const { jobDefinition: sshStripped, public_keys = options.currentPublicKeys } = extractSsh(submittedJobDefinition);
  const { jobDefinition, volumes: s3_volumes } = extractS3Volumes(sshStripped);

  const endpoints: Endpoint[] = createDeploymentRevisionEndpoints(
    deployment,
    vault,
    jobDefinition
  );

  const finalJobDefinition: JobDefinition = {
    ...jobDefinition,
    deployment_id: deployment,
    meta: {
      ...jobDefinition.meta,
      trigger: "deployment-manager",
    },
  }

  const allS3Names = new Set([...Object.keys(s3_volumes), ...(options.knownS3VolumeNames ?? [])]);
  const referencedS3Names = [...collectReferencedOpVolumeNames(jobDefinition)].filter((name) =>
    allS3Names.has(name)
  );

  const ssh_public_keys = public_keys?.length ? public_keys : undefined;
  // API-only processes do not initialize the placeholder at startup.
  if (options.confidential && !getConfig().confidential_ipfs_pin) {
    setConfig("confidential_ipfs_pin", await kit.ipfs.pin(createConfidentialJobDefinition()));
  }
  const newIpfsHash = options.confidential
    ? getConfig().confidential_ipfs_pin
    : await kit.ipfs.pin(injectSsh(finalJobDefinition, ssh_public_keys));
  if (!newIpfsHash) throw new Error("Confidential IPFS hash is not initialized");

  return {
    revision: {
      revision: currentRevision + 1,
      deployment: deployment,
      ipfs_definition_hash: newIpfsHash,
      job_definition: finalJobDefinition,
      ...(referencedS3Names.length > 0 && { s3_volume_names: referencedS3Names }),
      created_at: new Date(),
    }, endpoints,
    ssh_public_keys,
    s3_volumes,
  };
}

function requireTimeout(timeout: number | null | undefined, strategy: string): number {
  if (timeout == null) throw new Error(`Timeout must be provided for ${strategy} deployments.`);
  return timeout;
}

function buildDeploymentDocument(
  baseFields: DeploymentDocumentBase,
  body: Pick<DeploymentCreateBody, "strategy" | "schedule" | "timeout" | "rotation_time" | "startup_timeout">
): DeploymentDocument {
  const { strategy, schedule, timeout, rotation_time, startup_timeout } = body;

  switch (strategy) {
    case DeploymentStrategy.SCHEDULED:
      if (!schedule) throw new Error("Schedule must be provided for scheduled deployments.");
      return { ...baseFields, strategy, schedule, timeout: requireTimeout(timeout, "scheduled") };
    case DeploymentStrategy.SIMPLE:
      return { ...baseFields, strategy, timeout: requireTimeout(timeout, "simple") };
    case DeploymentStrategy.INFINITE:
      return {
        ...baseFields,
        strategy,
        rotation_time: resolveRotationTime(rotation_time),
        ...(startup_timeout !== undefined && { startup_timeout }),
      };
    default:
      return { ...baseFields, strategy };
  }
}

function buildDeploymentBaseFields(
  id: string,
  body: DeploymentCreateBody,
  vault: string,
  owner: string,
  created_at: Date
): Omit<DeploymentDocumentBase, "endpoints"> {
  const { name, market, requirements, replicas, confidential, timeout, idempotency_key } = body;
  return {
    id,
    ...(idempotency_key && { idempotency_key }),
    vault,
    name,
    market: market?.trim() ?? null,
    requirements: requirements ?? null,
    owner,
    status: DeploymentStatus.DRAFT,
    replicas,
    ...(timeout != null && { timeout }),
    active_revision: 1,
    confidential: confidential ?? getConfig().confidential_by_default,
    created_at,
    updated_at: created_at,
  };
}

export async function createDeployment(
  body: DeploymentCreateBody,
  vault: string,
  owner: string,
  created_at: Date,
  options?: { knownS3VolumeNames?: readonly string[] }
): Promise<{
  deployment: DeploymentDocument;
  revision: RevisionDocument;
  volumes: Record<string, S3VolumeDefinition>;
}> {
  const { job_definition, ssh_public_keys, volumes: topLevelVolumes } = body;
  const { address } = await generateKeyPairSigner();
  const baseFields = buildDeploymentBaseFields(address.toString(), body, vault, owner, created_at);
  const knownS3VolumeNames = [
    ...(topLevelVolumes ? Object.keys(topLevelVolumes) : []),
    ...(options?.knownS3VolumeNames ?? []),
  ];

  const { revision, endpoints, ssh_public_keys: storedPublicKeys, s3_volumes } = await createNewDeploymentRevision(
    0,
    baseFields.id,
    vault,
    // Top-level keys are authoritative: injecting them replaces any `ssh`
    // block embedded in the submitted definition before the split.
    ssh_public_keys
      ? injectSsh(job_definition as JobDefinition, ssh_public_keys)
      : (job_definition as JobDefinition),
    {
      confidential: baseFields.confidential,
      knownS3VolumeNames: knownS3VolumeNames.length > 0 ? knownS3VolumeNames : undefined,
    }
  );
  if (storedPublicKeys) baseFields.ssh_public_keys = storedPublicKeys;

  const volumes = mergeTopLevelVolumes(
    s3_volumes,
    topLevelVolumes as Record<string, S3VolumeDefinition> | undefined
  );

  return {
    deployment: buildDeploymentDocument({ ...baseFields, endpoints }, body),
    revision,
    volumes,
  };
}

/**
 * Build a DRAFT copy of `source`: same vault, market, requirements, sizing, strategy,
 * timeouts, confidentiality and SSH keys, with `jobDefinition` (the source's
 * active revision as stored, so key-free) as revision 1. Routed through
 * `createDeployment` so a duplicate is exactly what creating it from scratch
 * would produce — a fresh id, endpoints derived for that id, and the definition
 * re-pinned with the keys merged in.
 */
export function duplicateDeployment(
  source: DeploymentDocument,
  jobDefinition: JobDefinition,
  overrides: { name: string; market?: string; knownS3VolumeNames?: readonly string[] },
  owner: string,
  created_at: Date
): Promise<{ deployment: DeploymentDocument, revision: RevisionDocument }> {
  const base = {
    name: overrides.name,
    market: overrides.market ?? source.market ?? undefined,
    requirements: source.requirements ?? undefined,
    replicas: source.replicas,
    confidential: source.confidential,
    ssh_public_keys: source.ssh_public_keys,
    job_definition: jobDefinition,
  };

  let body: DeploymentCreateBody;
  switch (source.strategy) {
    case DeploymentStrategy.SCHEDULED:
      body = { ...base, strategy: source.strategy, schedule: source.schedule, timeout: source.timeout };
      break;
    case DeploymentStrategy.SIMPLE:
      body = { ...base, strategy: source.strategy, timeout: source.timeout };
      break;
    case DeploymentStrategy.INFINITE:
      body = {
        ...base,
        strategy: source.strategy,
        ...(source.timeout !== undefined && { timeout: source.timeout }),
        rotation_time: source.rotation_time,
        startup_timeout: source.startup_timeout,
      };
      break;
    default:
      body = {
        ...base,
        strategy: source.strategy,
        ...(source.timeout !== undefined && { timeout: source.timeout }),
      };
  }

  return createDeployment(
    body,
    source.vault,
    owner,
    created_at,
    overrides.knownS3VolumeNames ? { knownS3VolumeNames: overrides.knownS3VolumeNames } : undefined
  );
}
