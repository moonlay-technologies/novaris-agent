import * as configUtils from './config';

/** The writable folder that holds config.json. Its getter is being renamed, so either name is accepted. */
export function getStateDirectory(): string {
  const { getDataDirectory, getInstallDirectory } = configUtils as unknown as Record<string, (() => string) | undefined>;
  return (getDataDirectory ?? getInstallDirectory ?? process.cwd)();
}
