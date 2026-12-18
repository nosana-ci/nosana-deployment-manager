import { Db } from "mongodb";
import fastify, { FastifyInstance } from "fastify";
import middie from "@fastify/middie";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";

import { getConfig } from "../config/index.js";
import { getUserLoginMessage } from "../config/userLoginMessage.js";
import { createAuthMiddleware, authJobHostMiddleware } from "./middleware/index.js";
import { nosanaLogo } from "./ui/index.js";
import { CollectionsNames } from "../definitions/collection.js";
import {
  setupDeploymentsRoutes,
  setupDeploymentVolumeRoutes,
  setupJobsRoutes,
  setupStatsRoutes,
  setupVaultRoutes,
  setupWebhooksRoutes,
} from "./setup/index.js";
import { AppMode } from "../config/mode.js";
import { invalidJsonError, registerErrorHandler } from "./errorHandler.js";

import { addSchemas } from "./schema/index.schema.js";
import { createDeploymentWatchers, type DeploymentWatchers } from "./stream/deploymentWatchers.js";
import { startDeploymentChangeListener } from "./stream/deploymentChangeListener.js";

import { Collections } from "../types/index.js";

import pkg from "../../package.json" with { type: "json" };

import type { MetricsHandle } from "../metrics/index.js";

export async function startDeploymentManagerApi(db: Db, mode: AppMode, metricsHandle: MetricsHandle): Promise<FastifyInstance> {
  const server = fastify({
    logger: true, ajv: {
      customOptions: {
        coerceTypes: false
      }
    }
  });

  server.addContentTypeParser('application/json', { parseAs: 'string' }, function (req, body, done) {
    if (!req) return done(new Error('No request object'));
    try {
      const json = JSON.parse(body as string);
      done(null, json);
    } catch (err) {
      done(invalidJsonError(err), undefined);
    }
  });

  registerErrorHandler(server);

  // Register metrics instrumentation and the /metrics scrape endpoint early,
  // before other plugins, so all routes are covered by the HTTP hook.
  if (metricsHandle.http) {
    await server.register(metricsHandle.http.plugin);
  }
  await server.register(metricsHandle.mountRoute);

  await server.register(swagger, {
    refResolver: {
      buildLocalReference(json, _baseUri, _fragment, i) {
        if (!json.title && json.$id) json.title = json.$id;
        if (!json.$id) return `def-${i}`;
        return `${json.$id}`;
      },
    },
    openapi: {
      openapi: "3.0.0",
      info: {
        title: pkg.name,
        version: pkg.version,
      },
      components: {
        securitySchemes: {
          Authorization: {
            type: "apiKey",
            in: "header",
            name: "Authorization",
          },
        },
      },
    },
  });

  await server.register(swaggerUI, {
    routePrefix: "/documentation/swagger",
    logLevel: "silent",
    logo: {
      type: "image/svg+xml",
      content: nosanaLogo,
      href: "",
    },
    uiConfig: {
      deepLinking: true,
      persistAuthorization: true,
    },
  });

  addSchemas(server);

  await server.register(cors, {
    origin: true
  });

  await server.register(middie);

  const dbCollections = CollectionsNames.reduce((collections, name) => {
    // @ts-expect-error collections are type safe
    collections[name] = db.collection(name);
    return collections;
  }, {} as Collections);

  // SSE connections register in the watchers; the change listener runs alongside
  // the API and consults them before forwarding a change.
  const deploymentWatchers = createDeploymentWatchers();
  const deploymentChanges = startDeploymentChangeListener(db, deploymentWatchers, server.log);
  // Open streams would otherwise hold server.close() until every client leaves.
  server.addHook("preClose", async () => deploymentWatchers.closeAll());
  server.addHook("onClose", async () => {
    await deploymentChanges.stop();
  });

  server.decorateReply("locals", {
    getter() {
      if (!this._locals) {
        this._locals = {
          db: dbCollections,
          deploymentWatchers,
        };
      }
      return this._locals as { db: Collections; deploymentWatchers: DeploymentWatchers };
    },
    setter(value) {
      if (!this._locals) {
        this._locals = {
          db: dbCollections,
          deploymentWatchers,
        };
      }
      Object.assign(this._locals, value);
    },
  });

  // Open routes
  server.get("/documentation/json", {
    logLevel: "silent",
    schema: { hide: true }
  }, async (_req, res) => {
    res.header("Content-Type", "application/json");
    return server.swagger();
  });

  server.get("/", { logLevel: "silent", schema: { hide: true } }, (_req, res) =>
    res.status(200).send()
  );

  server.get("/health", { logLevel: "silent", schema: { hide: true } }, (_req, res) =>
    res.status(200).send({
      status: "healthy",
      mode,
      timestamp: new Date().toISOString(),
    })
  );

  // Job host authenticated routes
  server.register(async (scoped) => {
    scoped.addHook("onRequest", authJobHostMiddleware);
    setupJobsRoutes(scoped);
  });

  // Protected routes
  server.register(async (scoped) => {
    scoped.addHook("onRequest", createAuthMiddleware(getUserLoginMessage()));
    setupDeploymentsRoutes(scoped);
    setupDeploymentVolumeRoutes(scoped);
    setupVaultRoutes(scoped);
  });

  setupStatsRoutes(server);
  // Internal host-manager webhooks: no user auth, the shared host-manager key instead.
  setupWebhooksRoutes(server);

  try {
    await server.ready();
    await server.listen({
      host: "0.0.0.0",
      port: getConfig().deployment_manager_port,
    });
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }

  return server;
}
