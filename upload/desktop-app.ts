/**
 * Starts the built Windows app and works its page like a player would, for the checks around a
 * release. WebView2 lets us in through its debugging port.
 */
import { execFileSync, spawn } from "node:child_process";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9333;
export const powershell = (command: string, input = ""): string =>
  execFileSync("powershell", ["-NoProfile", "-Command", command], { input, encoding: "utf8" });
const ARGUMENTS = `--remote-debugging-port=${PORT}`;

export interface DesktopApp {
  /** Works the panel on top of the game instead of the app's main page. */
  overlay: () => Promise<Pick<DesktopApp, "run" | "shows">>;
  /** Runs code in the page with what lies on items. */
  marks: () => Promise<DesktopApp["run"]>;
  /** The same in the page with the commands. */
  palette: () => Promise<DesktopApp["run"]>;
  /** Runs code in the page and returns its value. */
  run: (code: string) => Promise<unknown>;
  /** Tries until something comes out of it. Gives up when the app closes. */
  until: <T>(what: string, seconds: number, attempt: () => Promise<T>) => Promise<NonNullable<T>>;
  shows: (text: string, seconds: number) => Promise<unknown>;
  click: (text: string) => Promise<unknown>;
  hasClosed: () => boolean;
}

const notConnected = async (): Promise<unknown> => "Not connected";

/** Starts the app, goes through the steps and ends this program. */
export async function withDesktopApp(
  exe: string,
  steps: (app: DesktopApp) => Promise<void>,
): Promise<never> {
  if (process.env["GITHUB_ACTIONS"]) {
    // The variable below isn't enough on GitHub's machines, which throw this setting away afterwards.
    const key = String.raw`HKLM\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments`;
    execFileSync("reg", ["add", key, "/v", basename(exe), "/t", "REG_SZ", "/d", ARGUMENTS, "/f"]);
  }

  /** What the page shows, once we are connected to it. */
  let describePage = notConnected;

  const app = spawn(exe, {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: ARGUMENTS,
      POEM_TRACE: "1",
    },
    stdio: "inherit",
  });

  async function until<T>(
    what: string,
    seconds: number,
    attempt: () => Promise<T>,
  ): Promise<NonNullable<T>> {
    let last: unknown;
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      if (app.exitCode !== null) throw new Error(`The app closed itself with code ${app.exitCode}`);
      try {
        // oxlint-disable-next-line no-await-in-loop
        const result = await attempt();
        if (result) return result;
      } catch (error) {
        last = error;
      }
      // oxlint-disable-next-line no-await-in-loop
      await sleep(100);
    }
    throw new Error(`Gave up waiting for ${what}`, { cause: last });
  }

  const sockets: WebSocket[] = [];
  /** Connects to one of the app's pages. */
  async function connect(
    name: "index" | "overlay" | "marks" | "palette",
  ): Promise<DesktopApp["run"]> {
    const address = await until("the window", 60, async () => {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`, {
        signal: AbortSignal.timeout(5000),
      });
      const pages = (await response.json()) as {
        type: string;
        url: string;
        webSocketDebuggerUrl: string;
      }[];
      return pages.find(
        ({ type, url }) =>
          type === "page" &&
          // A page that is still to load could be any of them.
          url.includes("tauri.localhost") &&
          (/(\w+)\.html/.exec(url)?.[1] ?? "index") === name,
      )?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(address);
    sockets.push(socket);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", () => reject(new Error("The debugging port refused us")));
      setTimeout(() => reject(new Error("The debugging port did not answer")), 10_000);
    });
    let sent = 0;
    return (code: string): Promise<unknown> =>
      new Promise((resolve, reject) => {
        sent += 1;
        const id = sent;
        // An answer never comes if the page is replaced in the meantime.
        setTimeout(() => reject(new Error("The page did not answer")), 5000);
        const listen = ({ data }: MessageEvent<string>): void => {
          const answer = JSON.parse(data) as {
            id: number;
            result?: { result: { value?: unknown }; exceptionDetails?: unknown };
          };
          if (answer.id !== id) return;
          socket.removeEventListener("message", listen);
          const { result } = answer;
          if (!result || result.exceptionDetails) reject(new Error(data));
          else resolve(result.result.value);
        };
        socket.addEventListener("message", listen);
        const params = { expression: code, returnByValue: true, userGesture: true };
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params }));
      });
  }
  const showsOn =
    (run: DesktopApp["run"]) =>
    (text: string, seconds: number): Promise<unknown> =>
      until(`"${text}"`, seconds, () =>
        run(`document.body.innerText.includes(${JSON.stringify(text)})`),
      );

  try {
    const run = await connect("index");
    const overlay: DesktopApp["overlay"] = async () => {
      const runThere = await connect("overlay");
      return { run: runThere, shows: showsOn(runThere) };
    };
    const shows = showsOn(run);
    describePage = () => run(`location.href + "\\n" + document.body?.innerText.slice(-2500)`);
    const click = (text: string): Promise<unknown> =>
      until(`the button "${text}"`, 20, () =>
        run(`(() => {
          const button = [...document.querySelectorAll("button:enabled")]
            .find((each) => each.innerText.includes(${JSON.stringify(text)}));
          button?.click();
          return Boolean(button);
        })()`),
      );

    await steps({
      overlay,
      marks: () => connect("marks"),
      palette: () => connect("palette"),
      run,
      until,
      shows,
      click,
      hasClosed: () => app.exitCode !== null,
    });
    for (const socket of sockets) socket.close();
  } catch (error) {
    // What the app was doing, because nobody can look at the screen there.
    console.log(`Exit code: ${app.exitCode}`);
    console.log(await describePage().catch(String));
    console.log(
      powershell(`
        Get-Process -Id ${app.pid} | Format-List Name, MainWindowTitle, Responding, StartTime
        (Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'").Count
        Get-NetTCPConnection -State Listen -LocalPort ${PORT} -ErrorAction SilentlyContinue | Format-List
        exit 0
      `),
    );
    throw error;
  } finally {
    app.kill();
  }

  // Whatever is left of the connection or the app must not keep this running.
  process.exit(0);
}
