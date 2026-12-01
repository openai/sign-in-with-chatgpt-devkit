import { expect, test } from "bun:test"

import { createInProcessLock } from "@semantic-explorer/chatgpt/platform"
import { OpenAI } from "openai"

import { createMemoryArea } from "../storage/memory-area"
import {
  clearModelList,
  modelListRecord,
  refreshModelList,
  savedSettingsRecord,
  writeSetting,
} from "./settings-storage"

const response = (): Response => Response.json({ models: [{ slug: "alpha", visibility: "list" }] })

const storage = { lock: createInProcessLock(), readAccountId: () => Promise.resolve("alice") }

test("a quota failure still returns the fresh account models", async () => {
  const sdk = new OpenAI({ apiKey: "test", fetch: () => Promise.resolve(response()) })
  const record = modelListRecord({
    ...createMemoryArea(),
    set: () => Promise.reject(new Error("Storage quota exceeded")),
  })
  const listed = await refreshModelList(
    sdk,
    record,
    Date.now,
    "alice",
    new AbortController().signal,
    storage
  )
  expect(listed).toMatchObject({ ok: true, value: [{ slug: "alpha" }] })
})

test("the first request can use the models while storage is still saving them", async () => {
  const sdk = new OpenAI({ apiKey: "test", fetch: () => Promise.resolve(response()) })
  const saved = Promise.withResolvers<null>()
  const record = modelListRecord({
    ...createMemoryArea(),
    set: async () => {
      await saved.promise
    },
  })
  try {
    const listed = await refreshModelList(
      sdk,
      record,
      Date.now,
      "alice",
      new AbortController().signal,
      storage
    )
    expect(listed).toMatchObject({ ok: true, value: [{ slug: "alpha" }] })
  } finally {
    saved.resolve(null)
  }
})

test("sign-out prevents a delayed model list from reaching storage", async () => {
  const started = Promise.withResolvers<null>()
  const pending = Promise.withResolvers<Response>()
  const sdk = new OpenAI({
    apiKey: "test",
    fetch: () => {
      started.resolve(null)
      return pending.promise
    },
  })
  const record = modelListRecord(createMemoryArea())
  const account = new AbortController()
  const listed = refreshModelList(sdk, record, Date.now, "alice", account.signal, storage)
  await started.promise
  account.abort()
  pending.resolve(response())
  expect(await listed).toMatchObject({ error: { kind: "cancelled" }, ok: false })
  expect(await record.read()).toBeNull()
})

test("only model lists associated with an account are reusable", async () => {
  const sdk = new OpenAI({ apiKey: "test", fetch: () => Promise.resolve(response()) })
  const area = createMemoryArea()
  const record = modelListRecord(area)
  await area.set(record.key, JSON.stringify({ fetchedAt: 0, models: [] }))
  expect(await record.read()).toBeNull()
  await refreshModelList(sdk, record, () => 1, "alice", new AbortController().signal, storage)
  expect(await storage.lock(record.key, record.read)).toMatchObject({
    accountId: "alice",
    fetchedAt: 1,
    models: [{ slug: "alpha" }],
  })
})

test("a panel that missed the sign-out notification cannot restore the old model list", async () => {
  const record = modelListRecord(createMemoryArea())
  const started = Promise.withResolvers<null>()
  const pending = Promise.withResolvers<Response>()
  let accountId: string | null = "alice"
  const access = { lock: createInProcessLock(), readAccountId: () => Promise.resolve(accountId) }
  const sdk = new OpenAI({
    apiKey: "test",
    fetch: () => {
      started.resolve(null)
      return pending.promise
    },
  })
  const listed = refreshModelList(
    sdk,
    record,
    Date.now,
    "alice",
    new AbortController().signal,
    access
  )
  await started.promise
  accountId = null
  await clearModelList(record, access.lock)
  pending.resolve(response())
  await listed
  expect(await access.lock(record.key, record.read)).toBeNull()
})

test("worker cleanup wins over a model write already in progress", async () => {
  const area = createMemoryArea()
  const started = Promise.withResolvers<null>()
  const pending = Promise.withResolvers<null>()
  const record = modelListRecord({
    ...area,
    set: async (key, value) => {
      started.resolve(null)
      await pending.promise
      await area.set(key, value)
    },
  })
  const sdk = new OpenAI({ apiKey: "test", fetch: () => Promise.resolve(response()) })
  await refreshModelList(sdk, record, Date.now, "alice", new AbortController().signal, storage)
  await started.promise
  const cleared = clearModelList(record, storage.lock)
  pending.resolve(null)
  await cleared
  expect(await record.read()).toBeNull()
})

test("two panels changing different preferences preserve both picks", async () => {
  const area = createMemoryArea()
  const lock = createInProcessLock()
  const first = savedSettingsRecord(area)
  const second = savedSettingsRecord(area)
  await Promise.all([
    writeSetting(first, "model", "alpha", lock),
    writeSetting(second, "tier", "quick", lock),
  ])
  expect(await first.read()).toEqual({ effort: null, model: "alpha", tier: "quick" })
})
