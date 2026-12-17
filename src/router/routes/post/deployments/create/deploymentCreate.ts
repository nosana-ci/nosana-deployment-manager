import { withTransaction } from "../../../../../repositories/index.js";
import typia from "typia";
import { RouteHandler } from "fastify";
import { DeploymentStatus } from "@nosana/kit";

import { ErrorMessages } from "../../../../../errors/index.js";
import { encryptWithKey } from "../../../../../vault/encrypt.js";
import { insertDeploymentVolumes, redactVolumeSecretsForLog } from "../../../../../volumes/index.js";
import { getExtractApiKeyFromHeader } from "../../../../helper/doesHeaderContainKey.js";
import { getOrCreateVault, storeVaultDocument, VaultNotFoundError } from "../../vaults/createSharedVault/createSharedVaultFactory.js";

import {
  createDeployment,
  startDeploymentUpdate,
} from "./deploymentCreate.factory.js";
import { deploymentCreateBodyError } from "./deploymentCreateBodyError.js";

import type {
  DeploymentCreateBody,
  DeploymentCreateError,
  DeploymentCreateSuccess,
} from "../../../../schema/post/index.schema.js";
import type { HeadersSchema } from "../../../../schema/index.schema.js";

export const deploymentCreateHandler: RouteHandler<{
  Headers: HeadersSchema;
  Body: DeploymentCreateBody;
  Reply: DeploymentCreateSuccess | DeploymentCreateError;
}> = async (req, res) => {
  const { db } = res.locals;
  const userId = req.headers["x-user-id"];

  req.log.debug("Received deployment creation request from user %s with body: %o, headers: %o", userId, redactVolumeSecretsForLog(req.body), req.headers);

  const apiKey = getExtractApiKeyFromHeader(req.headers);

  try {
    if (!typia.validate<DeploymentCreateBody>(req.body).success) {
      res.status(400).send({ error: ErrorMessages.generic.INVALID_BODY });
      return;
    }

    const bodyError = deploymentCreateBodyError(req.body);
    if (bodyError) {
      res.status(400).send({ error: bodyError });
      return;
    }

    let vault = req.body.vault

    if (!apiKey) {
      try {
        const resolved = await getOrCreateVault({
          owner: userId,
          targetVault: vault,
          createNew: req.body.new_vault,
        });
        vault = resolved.vault;
      } catch (error) {
        if (error instanceof VaultNotFoundError) {
          res.status(404).send({ error: ErrorMessages.vaults.NOT_FOUND });
          return;
        }
        res.status(500).send({ error: ErrorMessages.vaults.FAILED_TO_CREATE });
        return;
      }
    } else {
      vault = userId;
      const vaultKey = encryptWithKey(apiKey);

      const { acknowledged } = await storeVaultDocument(db.vaults, vault, vaultKey, vault);

      if (!acknowledged) {
        res.status(500).send({ error: ErrorMessages.vaults.FAILED_TO_CREATE });
        return;
      }
    }

    const created_at = new Date();

    const { deployment, revision, volumes } = await createDeployment(
      req.body,
      vault,
      userId,
      created_at
    );

    // Insert all documents atomically: a duplicate key or failed write leaves none.
    await withTransaction(async (session) => {
      await db.deployments.insertOne(deployment, { session });
      await db.revisions.insertOne(revision, { session });
      if (Object.keys(volumes).length > 0) {
        await insertDeploymentVolumes(
          db,
          { deployment: deployment.id, owner: userId, volumes, created_at },
          session
        );
      }

      // Keep the DRAFT -> STARTING update: the listener schedules work from updates.
      if (req.body.autostart) {
        await db.deployments.updateOne(
          { id: deployment.id, owner: userId },
          startDeploymentUpdate(created_at),
          { session },
        );
      }
    });

    if (req.body.autostart) deployment.status = DeploymentStatus.STARTING;

    const response = { ...deployment };
    delete response.idempotency_key;
    res.status(200);
    return {
      ...response,
      active_jobs: 0,
      created_at: created_at.toISOString(),
      updated_at: created_at.toISOString(),
    };
  } catch (error) {
    if (req.body.idempotency_key && (error as { code?: number }).code === 11000) {
      return res.status(409).send({ error: "A deployment with this idempotency key already exists" });
    }
    res.log.error("Error creating deployment: %s", String(error));
    res.status(500).send({ error: ErrorMessages.generic.INTERNAL_SERVER_ERROR });
  }
};
