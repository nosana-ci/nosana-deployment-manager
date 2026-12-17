import net from "node:net";

import type { JobDefinition, S3VolumeAuth, S3VolumeDefinition } from "@nosana/kit";

import type { VolumeOpTarget } from "../types/index.js";

/** Matches the node's `MAX_VOLUME_NAME_LENGTH` and `VOLUME_NAME_PATTERN`. */
export const MAX_VOLUME_NAME_LENGTH = 63;
export const MAX_VOLUME_TARGET_LENGTH = 128;
export const VOLUME_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export const CONTAINER_VOLUMES_ROOT = "/mnt/nosana/volumes";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "host.docker.internal",
  "host.containers.internal",
]);

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 0, 255],
  [10, 10, 0, 255],
  [100, 100, 64, 127],
  [127, 127, 0, 255],
  [169, 169, 254, 254],
  [172, 172, 16, 31],
  [192, 192, 168, 168],
  [224, 255, 0, 255],
];

export type VolumeValidationOptions = {
  allowPrivateEndpoints?: boolean;
};

/** Returns true when `value` is a safe single-segment volume name accepted by the node. */
export function isValidVolumeName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_VOLUME_NAME_LENGTH &&
    VOLUME_NAME_PATTERN.test(value)
  );
}

/** Validates a relative target subpath under `/mnt/nosana/volumes`. */
export function isValidVolumeTarget(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_VOLUME_TARGET_LENGTH ||
    value.startsWith("/") ||
    value.endsWith("/")
  ) {
    return false;
  }
  return value.split("/").every((segment) => isValidVolumeName(segment));
}

/** Returns true when an op's explicit volume `dest` occupies or nests under `/mnt/nosana/volumes`. */
export function isStagingPathConflict(dest: string): boolean {
  const normalized = dest.replace(/\/+$/, "");
  return (
    normalized === CONTAINER_VOLUMES_ROOT ||
    normalized.startsWith(`${CONTAINER_VOLUMES_ROOT}/`)
  );
}

/**
 * Validates an S3 volume name and configuration with the same rules the node's
 * rclone mount driver enforces (name length <= 63, remote path, SSRF-safe endpoint
 * URL, and non-empty IAM fields without whitespace/control chars/`%%`).
 * Returns a human-readable error message, or `null` when valid.
 */
export function validateS3Volume(
  name: string,
  volume: unknown,
  options: VolumeValidationOptions = {}
): string | null {
  if (!isValidVolumeName(name)) {
    return `Volume name "${name}" must be 1-${MAX_VOLUME_NAME_LENGTH} chars starting with an alphanumeric character and containing only letters, digits, "_", ".", or "-".`;
  }
  if (!isPlainObject(volume) || volume.type !== "s3") {
    return `Volume "${name}" must be an object with type "s3".`;
  }
  const iamError = validateS3Auth(name, volume.IAM);
  if (iamError) return iamError;

  return validateS3Remote(name, volume, options);
}

/** Validates every S3 volume declared in top-level `jobDefinition.volumes`. */
export function validateJobDefinitionVolumes(
  jobDefinition: JobDefinition,
  options: VolumeValidationOptions = {}
): string | null {
  const volumes = jobDefinition.volumes;
  if (!volumes) return null;

  for (const [name, definition] of Object.entries(volumes)) {
    if (!isPlainObject(definition) || definition.type !== "s3") continue;
    const error = validateS3Volume(name, definition, options);
    if (error) return error;
  }
  return null;
}

/** Validates an explicit `ops` hot-mount target array against the active revision. */
export function validateVolumeOpTargets(
  ops: readonly VolumeOpTarget[],
  defaultTarget: string,
  opContext?: { validOpIds: ReadonlySet<string>; stagingSkippedOpIds: ReadonlySet<string> }
): string | null {
  if (ops.length === 0) {
    return "ops must contain at least one operation when specified.";
  }

  const seen = new Set<string>();
  for (const entry of ops) {
    const error = validateSingleOpTarget(entry, defaultTarget, seen, opContext);
    if (error) return error;
  }
  return null;
}

function validateSingleOpTarget(
  entry: VolumeOpTarget,
  defaultTarget: string,
  seen: Set<string>,
  opContext?: { validOpIds: ReadonlySet<string>; stagingSkippedOpIds: ReadonlySet<string> }
): string | null {
  if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
    return "Each op entry must specify a non-empty string id.";
  }
  if (seen.has(entry.id)) {
    return `Duplicate operation "${entry.id}" in ops.`;
  }
  seen.add(entry.id);

  if (opContext?.stagingSkippedOpIds.has(entry.id)) {
    return `Operation "${entry.id}" explicitly mounts "${CONTAINER_VOLUMES_ROOT}" and cannot receive dynamic volumes.`;
  }
  if (opContext && !opContext.validOpIds.has(entry.id)) {
    return `Unknown container/run operation "${entry.id}" in active revision.`;
  }

  const target = entry.target ?? defaultTarget;
  if (!isValidVolumeTarget(target)) {
    return `Invalid target "${String(target)}" for operation "${entry.id}": must be a relative path under ${CONTAINER_VOLUMES_ROOT}.`;
  }
  return null;
}

