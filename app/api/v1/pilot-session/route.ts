import { createPilotSessionHandler } from "@/lib/storage/pilot-session";
import { deployment, pilot } from "@/lib/storage/runtime";

export const maxDuration = 10;
export const POST = createPilotSessionHandler(deployment, pilot.store);
