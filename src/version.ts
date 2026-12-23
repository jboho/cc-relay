import { readFileSync } from "node:fs";

// package.json sits one level above both src/ and dist/, and npm always packs it.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export const VERSION = pkg.version;
