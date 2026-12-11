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

// Wallet & Account announces an owner receipt change so the steps panel reloads its account reads.
export const accountChanged = "agentrail:copy-account-changed";
export function announceAccountChange(target: Pick<Window, "dispatchEvent"> = window) {
  target.dispatchEvent(new Event(accountChanged));
}

type ReceiptState = { hash: string; state: string };
// True when the receipt list differs in any hash or state.
export function receiptsChanged(before: readonly ReceiptState[] | undefined | null, after: readonly ReceiptState[] | undefined | null) {
  const a = before ?? [], b = after ?? [];
  return a.length !== b.length || b.some(item => !a.some(prior => prior.hash === item.hash && prior.state === item.state));
}
