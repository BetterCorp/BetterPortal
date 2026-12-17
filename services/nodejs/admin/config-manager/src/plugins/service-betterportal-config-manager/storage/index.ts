import { defaultStorageConfig, type PlatformConfigStorage } from "./schema.js";
import path from "node:path";
import type { PlatformConfigStore } from "@betterportal/framework";
import {
  type StorageOptions
} from "./core.js";
import { FileStorage } from "./file.js";
import { PostgresStorage } from "./postgres.js";

export * from "./core.js";
export * from "./file.js";
export * from "./postgres.js";

export * from "./schema.js";

export function createStorage(options: StorageOptions): PlatformConfigStore {
  if (options.backend === "postgres") {
    return new PostgresStorage(options);
  }

  return new FileStorage(options.configPath);
}

export function createStorageFromConfig(
  storage: PlatformConfigStorage | undefined,
  cwd: string
): { store: PlatformConfigStore; backend: "file" | "postgres"; legacyConfigPath?: string } {
  const resolvedStorage = storage ?? defaultStorageConfig();

  if (resolvedStorage.backend === "postgres") {
    return {
      backend: "postgres",
      store: createStorage(resolvedStorage),
      legacyConfigPath: path.resolve(cwd, resolvedStorage.legacyConfigPath ?? "./bp-config.yaml")
    };
  }

  return {
    backend: "file",
    store: createStorage({
      backend: "file",
      configPath: path.isAbsolute(resolvedStorage.configPath)
        ? resolvedStorage.configPath
        : path.resolve(cwd, resolvedStorage.configPath)
    })
  };
}
