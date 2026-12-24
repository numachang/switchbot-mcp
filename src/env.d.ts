import type { Env as WorkerEnv } from "./config";

/* cloudflare:workers の env と exports の型 */
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
    interface GlobalProps {
      mainModule: typeof import("./worker");
      durableNamespaces: "Home";
    }
  }
}
