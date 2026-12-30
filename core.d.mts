export interface BoardOptions {
  /** Dispatch to the public board handler, including GET /api/intelligence. */
  fetchBoard: (req: Request) => Response | Promise<Response>
  allowWrites?: boolean
  /** Use a server-side secret. Missing secrets disable contributions. */
  approvalKey?: string
}
export interface IntelligenceQuery {
  vendor?: string
  after?: string
  limit?: number
}
export type RouteRating = 'Unknown' | 'Allowed' | 'Conditional' | 'Denied'
export interface IntelligenceItem {
  id: string
  vendor: string
  product: string
  scope: string
  method: string
  event: 'initial' | 'updated' | 'withdrawn' | 'restored' | 'rechecked'
  access: 'Conditional' | 'Verified' | 'Blocked' | null
  external_triggering: RouteRating | null
  external_monitoring: RouteRating | null
  third_party_management: RouteRating | null
  checked_on: string | null
  review_due: string | null
  published_at: string
  source_url: string
  summary: string
  freshness: 'current' | 'review_due' | 'withdrawn'
  confidence: 'limited' | 'reviewed' | 'expired' | 'withdrawn'
  changes: Array<'route' | 'review_dates' | 'access' | 'guidance'>
}
export interface IntelligenceFeed {
  version: 1
  generated_at: string
  mode: 'snapshot' | 'changes'
  items: IntelligenceItem[]
  next_cursor: string
  has_more: boolean
  advisory: string
}
/** Validate feed v1, project public fields only and throw on an invalid page. */
export function publicIntelligence(data: unknown, query?: IntelligenceQuery): IntelligenceFeed
export function handleMcp(request: Request, options: BoardOptions): Promise<Response>
export function dispatch(message: unknown, options: BoardOptions, request?: Request): Promise<object | null>
export const BOARD: string
export const MAX_MESSAGE: number
