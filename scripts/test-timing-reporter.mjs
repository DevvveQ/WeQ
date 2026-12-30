import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';

export function fileCosts(root, files) {
  return Object.fromEntries(
    files
      .map((file) => {
        const diag = typeof file.diagnostic === 'function' ? file.diagnostic() : null;
        const filepath = file.filepath ?? file.moduleId;
        const cost = diag
          ? [
              diag.prepareDuration,
              diag.environmentSetupDuration,
              diag.collectDuration,
              diag.setupDuration,
              diag.duration,
            ].reduce(
              (sum, duration) => sum + (Number.isFinite(duration) && duration > 0 ? duration : 0),
              0,
            )
          : [
              file.prepareDuration,
              file.environmentLoad,
              file.collectDuration,
              file.setupDuration,
              file.result?.duration,
            ].reduce(
              (sum, duration) => sum + (Number.isFinite(duration) && duration > 0 ? duration : 0),
              0,
            );
        return [relative(root, filepath).replaceAll('\\', '/'), Math.max(1, Math.round(cost))];
      })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export default class TimingReporter {
  onInit(ctx) {
    this.root = ctx.config.root;
  }

  writeTimings(files = []) {
    const output = process.env.WEQ_TEST_TIMINGS;
    if (!output) return;
    writeFileSync(
      output,
      `${JSON.stringify(
        {
          version: 1,
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          files: fileCosts(this.root, files),
        },
        null,
        2,
      )}\n`,
    );
  }

  onTestRunEnd(testModules = []) {
    this.writeTimings(testModules);
  }
}
