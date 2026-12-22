import type { ReplyOutcome } from "../../src/text"
import type { Fixture } from "./fixtures"

export function passes({ expected, reject }: Pick<Fixture, "expected" | "reject">, reply: ReplyOutcome): boolean {
  if (expected === "none") return reply.text === undefined
  return reply.text !== undefined && expected.test(reply.text) && !reject?.test(reply.text)
}

export function median(values: readonly number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : sorted.length ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2) : undefined
}
