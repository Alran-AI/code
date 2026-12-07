#!/usr/bin/env node

function isHelpRequest(args: readonly string[]): boolean {
  const separator = args.indexOf('--');
  const optionArgs = separator === -1 ? args : args.slice(0, separator);
  return optionArgs.some((argument) => argument === '--help' || argument === '-h');
}

async function preparePrefixProcessIfNeeded(): Promise<
  { readonly remove: () => void }
> {
  if (process.env.ALRAN_UPDATE_PARENT_PID) {
    const { prepareAlranPrefixProcess } = await import('./update/prefix-update.js');
    return prepareAlranPrefixProcess();
  }
  // Help/version still load package modules from the active npm prefix. Register
  // the lightweight process marker so an updater cannot swap those files while
  // the command is running, without loading the full update/installer stack.
  const { registerAlranPrefixProcess } = await import('./update/prefix-process-registry.js');
  return { remove: registerAlranPrefixProcess() ?? (() => undefined) };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const helpRequest = isHelpRequest(args);
  const internalPackage = false;
  const prefixProcess = helpRequest
    ? await preparePrefixProcessIfNeeded()
    : await (await import('./update/prefix-update.js')).prepareAlranPrefixProcess();

  try {
    if (!helpRequest) {
      const [{ getTuiDataDirPath }, { configureTuiRuntimeEnvironment }] = await Promise.all([
        import('./runtime/data-dir.js'),
        import('./cli/environment.js'),
      ]);
      configureTuiRuntimeEnvironment({ dataDir: getTuiDataDirPath() });
    }

    const { runTuiCli } = await import('./cli/main.js');
    await runTuiCli({ allowStartupEnvironmentSelection: internalPackage });
  } finally {
    prefixProcess?.remove();
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
  const prefixProcess = await preparePrefixProcessIfNeeded();
  try {
    const {
      ALRAN_CODE_SUPPORTED_NODE_VERSIONS,
      ALRAN_CODE_VERSION,
      supportsTuiNodeVersion,
    } = await import('./build-info.js');
    if (!supportsTuiNodeVersion()) {
      process.stderr.write(
        `Alran Code supports Node.js ${ALRAN_CODE_SUPPORTED_NODE_VERSIONS}; current version is ${process.versions.node}.\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(`${ALRAN_CODE_VERSION}\n`);
    }
  } finally {
    prefixProcess?.remove();
  }
} else {
  await main();
}
