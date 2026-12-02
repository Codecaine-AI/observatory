import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Schema } from "effect"

const RegistryProjectInput = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  name: Schema.mutableKey(Schema.String),
  kernelRoot: Schema.mutableKey(Schema.String),
  dbPath: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  catalogRoots: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  readApiBaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  viewerBaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  extensionPackage: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  launchCommand: Schema.mutableKey(Schema.optionalKey(Schema.NullOr(Schema.String))),
  autoLaunch: Schema.mutableKey(Schema.optionalKey(Schema.Boolean)),
  writable: Schema.mutableKey(Schema.optionalKey(Schema.Boolean))
})
type RegistryProjectInput = typeof RegistryProjectInput.Type

const RegistryFile = Schema.Struct({
  registryVersion: Schema.mutableKey(Schema.Literal(1)),
  projects: Schema.mutableKey(Schema.mutable(Schema.Array(RegistryProjectInput)))
})
type RegistryFile = typeof RegistryFile.Type

const KernelManifest = Schema.Struct({
  manifestVersion: Schema.mutableKey(Schema.optionalKey(Schema.Literals([1, 2]))),
  kernelId: Schema.mutableKey(Schema.String),
  displayName: Schema.mutableKey(Schema.String),
  piSessionsDir: Schema.mutableKey(Schema.String),
  kernelRoot: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  dbPath: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  catalogRoots: Schema.mutableKey(Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)))),
  readApiBaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.String)),
  viewerBaseUrl: Schema.mutableKey(Schema.optionalKey(Schema.String))
})
type KernelManifest = typeof KernelManifest.Type

export const ResolvedRegistryProject = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  name: Schema.mutableKey(Schema.String),
  kernelId: Schema.mutableKey(Schema.String),
  kernelRoot: Schema.mutableKey(Schema.String),
  dbPath: Schema.mutableKey(Schema.String),
  catalogRoots: Schema.mutableKey(Schema.mutable(Schema.Array(Schema.String))),
  readApiBaseUrl: Schema.mutableKey(Schema.NullOr(Schema.String)),
  viewerBaseUrl: Schema.mutableKey(Schema.NullOr(Schema.String)),
  extensionPackage: Schema.mutableKey(Schema.NullOr(Schema.String)),
  launchCommand: Schema.mutableKey(Schema.NullOr(Schema.String)),
  autoLaunch: Schema.mutableKey(Schema.Boolean),
  writable: Schema.mutableKey(Schema.Boolean),
  manifest: Schema.mutableKey(Schema.NullOr(KernelManifest))
})
export type ResolvedRegistryProject = typeof ResolvedRegistryProject.Type

export const LoadedRegistry = Schema.Struct({
  path: Schema.mutableKey(Schema.String),
  directory: Schema.mutableKey(Schema.String),
  registryVersion: Schema.mutableKey(Schema.Literal(1)),
  projects: Schema.mutableKey(Schema.mutable(Schema.Array(ResolvedRegistryProject)))
})
export type LoadedRegistry = typeof LoadedRegistry.Type

function assertNonEmptyString(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
}

function resolveFrom(baseDirectory: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(baseDirectory, value);
}

