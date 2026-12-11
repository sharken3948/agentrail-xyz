import "server-only";
// Web-only: whether every worker slot is taken, for a notice before a visitor signs anything.
import { workerLifecycle } from "./runtime";
import { workerSlots } from "./worker-lifecycle";

export async function copySlotsFull() {
  try { return (await workerLifecycle.slots()).length >= workerSlots; } catch { return false; }
}
