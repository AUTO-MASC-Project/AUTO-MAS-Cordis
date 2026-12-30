/** Titles longer than this many full-width characters read as a sentence, not as a label. */
const longest = 28

function width(text: string) {
  let total = 0
  for (const char of text) total += char.charCodeAt(0) < 256 ? .5 : 1
  return total
}

/**
 * Splits a schema description into the label of a setting and the hint below it. A schema usually has no title of its own, so its
 * first sentence serves as one when it is short enough. Without a short start the label is left to the caller.
 */
export function splitDescription(text: string): { title?: string; hint: string } {
  const description = text.trim()
  const end = /[。；：\n]|$/u.exec(description)!.index
  const sentence = description.slice(0, end)
  // A link would lose its address.
  if (/\]\(|https?:/u.test(sentence)) return { hint: description }
  const label = (text: string) => text.replace(/[`*]/gu, '').trim()
  const rest = description.slice(end + 1).trim()
  if (sentence && width(label(sentence)) <= longest) return { title: label(sentence), hint: rest }
  // A long start may still fit without its closing remark in brackets, which then opens the hint.
  const [, start, note] = /^(.+)（([^（）]*)）$/u.exec(sentence) ?? []
  if (start && width(label(start)) <= longest) return { title: label(start), hint: `${note}。${rest}` }
  return { hint: description }
}
