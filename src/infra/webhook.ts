/** Outbound HTTP senders shared by the HTTP Source's feedback Channels and the dreaming summary: a generic JSON webhook and WeCom group robots. */
import { z } from 'zod'

/** How long one outbound webhook request may take before it counts as failed and is retried. */
export const WEBHOOK_TIMEOUT_MS = 15_000
/** A WeCom group robot accepts at most this many bytes of markdown. */
export const WECOM_GROUP_MAX_BYTES = 4096

/** Posts one JSON body; a non-2xx answer throws so a caller that retries can recover from a fixed receiver or credential. */
export async function postJson(url: string, headers: readonly { name: string; value: string }[], body: unknown,
  timeoutMs = WEBHOOK_TIMEOUT_MS): Promise<void> {
  const merged: Record<string, string> = { 'content-type': 'application/json' }
  for (const header of headers) merged[header.name.toLowerCase()] = header.value
  const response = await fetch(url, { method: 'POST', headers: merged, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`The outbound webhook answered HTTP ${response.status}`)
}

const GroupAnswerSchema = z.looseObject({ errcode: z.number().default(0), errmsg: z.string().default('') })
/** Posts markdown to a WeCom group robot; a non-zero `errcode` throws so a caller that retries can recover. */
export async function postWecomGroup(url: string, markdown: string, timeoutMs = WEBHOOK_TIMEOUT_MS): Promise<void> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { content: markdown } }), signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`The WeCom group bot answered HTTP ${response.status}`)
  const answer = GroupAnswerSchema.parse(await response.json())
  if (answer.errcode !== 0) throw new Error(`The WeCom group bot answered ${answer.errcode}: ${answer.errmsg}`)
}

/** Keeps `text` at most `max` UTF-8 bytes without cutting a character. */
export function truncateBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text
  const ellipsis = '…'
  const budget = max - Buffer.byteLength(ellipsis)
  let kept = '', bytes = 0
  for (const character of text) {
    const size = Buffer.byteLength(character)
    if (bytes + size > budget) break
    kept += character; bytes += size
  }
  return kept + ellipsis
}
