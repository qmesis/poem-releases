/**
 * Checks a release right after it is out: the version before it, installed as a player would have
 * it, must offer the new one, install it and start it.
 *
 * node scripts/check-update.ts <path to the installed poem.exe> <new version>
 */
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { powershell, withDesktopApp } from "./desktop-app.ts";

const [exe, version] = process.argv.slice(2);
if (!exe || !version) throw new Error("Usage: node scripts/check-update.ts <poem.exe> <version>");

const installed = (): string =>
  powershell(`(Get-Item '${exe}' -ErrorAction SilentlyContinue).VersionInfo.ProductVersion`).trim();
const isRunning = (): boolean =>
  powershell(
    `@(Get-Process -Name '${basename(exe, ".exe")}' -ErrorAction SilentlyContinue).Count`,
  ).trim() !== "0";

const before = installed();
if (before === version) throw new Error(`${version} is installed already`);

await withDesktopApp(exe, async ({ run, until, shows, click, hasClosed }) => {
  await shows("Paste item", 60);
  // The app looks once when it starts, and GitHub may take a moment to show a release.
  await until(`the offer of ${version}`, 180, async () => {
    const offer = JSON.stringify(`Version ${version} is ready`);
    for (let second = 0; second < 15; second += 1) {
      // oxlint-disable-next-line no-await-in-loop
      if (await run(`document.body.innerText.includes(${offer})`)) return true;
      // oxlint-disable-next-line no-await-in-loop
      await sleep(1000);
    }
    await run("location.reload()");
    return false;
  });
  await click("Update and restart");

  const end = Date.now() + 180_000;
  while (!(hasClosed() && installed() === version && isRunning())) {
    if (Date.now() > end) {
      throw new Error(
        `Closed: ${hasClosed()}, installed: ${installed()}, running again: ${isRunning()}`,
      );
    }
    // oxlint-disable-next-line no-await-in-loop
    await sleep(2000);
  }
  console.log(`${before} updated itself to ${version} and started again.`);
});