// TODO(port:A-FN): readManifest: it awaits or throws inside `try`, and a failed `yield*` never reaches `catch` or `finally`
async function readManifest(kernelRoot: string): Promise<KernelManifest | null> {
  const manifestPath = join(kernelRoot, "kernel.json");
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Unable to read kernel manifest at ${manifestPath}: ${String(error)}`,
    );
  }

  let manifest: Partial<KernelManifest>;
  try {
    manifest = JSON.parse(raw) as Partial<KernelManifest>;
  } catch (error) {
    throw new Error(
      `Kernel manifest at ${manifestPath} is not valid JSON: ${String(error)}`,
    );
  }

  for (const field of ["kernelId", "displayName", "piSessionsDir"] as const) {
    assertNonEmptyString(manifest[field], `Kernel manifest "${field}"`);
  }

  if (
    manifest.manifestVersion !== undefined
    && manifest.manifestVersion !== 1
    && manifest.manifestVersion !== 2
  ) {
    throw new Error(
      `Kernel manifest at ${manifestPath} has unsupported manifestVersion ${manifest.manifestVersion}`,
    );
  }

  return manifest as KernelManifest;
}

function validateProject(
  input: RegistryProjectInput,
  index: number,
): RegistryProjectInput {
  assertNonEmptyString(input.id, `projects[${index}].id`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.id)) {
    throw new Error(
      `projects[${index}].id must be a lowercase slug (received "${input.id}")`,
    );
  }
  assertNonEmptyString(input.name, `projects[${index}].name`);
  assertNonEmptyString(input.kernelRoot, `projects[${index}].kernelRoot`);
  if (
    input.catalogRoots !== undefined
    && !input.catalogRoots.every(
      (root) => typeof root === "string" && root.length > 0,
    )
  ) {
    throw new Error(`projects[${index}].catalogRoots must contain paths`);
  }
  if (
    input.launchCommand !== undefined
    && input.launchCommand !== null
    && (typeof input.launchCommand !== "string"
      || input.launchCommand.trim().length === 0)
  ) {
    throw new Error(
      `projects[${index}].launchCommand must be a non-empty string or null`,
    );
  }
  if (
    input.autoLaunch !== undefined
    && typeof input.autoLaunch !== "boolean"
  ) {
    throw new Error(`projects[${index}].autoLaunch must be a boolean`);
  }
  if (input.writable !== undefined && typeof input.writable !== "boolean") {
    throw new Error(`projects[${index}].writable must be a boolean`);
  }
  return input;
}

// TODO(port:A-FN): loadRegistry: it awaits or throws inside `try`, and a failed `yield*` never reaches `catch` or `finally`
export async function loadRegistry(
  registryPath = resolve(process.cwd(), "registry.json"),
): Promise<LoadedRegistry> {
  const absolutePath = resolve(registryPath);
  const directory = dirname(absolutePath);
  let parsed: Partial<RegistryFile>;

  try {
    parsed = JSON.parse(await readFile(absolutePath, "utf8")) as Partial<RegistryFile>;
  } catch (error) {
    throw new Error(`Unable to load registry at ${absolutePath}: ${String(error)}`);
  }

  if (parsed.registryVersion !== 1) {
    throw new Error(
      `Registry at ${absolutePath} has unsupported registryVersion ${String(parsed.registryVersion)}`,
    );
  }
  if (!Array.isArray(parsed.projects)) {
    throw new Error(`Registry at ${absolutePath} must contain a projects array`);
  }

  const seen = new Set<string>();
  const projects: ResolvedRegistryProject[] = [];
  for (const [index, rawProject] of parsed.projects.entries()) {
    const input = validateProject(rawProject, index);
    if (seen.has(input.id)) {
      throw new Error(`Registry project id "${input.id}" is duplicated`);
    }
    seen.add(input.id);

    const kernelRoot = resolveFrom(directory, input.kernelRoot);
    const manifest = await readManifest(kernelRoot);
    // Keep rejecting malformed manifest paths even though the registry sets the root.
    if (manifest?.kernelRoot) resolveFrom(directory, manifest.kernelRoot);
    // Registry values are authoritative. The v2 manifest only fills fields
    // omitted from the machine-local registry.
    const dbPath = input.dbPath
      ? resolveFrom(directory, input.dbPath)
      : manifest?.dbPath
        ? resolveFrom(directory, manifest.dbPath)
        : join(kernelRoot, "trace.db");
    const catalogRoots = (input.catalogRoots ?? manifest?.catalogRoots ?? []).map(
      (root) => resolveFrom(directory, root),
    );

    projects.push({
      id: input.id,
      name: input.name,
      kernelId: manifest?.kernelId ?? input.id,
      kernelRoot,
      dbPath,
      catalogRoots,
      readApiBaseUrl:
        input.readApiBaseUrl ?? manifest?.readApiBaseUrl ?? null,
      viewerBaseUrl: input.viewerBaseUrl ?? manifest?.viewerBaseUrl ?? null,
      extensionPackage: input.extensionPackage ?? null,
      launchCommand: input.launchCommand ?? null,
      autoLaunch: input.autoLaunch ?? false,
      writable: input.writable ?? false,
      manifest,
    });
  }

  return {
    path: absolutePath,
    directory,
    registryVersion: 1,
    projects,
  };
}
