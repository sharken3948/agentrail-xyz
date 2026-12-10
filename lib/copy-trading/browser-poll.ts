// Polls a pending copy-trading state while the tab is visible. Hidden tabs pause polling;
// becoming visible or focused refreshes at once and resumes. The caller stops it once the state settles.
export const pendingPollMs = 20_000;

type PollEnv = {
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  window: Pick<Window, "setInterval" | "clearInterval" | "addEventListener" | "removeEventListener">;
};

export function pollWhileVisible(run: () => void, intervalMs = pendingPollMs, env?: PollEnv) {
  const { document: doc, window: win } = env ?? { document, window };
  let timer: number | undefined;
  const visible = () => doc.visibilityState !== "hidden";
  const stop = () => { if (timer !== undefined) win.clearInterval(timer); timer = undefined; };
  const start = () => { if (timer === undefined) timer = win.setInterval(run, intervalMs); };
  const visibility = () => { if (visible()) { run(); start(); } else stop(); };
  const focus = () => { if (visible()) run(); };
  if (visible()) start();
  doc.addEventListener("visibilitychange", visibility);
  win.addEventListener("focus", focus);
  return () => {
    stop();
    doc.removeEventListener("visibilitychange", visibility);
    win.removeEventListener("focus", focus);
  };
}
