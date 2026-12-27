import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";

// Runs the TypeScript of siliconflower with its own tsconfig.json. On its own, tsx reads the one in
// the current folder, and the `paths` of an opened repository would replace our imports with its code.
register({ tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)) });