function validateS3Auth(name: string, raw: unknown): string | null {
  if (!isPlainObject(raw)) {
    return `Volume "${name}" is missing IAM credentials.`;
  }
  const { REGION, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = raw as Partial<S3VolumeAuth>;
  if (!isValidRegion(REGION)) {
    return `Volume "${name}" has an invalid IAM.REGION.`;
  }
  if (!isValidCredential(ACCESS_KEY_ID)) {
    return `Volume "${name}" has an invalid IAM.ACCESS_KEY_ID.`;
  }
  if (!isValidCredential(SECRET_ACCESS_KEY)) {
    return `Volume "${name}" has an invalid IAM.SECRET_ACCESS_KEY.`;
  }
  return null;
}

function validateS3Remote(
  name: string,
  volume: Record<string, unknown>,
  options: VolumeValidationOptions
): string | null {
  const hasBucket = "bucket" in volume && volume.bucket !== undefined;
  const hasUrl = "url" in volume && volume.url !== undefined;

  if (hasBucket) {
    if (typeof volume.bucket !== "string" || !isValidRemotePath(volume.bucket)) {
      return `Volume "${name}" has an invalid S3 bucket/prefix.`;
    }
    if (!hasUrl) return null;
    if (typeof volume.url !== "string") {
      return `Volume "${name}" has an invalid S3 endpoint url.`;
    }
    return validateS3EndpointUrl(name, volume.url, options);
  }

  if (!hasUrl || typeof volume.url !== "string") {
    return `Volume "${name}" must specify either "bucket" or an "s3://" "url".`;
  }
  return validateS3Uri(name, volume.url);
}

function validateS3Uri(name: string, rawUrl: string): string | null {
  if (
    rawUrl !== rawUrl.trim() ||
    /[\r\n\0\t]/.test(rawUrl) ||
    /%%/.test(rawUrl) ||
    !rawUrl.startsWith("s3://")
  ) {
    return `Volume "${name}" url must be a valid "s3://bucket[/prefix]" URI.`;
  }
  const rest = rawUrl.slice("s3://".length);
  if (!rest || rest.startsWith("/") || !isValidRemotePath(rest)) {
    return `Volume "${name}" url has an invalid S3 bucket/prefix.`;
  }
  return null;
}

function validateS3EndpointUrl(
  name: string,
  rawUrl: string,
  options: VolumeValidationOptions
): string | null {
  const parsed = parseHttpEndpointUrl(rawUrl);
  if (!parsed) {
    return `Volume "${name}" endpoint url must be a valid http:// or https:// URL without credentials, query strings, or fragments.`;
  }

  const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (!options.allowPrivateEndpoints && isPrivateOrInternalHost(host)) {
    return `Volume "${name}" endpoint host "${host}" is not allowed (private, loopback, link-local, or internal host).`;
  }
  return null;
}

function parseHttpEndpointUrl(rawUrl: string): URL | null {
  if (rawUrl !== rawUrl.trim() || /[\s\0]/.test(rawUrl) || /%%/.test(rawUrl)) return null;
  if (!/^https?:\/\//.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    return hasDisallowedUrlParts(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

function hasDisallowedUrlParts(url: URL): boolean {
  return Boolean(url.username || url.password || url.search || url.hash || !url.hostname);
}

function isPrivateOrInternalHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost.toLowerCase()).replace(/\.+$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) return isPrivateIpv4(host);
  if (ipVersion === 6) return isPrivateIpv6(host);
  return !host.includes(".");
}

function isPrivateIpv4(ip: string): boolean {
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) return true;
  const [a, b] = octets;
  return BLOCKED_IPV4_RANGES.some(
    ([minA, maxA, minB, maxB]) => a >= minA && a <= maxA && b >= minB && b <= maxB
  );
}

const BLOCKED_IPV6_PREFIXES = ["fc", "fd", "fe8", "fe9", "fea", "feb", "ff"] as const;

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    return net.isIP(mapped) === 4 ? isPrivateIpv4(mapped) : true;
  }
  return BLOCKED_IPV6_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isValidRegion(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\s\0]/.test(value) && !/%%/.test(value);
}

function isValidCredential(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\r\n\0\t]/.test(value) &&
    !/%%/.test(value)
  );
}

function isValidRemotePath(raw: string): boolean {
  if (raw !== raw.trim() || /[\r\n\0\t]/.test(raw) || /%%/.test(raw)) return false;
  const stripped = raw.replace(/^\/+|\/+$/g, "");
  return stripped.length > 0 && !stripped.split("/").some((seg) => seg === "..");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ValidatedS3Volume = S3VolumeDefinition;
