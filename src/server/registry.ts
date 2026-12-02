import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Data, Effect, Schema } from "effect";

import { runPromise } from "./run";

/** registry.json, or the kernel.json of a project, cannot be read or is not valid. */
export class RegistryError extends Data.TaggedError("RegistryError")<{ readonly message: string }> {}

class FileReadFailed extends Data.TaggedError("FileReadFailed")<{ readonly cause: unknown }> {}

const NonEmptyString = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, { message: "must be a non-empty string" }),
);
const Slug = NonEmptyString.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: "must be a lowercase slug" }),
);
const PathString = Schema.String.check(Schema.makeFilter((value: string) => value.length > 0, { message: "must be a path" }));

/** One project of registry.json, as the file holds it. */
const RegistryProjectInput = Schema.Struct({
  id: Slug,
  name: NonEmptyString,
  kernelRoot: NonEmptyString,
  dbPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  catalogRoots: Schema.optionalKey(Schema.Array(PathString)),
  readApiBaseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  viewerBaseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  extensionPackage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  launchCommand: Schema.optionalKey(Schema.NullOr(NonEmptyString)),
  autoLaunch: Schema.optionalKey(Schema.Boolean),
  writable: Schema.optionalKey(Schema.Boolean),
});

/** registry.json. */
const RegistryFile = Schema.fromJsonString(Schema.Struct({
  registryVersion: Schema.Literal(1),
  projects: Schema.Array(RegistryProjectInput),
}));

/** The kernel.json in a project's kernel root (manifest version 1 or 2). */
const KernelManifest = Schema.Struct({
  manifestVersion: Schema.optionalKey(Schema.Literals([1, 2])),
  kernelId: NonEmptyString,
  displayName: NonEmptyString,
  piSessionsDir: NonEmptyString,
  kernelRoot: Schema.optionalKey(Schema.String),
  dbPath: Schema.optionalKey(Schema.String),
  catalogRoots: Schema.optionalKey(Schema.Array(Schema.String)),
  readApiBaseUrl: Schema.optionalKey(Schema.String),
  viewerBaseUrl: Schema.optionalKey(Schema.String),
});
type KernelManifest = typeof KernelManifest.Type;

const decodeRegistry = Schema.decodeUnknownEffect(RegistryFile);
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(KernelManifest));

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

/** One line for a decode failure: the path of the bad value, then what is wrong with it. */
function describeIssue(error: Schema.SchemaError): string {
  const [what = "", at] = error.message.split("\n  at ");
  return at ? `${at}: ${what}` : what;
}

function resolveFrom(baseDirectory: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(baseDirectory, value);
}

const readText = (path: string) =>
  Effect.tryPromise({ try: () => readFile(path, "utf8"), catch: (cause) => new FileReadFailed({ cause }) });

const isMissingFile = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "ENOENT";

/** The project's kernel.json, or null when it has none. */
const readManifest = Effect.fn("readManifest")(function* (kernelRoot: string) {
  const manifestPath = join(kernelRoot, "kernel.json");
  const raw = yield* readText(manifestPath).pipe(
    Effect.map((text): string | null => text),
    Effect.catchTag("FileReadFailed", ({ cause }) =>
      isMissingFile(cause)
        ? Effect.succeed(null)
        : Effect.fail(new RegistryError({ message: `Unable to read kernel manifest at ${manifestPath}: ${String(cause)}` })),
    ),
  );
  if (raw === null) return null;
  return yield* decodeManifest(raw).pipe(
    Effect.mapError((error) => new RegistryError({ message: `Kernel manifest at ${manifestPath} is not valid: ${describeIssue(error)}` })),
  );
});

/** Reads and resolves registry.json. Registry values win; a v2 kernel manifest fills the fields the registry leaves out. */
export const loadRegistryEffect = Effect.fn("loadRegistry")(function* (registryPath: string) {
  const absolutePath = resolve(registryPath);
  const directory = dirname(absolutePath);
  const text = yield* readText(absolutePath).pipe(
    Effect.mapError(({ cause }) => new RegistryError({ message: `Unable to load registry at ${absolutePath}: ${String(cause)}` })),
  );
  const parsed = yield* decodeRegistry(text).pipe(
    Effect.mapError((error) => new RegistryError({ message: `Registry at ${absolutePath} is not valid: ${describeIssue(error)}` })),
  );

  const seen = new Set<string>();
  const projects: ResolvedRegistryProject[] = [];
  for (const input of parsed.projects) {
    if (seen.has(input.id)) {
      return yield* new RegistryError({ message: `Registry project id "${input.id}" is duplicated` });
    }
    seen.add(input.id);

    const kernelRoot = resolveFrom(directory, input.kernelRoot);
    const manifest = yield* readManifest(kernelRoot);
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

  const registry: LoadedRegistry = {
    path: absolutePath,
    directory,
    registryVersion: 1,
    projects,
  };
  return registry;
});

/** The Promise facade of `loadRegistryEffect`. It rejects with a RegistryError. */
export function loadRegistry(
  registryPath = resolve(process.cwd(), "registry.json"),
): Promise<LoadedRegistry> {
  return runPromise(loadRegistryEffect(registryPath));
}
