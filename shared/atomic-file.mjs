import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// Windows readers and antivirus can briefly hold either file open. Retrying the
// rename keeps the destination atomic; never remove it as a fallback.
export async function replaceFile(source, destination, options = {}) {
  const move = options.rename || rename, wait = options.wait || delay;
  const attempts = options.attempts || 24;
  for (let attempt = 0; ; attempt++) {
    try {
      await options.beforeReplace?.();
      await move(source, destination);
      return;
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt + 1 >= attempts) throw error;
      await wait(Math.min(500, 20 * 2 ** attempt));
    }
  }
}
