import { buildApp } from './app.js';
import { accessJwtStartupWarning, config } from './config.js';
import { createFatalLogWriter, registerCrashHandlers } from './crash.js';
import { closePool } from './db.js';

async function main(): Promise<void> {
  const app = await buildApp();
  let shuttingDown = false;
  // 予期しない例外・未処理の Promise 拒否は、名前・メッセージ・スタックを記録して exit(1) する。
  // 2026-12-05 の本番 API クラッシュでは journal に例外もスタックも残らなかった（fail-fast は維持する）。
  registerCrashHandlers(process, {
    writeLog: createFatalLogWriter(app.log),
    exit: (code) => process.exit(code),
    isShuttingDown: () => shuttingDown,
  });

  const accessWarning = accessJwtStartupWarning(config);
  if (accessWarning) app.log.warn(accessWarning);
  const close = async (signal: string) => {
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => void close('SIGTERM'));
  process.on('SIGINT', () => void close('SIGINT'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    {
      port: config.port,
      host: config.host,
      env: config.appEnv,
      nodeEnv: config.nodeEnv,
      version: config.appVersion,
      commit: config.commitSha,
    },
    'mirai-sf intake api started',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
