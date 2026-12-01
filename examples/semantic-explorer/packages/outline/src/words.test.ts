import { describe, expect, test } from "bun:test"

import { createTextFlow } from "./text-flow.ts"
import { countTokenWords, countWords, leadingWords } from "./words.ts"

const JAPANESE = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。"
const CHINESE = "这是一个很长的中文段落，没有空格。"
const THAI = "สวัสดีครับผมชื่อสมชายและผมเป็นนักเรียน"

describe("countWords", () => {
  test("counts text in spaced scripts by its whitespace-separated tokens", () => {
    expect(countWords("It's a well-known fact, isn't it?")).toBe(6)
    expect(countWords("Warming of 1.26 °C since 1850–1900 (IPCC)")).toBe(7)
    expect(countWords("naïve café — déjà vu")).toBe(5)
    expect(countWords("안녕하세요 저는 학생입니다")).toBe(3)
  })

  test("uses next-line as a word boundary in streamed text", () => {
    expect(createTextFlow(1).take("one\u0085two")).toBe("one…")
  })

  test("counts text in scripts written without spaces by its words", () => {
    for (const text of [JAPANESE, CHINESE, THAI]) {
      const words = countWords(text)

      expect(words).toBeGreaterThan(5)
      expect(words).toBeLessThan(text.length)
    }
  })

  test("grows with the length of unspaced text", () => {
    expect(countWords(JAPANESE.repeat(10))).toBe(countWords(JAPANESE) * 10)
  })

  test("counts each token of mixed text by its own script", () => {
    expect(countWords(`Tokyo ${JAPANESE} is big`)).toBe(3 + countWords(JAPANESE))
  })

  test("counts a token of punctuation as one word in any script", () => {
    expect(countTokenWords("—")).toBe(1)
    expect(countTokenWords("。")).toBe(1)
  })
})

describe("leadingWords", () => {
  test("returns short text as it is", () => {
    expect(leadingWords("Short one.", 8)).toBe("Short one.")
    expect(leadingWords(CHINESE.slice(0, 4), 8)).toBe(CHINESE.slice(0, 4))
  })

  test("cuts spaced text after the last whole word and marks the cut", () => {
    expect(leadingWords("one two three four five", 3)).toBe("one two three…")
  })

  test("uses only whole words of a fractional budget in mixed-script text", () => {
    const text = `Tokyo ${JAPANESE}`

    expect(leadingWords(text, 2.5)).toBe(leadingWords(text, 2))
  })

  test("cuts unspaced text inside its single token, at a word boundary", () => {
    const cut = leadingWords(JAPANESE, 8)

    expect(cut.endsWith("…")).toBe(true)
    expect(JAPANESE.startsWith(cut.slice(0, -1))).toBe(true)
    expect(countWords(cut.slice(0, -1))).toBe(8)
    expect(cut.length).toBeLessThan(JAPANESE.length)
  })
})
