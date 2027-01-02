/** Imported first by test-rules: no outbound connections (no database needed; env left as the tests set it). */
import { isolate } from "./isolation.js";

isolate({ needsDatabase: false, testEnv: false });
