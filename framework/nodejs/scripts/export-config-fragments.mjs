import { mkdir, writeFile } from "node:fs/promises";
import { UuidV7Schema } from "../lib/contracts/common.js";

const fragments = [{ name: "UuidV7Schema", document: UuidV7Schema.export("portable") }];
const directory = new URL("../bsb/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL("config-fragments.json", directory), JSON.stringify({ formatVersion: 1, fragments }, null, 2) + "\n");
