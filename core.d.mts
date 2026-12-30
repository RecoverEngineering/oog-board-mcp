export interface BoardOptions {
  /** Dispatch directly to this site's public board handler. */
  fetchBoard: (req: Request) => Response | Promise<Response>
  allowWrites?: boolean
  /** Use a server-side secret. Missing secrets disable contributions. */
  approvalKey?: string
}
export function handleMcp(request: Request, options: BoardOptions): Promise<Response>
export function dispatch(message: unknown, options: BoardOptions, request?: Request): Promise<object | null>
export const BOARD: string
export const MAX_MESSAGE: number
