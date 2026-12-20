export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export function consoleLogger(quiet = false): Logger {
  return {
    debug: quiet ? () => {} : (m, ...a) => console.debug(`[hearth:debug] ${m}`, ...a),
    info: quiet ? () => {} : (m, ...a) => console.log(`[hearth] ${m}`, ...a),
    warn: (m, ...a) => console.warn(`[hearth:warn] ${m}`, ...a),
    error: (m, ...a) => console.error(`[hearth:error] ${m}`, ...a),
  };
}
