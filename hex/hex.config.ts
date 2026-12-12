import { defineHexConfig } from "@hex/commands"

// Hex hands scripts no word timings, so the model's punctuation is the only pause signal: it ends a
// sentence on a long pause, which mid-dictation reads better as a semicolon than a new sentence.
const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "st", "vs", "etc", "jr", "sr"])

export function pausesToSemicolons(text: string): string {
  const parts = text.split(/([ \t]+)/)
  for (let i = 0; i + 2 < parts.length; i += 2) {
    const word = parts[i]
    const stem = word.slice(0, -1)
    if (!word.endsWith(".") || stem === "" || stem.includes(".")) continue
    if (ABBREVIATIONS.has(stem.toLowerCase())) continue
    parts[i] = `${stem};`
    const next = parts[i + 2]
    if (/^[A-Z][a-z]/.test(next)) parts[i + 2] = next[0].toLowerCase() + next.slice(1)
  }
  return parts.join("")
}

export default defineHexConfig({
  transformations: {
    "pause-semicolons": {
      name: "Long pauses as semicolons",
      description: "A full stop mid-dictation becomes a semicolon and the next word stays lowercase",
      transform: (text) => pausesToSemicolons(text),
    },
  },
})
