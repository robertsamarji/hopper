const isDebugEnabled = (): boolean => {
  const debug = process.env.DEBUG;

  return debug !== undefined && debug.length > 0;
};

export const logger = {
  debug: (...args: unknown[]) => {
    if (isDebugEnabled()) {
      console.log("[DEBUG]", ...args);
    }
  },

  info: (...args: unknown[]) => {
    console.log("[INFO]", ...args);
  },

  warn: (...args: unknown[]) => {
    console.warn("[WARN]", ...args);
  },

  error: (...args: unknown[]) => {
    console.error("[ERROR]", ...args);
  },
};
