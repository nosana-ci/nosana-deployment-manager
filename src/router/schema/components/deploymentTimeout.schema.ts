import { Type } from "@sinclair/typebox";

/**
 * A deployment's timeout as create and timeout update accept it: minutes, or
 * null for none. Only its shape is checked here; what each strategy allows is
 * `deploymentTimeoutError`'s to decide, so both routes reject a timeout with
 * the same message.
 */
export const DeploymentTimeoutSchema = Type.Union([Type.Number({ minimum: 1 }), Type.Null()], {
  description:
    "Timeout in minutes, at least 1. Required for SIMPLE and SCHEDULED, and at least 60 for INFINITE. Null (or omitted on create) leaves SIMPLE-EXTEND and INFINITE without one: jobs extend indefinitely using the market's max timeout until they end or, for INFINITE, an extension is rejected.",
});
