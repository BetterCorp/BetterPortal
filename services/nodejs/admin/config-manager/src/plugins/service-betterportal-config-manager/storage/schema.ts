import * as av from "anyvali";

export const FilePlatformConfigStorageSchema = av.object({
  backend: av.literal("file"),
  configPath: av.string().minLength(1)
});

export const PostgresPlatformConfigStorageSchema = av.object({
  backend: av.literal("postgres"),
  connectionString: av.string().minLength(1),
  tableName: av.optional(av.string().minLength(1)),
  rowId: av.optional(av.string().minLength(1)),
  /** Existing YAML source to import when the PostgreSQL row is first created. */
  legacyConfigPath: av.optional(av.string().minLength(1))
});

export const PlatformConfigStorageSchema = av.union([
  FilePlatformConfigStorageSchema,
  PostgresPlatformConfigStorageSchema
]).default(defaultStorageConfig());

export function defaultStorageConfig(): { backend: "file"; configPath: string } {
  return {
    backend: "file",
    configPath: "./bp-config.yaml"
  };
}

export type PlatformConfigStorage = typeof PlatformConfigStorageSchema["_output"];
