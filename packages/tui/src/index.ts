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

  // Help only needs the CLI parser and the small process-marker registry.
  // It intentionally avoids runtime environment, updater and proxy modules.
  if (helpRequest) {
    const prefixProcess = await preparePrefixProcessIfNeeded();
    try {
      const { runTuiCli } = await import('./cli/main.js');
      await runTuiCli({ allowStartupEnvironmentSelection: internalPackage });
    } finally {
      prefixProcess.remove();
    }
    return;
  }

  // The shell of an agent is started without `ALRAN_DATA_DIR`. For `alran
  // schedule` there, the program that runs the agent names it instead.
  if (
    args.find((argument) => !argument.startsWith('-')) === 'schedule' &&
    !process.env.ALRAN_DATA_DIR &&
    process.env.ALRAN_SCHEDULE_DATA_DIR
  ) {
    process.env.ALRAN_DATA_DIR = process.env.ALRAN_SCHEDULE_DATA_DIR;
  }

  // The smallest modules load first so the compile cache can be enabled
  // before the heavier startup modules; everything imported afterwards comes
  // out of the cache instead of compiling anew on every start.
  const [
    { getTuiDataDirPath },
    { enableTuiCompileCache },
    { ALRAN_CODE_VERSION },
    { limitYoungGeneration },
  ] = await Promise.all([
    import('./runtime/data-dir.js'),
    import('./cli/compile-cache.js'),
    import('./build-info.js'),
    import('./cli/young-generation.js'),
  ]);
  limitYoungGeneration();
  const dataDir = getTuiDataDirPath();
  enableTuiCompileCache(dataDir, ALRAN_CODE_VERSION);

  // These modules are independent. Load them together so the regular `exec`
  // path does not pay a sequence of dynamic-import round trips before the
  // first model request. The proxy is injected into runTuiCli, avoiding a
  // second lazy import inside command startup.
  const [
    { configureTuiRuntimeEnvironment, resolveTuiStartupEnvironmentOption },
    { prepareAlranPrefixProcess },
    { configureTuiNetworkProxy },
  ] = await Promise.all([
    import('./cli/environment.js'),
    import('./update/prefix-update.js'),
    import('./cli/network-proxy.js'),
  ]);

  let startupBuildEnvironment: ReturnType<typeof resolveTuiStartupEnvironmentOption>;
  try {
    startupBuildEnvironment = resolveTuiStartupEnvironmentOption(args, internalPackage);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  configureTuiRuntimeEnvironment({
    dataDir,
    ...(startupBuildEnvironment ? { startupBuildEnvironment } : {}),
  });
  const prefixProcess = await prepareAlranPrefixProcess();
  try {
    const { runTuiCli } = await import('./cli/main.js');
    await runTuiCli({
      allowStartupEnvironmentSelection: internalPackage,
      configureNetworkProxy: configureTuiNetworkProxy,
    });
  } finally {
    prefixProcess.remove();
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
