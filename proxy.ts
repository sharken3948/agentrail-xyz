import { NextResponse, type NextRequest } from "next/server";
import { routedHostAllowed } from "./lib/storage/request-boundary";

export function proxy(request: NextRequest) {
  if (!routedHostAllowed(request.headers)) {
    return new NextResponse(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image).*)"] };
