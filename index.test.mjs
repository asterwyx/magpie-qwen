import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { QwenWorkAuthPlugin, _internal } from "./index.js"

const { parseAccountContext, walletWindows, cardNameOf, accountIdOf, migratedAccountId, sameAccount, runtimeModel } =
  _internal
const PROVIDER_ID = "qwenwork-magpie"
const LEGACY_PROVIDER_ID = "qwenwork"
const NOW = Date.parse("2026-12-24T09:00:00Z")
const DAY = 24 * 60 * 60

const ctx = (extra = {}) => ({ data: { plan: { name: "Pro" }, quota: { total: 100, used: 25 }, ...extra } })
const wallets = (pools, batches = []) => ({
  data: {
    daily_credits: { total_balance: pools.daily ?? 0 },
    monthly_credits: { total_balance: pools.monthly ?? 0 },
    longterm_credits: { total_balance: pools.longterm ?? 0 },
    active_wallets: { wallets: batches },
  },
})
const windowNamed = (out, name) => out.windows.find((w) => w.name === name)

test("the two wallet windows are the allowance: Chinese names, no aside", () => {
  const w = wallets({ daily: 0, monthly: 3, longterm: 1.5 }, [
    { balance: 3, valid_to: "2027-01-01T00:00:00+08:00" },
    { balance: 1.5, valid_to: "2027-03-01T00:00:00+08:00" },
  ])
  const out = parseAccountContext({ data: { plan: { name: "Pro" } } }, w, NOW)
  assert.equal(out.error, undefined)
  assert.deepEqual(
    out.windows.map((x) => x.name),
    ["每月积分", "长期积分"],
  )
  assert.deepEqual(windowNamed(out, "每月积分"), {
    name: "每月积分",
    balance: 3,
    unit: "积分",
    display: "3 积分",
    resetsAt: "2026-12-31T16:00:00.000Z",
    startsAt: "2026-11-30T16:00:00.000Z",
    span: 31 * DAY,
  })
  const longterm = windowNamed(out, "长期积分")
  assert.equal(longterm.balance, 1.5)
  assert.equal(longterm.resetsAt, "2027-02-28T16:00:00.000Z")
  assert.equal(longterm.span, Math.round((Date.parse("2027-02-28T16:00:00Z") - NOW) / 1000))
  assert.equal(longterm.startsAt, new Date(NOW).toISOString())
  for (const name of ["每月积分", "长期积分"]) {
    assert.equal(windowNamed(out, name).aside, undefined, `${name} routes`)
    assert.equal(windowNamed(out, name).used, undefined)
    assert.equal(windowNamed(out, name).amount, undefined)
    assert.equal(windowNamed(out, name).limit, undefined)
  }
})

test("a zero pool still routes: the card shows 0 积分, not a missing window", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 0, longterm: 2 }, [{ balance: 2, valid_to: "2027-03-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.deepEqual(
    out.windows.map((x) => x.name),
    ["每月积分", "长期积分"],
  )
  const monthly = windowNamed(out, "每月积分")
  assert.equal(monthly.balance, 0)
  assert.equal(monthly.display, "0 积分")
  assert.equal(monthly.resetsAt, undefined)
  assert.equal(windowNamed(out, "长期积分").balance, 2)
  assert.equal(windowNamed(out, "长期积分").resetsAt, "2027-02-28T16:00:00.000Z")
})

test("a zero long-term pool and two zero pools never invent a reset", () => {
  const one = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 5, longterm: 0 }, [{ balance: 5, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  const longterm = windowNamed(one, "长期积分")
  assert.equal(longterm.balance, 0)
  assert.equal(longterm.display, "0 积分")
  assert.equal(longterm.resetsAt, undefined)
  assert.equal(longterm.span, undefined)
  assert.equal(longterm.startsAt, undefined)

  const both = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 0, longterm: 0 }),
    NOW,
  )
  assert.deepEqual(
    both.windows.map((w) => [w.name, w.balance, w.resetsAt]),
    [
      ["每月积分", 0, undefined],
      ["长期积分", 0, undefined],
    ],
  )
})

test("daily credits reconcile batches but never show, and quota is not a window", () => {
  const w = wallets({ daily: 1, monthly: 5, longterm: 2 }, [
    { balance: 1, valid_to: "2026-12-24T23:00:00+08:00" },
    { balance: 5, valid_to: "2027-01-01T00:00:00+08:00" },
    { balance: 2, valid_to: "2027-03-01T00:00:00+08:00" },
  ])
  const out = parseAccountContext(
    { data: { plan: { name: "Pro", next_refresh_date: "2027-01-01T00:00:00+08:00" }, quota: { total: 100, used: 25 } } },
    w,
    NOW,
  )
  assert.deepEqual(
    out.windows.map((x) => x.name),
    ["每月积分", "长期积分"],
  )
  assert.equal(windowNamed(out, "每日积分"), undefined)
  assert.equal(windowNamed(out, "Credits"), undefined)
  // the monthly batch is attributed even with the daily pool present
  assert.equal(windowNamed(out, "每月积分").resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(windowNamed(out, "长期积分").resetsAt, "2027-02-28T16:00:00.000Z")
})

test("missing, invalid and expired valid_to never invent a reset", () => {
  for (const batches of [
    [],
    [{ balance: 50 }],
    [{ balance: 50, valid_to: "not-a-date" }],
    [{ balance: 50, valid_to: "2026-12-01T00:00:00+08:00" }],
  ]) {
    const monthly = windowNamed({ windows: walletWindows(wallets({ monthly: 50 }, batches), NOW) }, "每月积分")
    assert.equal(monthly.balance, 50)
    assert.equal(monthly.resetsAt, undefined)
    assert.equal(monthly.span, undefined)
    assert.equal(monthly.startsAt, undefined)
  }
})

test("non-positive and expired batches are skipped without blocking the rest", () => {
  const monthly = windowNamed(
    {
      windows: walletWindows(
        wallets({ monthly: 50 }, [
          { balance: 0, valid_to: "2027-01-01T00:00:00+08:00" },
          { balance: -3, valid_to: "2027-01-01T00:00:00+08:00" },
          { balance: 50, valid_to: "2026-12-01T00:00:00+08:00" },
          { balance: 50, valid_to: "2027-01-01T00:00:00+08:00" },
        ]),
        NOW,
      ),
    },
    "每月积分",
  )
  assert.equal(monthly.resetsAt, "2026-12-31T16:00:00.000Z")
})

test("a nickname is the card name, then a phone; a real email is never shown", () => {
  assert.equal(cardNameOf({ nickname: " 小千 " }, "a@example.com", "a"), "小千")
  assert.equal(cardNameOf({ nick_name: "千问" }, "a@example.com", "a"), "千问")
  assert.equal(cardNameOf({ nickName: "Qwen" }, "a@example.com", "a"), "Qwen")
  assert.equal(cardNameOf({ display_name: "办公助手" }, "a@example.com", "a"), "办公助手")
  assert.equal(cardNameOf({ displayName: "Work" }, "a@example.com", "a"), "Work")
  assert.equal(cardNameOf({ name: "真实姓名" }, "phone_abc@phone.local", "真实姓名"), "真实姓名")
  assert.equal(cardNameOf({ name: "真实姓名" }, "a@example.com", "真实姓名"), "真实姓名")
  assert.equal(cardNameOf({}, "a@example.com", ""), "")
  assert.equal(cardNameOf({}, "old@example.com", "old@example.com"), "")
  assert.equal(cardNameOf({ name: "old@example.com" }, "old@example.com", "old@example.com"), "")
  assert.equal(cardNameOf({ nickname: "old@example.com" }, "old@example.com", ""), "")
  assert.equal(
    cardNameOf({ security_mobile: "13800138000" }, "phone_abc@phone.local", "8000"),
    "138****8000",
  )
  assert.equal(cardNameOf({ security_mobile: "13800138000" }, "a@example.com", ""), "138****8000")
  assert.equal(cardNameOf({}, "p@phone.local", "13800138000"), "138****8000")
  assert.equal(cardNameOf({ name: "+86 138 0013 8000" }, "a@example.com", "+86 138 0013 8000"), "138****8000")
  assert.equal(cardNameOf({}, "phone_abc@phone.local", "8000"), "****8000")
})

test("an account id prefers a masked phone, then the raw uid, never an email", () => {
  assert.equal(accountIdOf({ phoneLabel: "138****8000", uid: "u1" }), "138****8000")
  assert.equal(accountIdOf({ phoneLabel: "13800138000", uid: "u1" }), "138****8000")
  assert.equal(accountIdOf({ uid: "u1" }), "u1")
  assert.equal(accountIdOf({ phoneLabel: "phone_abc@phone.local", uid: "u1" }), "u1")
  assert.equal(accountIdOf({ uid: "u1@example.com" }), "qw-6228d577ed8b")
  assert.doesNotMatch(accountIdOf({ phoneLabel: "13800138000", uid: "u1" }), /@/)
  assert.equal(accountIdOf({ uid: "user-20260101001" }), "user-20260101001")
  assert.equal(accountIdOf({ uid: "u_12345678901" }), "u_12345678901")
  assert.notEqual(accountIdOf({ uid: "user-20260101001" }), accountIdOf({ uid: "user-20260101002" }))
})

test("a legacy email account id migrates to a non-email one and stays put afterwards", () => {
  const legacy = { accountId: "phone_589bcc70@phone.local", phoneLabel: "138****8000", cardName: "小千", uid: "u1" }
  assert.equal(migratedAccountId(legacy), "138****8000")
  assert.equal(migratedAccountId({ accountId: "old@example.com", cardName: "小千", uid: "u1" }), "u1")
  assert.equal(migratedAccountId({ accountId: "old@example.com", uid: "u1" }), "u1")
  assert.equal(
    migratedAccountId({ accountId: "old@example.com", cardName: "小千", uid: "user-20260101001" }),
    "user-20260101001",
  )
  assert.equal(
    migratedAccountId({ ...legacy, accountId: "138****8000", cardName: "新昵称" }),
    "138****8000",
  )
})

test("auth.same joins sign-ins by uid and keeps business teams apart", () => {
  assert.equal(sameAccount({ uid: "u1", accountId: "旧昵称" }, { uid: "u1", accountId: "新昵称" }), true)
  assert.equal(sameAccount({ uid: "u1", accountId: "小千" }, { uid: "u2", accountId: "小千" }), false)
  assert.equal(sameAccount({ accountId: "小千" }, { uid: "u1" }), undefined)
  assert.equal(
    sameAccount({ uid: "u1", identity: "biz", teamId: "t1" }, { uid: "u1", identity: "biz", teamId: "t2" }),
    false,
  )
  assert.equal(
    sameAccount({ uid: "u1", identity: "biz", teamId: "t1" }, { uid: "u1", identity: "biz", teamId: "t1" }),
    true,
  )
  assert.equal(sameAccount({ uid: "u1" }, { uid: "u1", identity: "biz", teamId: "t1" }), false)
})

test("device sign-in sets a non-email account id from user info", async () => {
  const real = globalThis.fetch
  const signIn = async (user) => {
    globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname
      if (path.includes("deviceToken/poll"))
        return new Response(JSON.stringify({ token: "a", refresh_token: "r", user_id: user.id }), { status: 200 })
      if (path.includes("account-context")) return new Response(JSON.stringify({ data: { user } }), { status: 200 })
      return new Response("", { status: 404 })
    }
    const hooks = await QwenWorkAuthPlugin()
    assert.equal(typeof hooks.auth.same, "function")
    const method = hooks.auth.methods[0]
    const started = await method.authorize()
    return started.callback()
  }
  try {
    const phone = await signIn({
      id: "u1",
      nickname: "小千",
      security_mobile: "13800138000",
      email: "phone_589bcc70@phone.local",
      name: "8000",
    })
    assert.equal(phone.accountId, "138****8000")
    assert.equal(phone.phoneLabel, "138****8000")
    assert.equal(phone.cardName, "小千")
    assert.doesNotMatch(phone.accountId, /@/)

    const email = await signIn({ id: "u2", nickname: "办公助手", email: "real@example.com" })
    assert.equal(email.accountId, "u2")
    assert.equal(email.cardName, "办公助手")
    assert.doesNotMatch(email.accountId, /@/)

    const bare = await signIn({ id: "u3", email: "only@example.com" })
    assert.equal(bare.accountId, "u3")
    assert.equal(bare.cardName, "")

    const renamed = await signIn({ id: "u3", nickname: "新名字", email: "only@example.com" })
    assert.equal(renamed.cardName, "新名字")
    assert.equal(renamed.accountId, "u3")
    assert.equal(sameAccount(bare, renamed), true)
  } finally {
    globalThis.fetch = real
  }
})

test("auth.usage migrates a legacy email account id and keeps the nickname on the card", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            plan: { name: "Pro" },
            user: {
              is_biz: false,
              nickname: "新昵称",
              security_mobile: "13800138000",
              email: "phone_589bcc70@phone.local",
            },
            quota: { total: null, used: null, remaining: 10, exceeded: false },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const saved = []
    const hooks = await QwenWorkAuthPlugin({
      client: {
        auth: {
          set: async ({ body }) => {
            saved.push(body)
          },
        },
      },
    })
    const auth = {
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      uid: "u1",
      accountId: "phone_589bcc70@phone.local",
      phoneLabel: "138****8000",
      cardName: "旧昵称",
      email: "phone_589bcc70@phone.local",
    }
    const out = await hooks.auth.usage(async () => auth)
    assert.equal(out.user, "新昵称")
    assert.doesNotMatch(JSON.stringify(out), /@/)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].accountId, "138****8000")

    const again = await hooks.auth.usage(async () => ({ ...auth, accountId: saved[0].accountId }))
    assert.equal(again.user, "新昵称")
    assert.equal(saved.length, 1)
  } finally {
    globalThis.fetch = real
  }
})

test("auth.loader migrates a legacy email account id without a network read", async () => {
  const saved = []
  const hooks = await QwenWorkAuthPlugin({
    client: {
      auth: {
        set: async ({ body }) => {
          saved.push(body)
        },
      },
    },
  })
  const auth = {
    type: "oauth",
    access: "a",
    refresh: "r",
    expires: Date.now() + 3_600_000,
    uid: "u1",
    accountId: "old@example.com",
    cardName: "小千",
  }
  await hooks.auth.loader(async () => auth)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].accountId, "u1")
})

test("a real-email account keeps the uid as account id when its nickname changes", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("deviceToken/refresh"))
      return new Response(JSON.stringify({ token: "next", refresh_token: "next-r", expires_in: 3600 }), {
        status: 200,
      })
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: { user: { is_biz: false, nickname: "大千", email: "real@example.com" } },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const hooks = await QwenWorkAuthPlugin()
    const base = {
      type: "oauth",
      access: "old",
      refresh: "old-r",
      deviceToken: "old",
      deviceRefresh: "old-r",
      expires: Date.now() + 60_000,
      uid: "u2",
      accountId: "u2",
      cardName: "小千",
      email: "real@example.com",
    }
    const fields = await hooks.auth.refresh(base)
    assert.equal(fields.cardName, "大千")
    assert.equal(fields.accountId, undefined)

    const migrated = await hooks.auth.refresh({
      ...base,
      accountId: "old@example.com",
      refresh: "old-r-2",
      deviceRefresh: "old-r-2",
    })
    assert.equal(migrated.cardName, "大千")
    assert.equal(migrated.accountId, "u2")
  } finally {
    globalThis.fetch = real
  }
})

test("auth.refresh migrates a legacy email account id and keeps a stable one", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("deviceToken/refresh"))
      return new Response(JSON.stringify({ token: "next", refresh_token: "next-r", expires_in: 3600 }), {
        status: 200,
      })
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            user: {
              is_biz: false,
              nickname: "新昵称",
              security_mobile: "13800138000",
              email: "phone_589bcc70@phone.local",
            },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const hooks = await QwenWorkAuthPlugin()
    const base = {
      type: "oauth",
      access: "old",
      refresh: "old-r",
      deviceToken: "old",
      deviceRefresh: "old-r",
      expires: Date.now() + 60_000,
      uid: "u1",
      accountId: "phone_589bcc70@phone.local",
      phoneLabel: "138****8000",
      cardName: "旧昵称",
      email: "phone_589bcc70@phone.local",
    }
    const fields = await hooks.auth.refresh(base)
    assert.equal(fields.access, "next")
    assert.equal(fields.accountId, "138****8000")
    assert.equal(fields.cardName, "新昵称")

    const stable = await hooks.auth.refresh({ ...base, accountId: "138****8000" })
    assert.equal(stable.access, "next")
    assert.equal(stable.accountId, undefined)
  } finally {
    globalThis.fetch = real
  }
})

test("a refresh that is not a month start keeps only resetsAt", () => {
  const out = parseAccountContext(
    ctx({ plan: { name: "Pro", next_refresh_date: "2027-01-15T12:00:00Z" } }),
    undefined,
    NOW,
  )
  assert.equal(out.until, "2027-01-15T12:00:00.000Z")
  assert.equal(out.windows, undefined)
})

test("an unreadable refresh is left out instead of throwing", () => {
  const out = parseAccountContext(
    ctx({ plan: { name: "Pro", next_refresh_date: "not-a-date" } }),
    undefined,
    NOW,
  )
  assert.equal(out.until, undefined)
  assert.equal(out.windows, undefined)
  assert.equal(out.error, undefined, "a personal quota with credits is not spent just because the wallet read failed")
})

test("equal pools take their batches in expiry order", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 100, longterm: 100 }, [
      { balance: 100, valid_to: "2027-03-01T00:00:00+08:00" },
      { balance: 100, valid_to: "2027-01-01T00:00:00+08:00" },
    ]),
    NOW,
  )
  assert.equal(windowNamed(out, "每月积分").resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(windowNamed(out, "长期积分").resetsAt, "2027-02-28T16:00:00.000Z")
})

test("a pool whose batches do not reconcile gets no invented reset", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 100, longterm: 50 }, [
      { balance: 100, valid_to: "2027-01-01T00:00:00+08:00" },
      { balance: 60, valid_to: "2027-03-01T00:00:00+08:00" },
    ]),
    NOW,
  )
  // the month-start batch is still a real monthly reset
  assert.equal(windowNamed(out, "每月积分").resetsAt, "2026-12-31T16:00:00.000Z")
  // the long-term batch is not used to invent a second reset
  assert.equal(windowNamed(out, "长期积分").resetsAt, undefined)
  assert.equal(windowNamed(out, "长期积分").span, undefined)
})

test("the only funded pool still needs its batches to reconcile", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ daily: 0, monthly: 50, longterm: 0 }, [{ balance: 80, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  const monthly = windowNamed(out, "每月积分")
  assert.equal(monthly.balance, 50)
  assert.equal(monthly.resetsAt, undefined)
})

test("a lone monthly pool takes its only batch's reset", () => {
  const monthly = windowNamed(
    {
      windows: walletWindows(
        wallets({ daily: 0, monthly: 50, longterm: 0 }, [{ balance: 50, valid_to: "2027-01-01T00:00:00+08:00" }]),
        NOW,
      ),
    },
    "每月积分",
  )
  assert.equal(monthly.balance, 50)
  assert.equal(monthly.resetsAt, "2026-12-31T16:00:00.000Z")
})

test("a spent quota error becomes the no-wallet error, never a Credits window", () => {
  const out = parseAccountContext(
    {
      data: {
        plan: { name: "Pro", next_due_date: "2027-01-01T00:00:00+08:00" },
        quota: { total: null, remaining: 0, exceeded: true },
      },
    },
    undefined,
    NOW,
  )
  assert.equal(out.windows, undefined)
  assert.equal(out.error, "QwenWork: 账号未返回可用积分")
  assert.equal(out.until, "2026-12-31T16:00:00.000Z")
})

test("wallets alone are enough to show usage", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 50 }, [{ balance: 50, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.equal(out.error, undefined)
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.windows.length, 2)
  assert.equal(out.windows[0].name, "每月积分")
  assert.equal(windowNamed(out, "长期积分").balance, 0)
})

test("a quota without remaining falls back to wallets or the no-credits error", () => {
  const quota = { total: null, used: null, remaining: null, exceeded: false }
  const empty = parseAccountContext({ data: { plan: { name: "Pro" }, quota } }, undefined, NOW)
  assert.equal(empty.error, "QwenWork: 账号未返回可用积分")
  assert.equal(empty.windows, undefined)
  assert.equal(Object.hasOwn(empty, "balance"), false)

  const out = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota } },
    wallets({ monthly: 50 }, [{ balance: 50, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.equal(out.error, undefined)
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.deepEqual(
    out.windows.map((w) => w.name),
    ["每月积分", "长期积分"],
  )
  assert.equal(windowNamed(out, "长期积分").balance, 0)
})

test("no quota and no wallets keeps the existing error", () => {
  const out = parseAccountContext({ data: { plan: { name: "Free" } } }, undefined, NOW)
  assert.equal(out.error, "QwenWork: 账号未返回可用积分")
})

test("a personal account whose wallet read failed shows nothing, never a spent quota", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota: { total: 100, used: 40, remaining: 60, exceeded: false } } },
    undefined,
    NOW,
  )
  assert.equal(out.error, undefined)
  assert.equal(out.windows, undefined)
})

test("a business account keeps a Chinese quota window: it has no wallets", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Pro", next_due_date: "2027-01-01T00:00:00+08:00" }, quota: { total: 1000, used: 400 } } },
    undefined,
    NOW,
    false,
  )
  assert.equal(out.error, undefined)
  assert.deepEqual(
    out.windows.map((w) => w.name),
    ["积分"],
  )
  assert.equal(out.windows[0].used, 40)
  assert.equal(out.windows[0].unit, "积分")
  assert.equal(out.windows[0].display, "已用 400 / 共 1000 积分 · 剩余 600 (60%)")
  assert.equal(out.windows[0].resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(out.windows[0].startsAt, "2026-11-30T16:00:00.000Z")
  assert.equal(out.windows[0].span, 31 * DAY)
})

test("a business quota with only remaining says 积分, and an exhausted one speaks Chinese", () => {
  const remaining = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota: { total: null, used: null, remaining: 2098.6336, exceeded: false } } },
    undefined,
    NOW,
    false,
  )
  assert.deepEqual(remaining.windows[0], {
    name: "积分",
    balance: 2098.6336,
    unit: "积分",
    display: "2098.63 积分",
  })

  const spent = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota: { total: null, remaining: 0, exceeded: true } } },
    undefined,
    NOW,
    false,
  )
  assert.equal(spent.windows[0].name, "积分")
  assert.equal(spent.windows[0].display, "积分已用完")
})

test("the provider registers only the temporary id and derives every location from it", async () => {
  const hooks = await QwenWorkAuthPlugin()
  assert.equal(hooks.provider.id, PROVIDER_ID)
  assert.equal(hooks.auth.provider, PROVIDER_ID)
  assert.equal(hooks.auth.methods[0].label, "Sign in with QwenWork")
  assert.equal(runtimeModel({ id: "flash", name: "标准" }).providerID, PROVIDER_ID)
  const config = {}
  await hooks.config(config)
  assert.deepEqual(Object.keys(config.provider), [PROVIDER_ID])
  assert.equal(config.provider[PROVIDER_ID].name, "QwenWork")
  assert.equal(config.provider[PROVIDER_ID].api, "https://gateway.qwenwork.cn")
  assert.equal(config.provider[LEGACY_PROVIDER_ID], undefined)
})

test("index.js has no hardcoded legacy provider key", () => {
  const src = readFileSync(new URL("./index.js", import.meta.url), "utf8")
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
    .join("\n")
  assert.doesNotMatch(code, /["'`]qwenwork["'`]/)
  assert.match(src, /id: "qwenwork-magpie"/)
})

test("package metadata shows QwenWork and the Qoder official SVG icon", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  assert.equal(pkg.magpie.name, "QwenWork")
  assert.doesNotMatch(pkg.magpie.icon, /^data:image\/png/)
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/)
  const svg = Buffer.from(pkg.magpie.icon.slice("data:image/svg+xml;base64,".length), "base64")
  assert.ok(svg.length < 1024 * 1024, "icon stays under Magpie's 1 MB limit")
  const text = svg.toString("utf8")
  assert.match(text, /^<svg[^>]*viewBox="0 0 206 206"/)
  assert.match(text, /<rect width="206" height="206" rx="52" fill="#F3F3F3"\/>/)
  assert.doesNotMatch(text, /<title|<script/)
  assert.equal(
    createHash("sha256").update(svg).digest("hex"),
    "427999f3c4220e711a50a13694d1867523e510a143f3accced1e52627e6a6752",
  )
})

test("README documents the temporary id, Qoder icon source and re-login", () => {
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8")
  assert.match(readme, /qwenwork-magpie/)
  assert.match(readme, /https:\/\/qoder\.com\/favIcon\.svg/)
  assert.match(readme, /重新登录/)
})

test("auth.usage reads account-context and wallets for a personal account", async () => {
  const real = globalThis.fetch
  const seen = []
  const soon = new Date(Date.now() + 86400_000).toISOString()
  const later = new Date(Date.now() + 20 * 86400_000).toISOString()
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    seen.push(path)
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            plan: { name: "Pro" },
            user: { is_biz: false, nickname: "小千", email: "old@example.com" },
            quota: { total: null, used: null, remaining: 120, exceeded: false },
          },
        }),
        { status: 200 },
      )
    if (path.includes("wallets"))
      return new Response(
        JSON.stringify({
          data: {
            daily_credits: { total_balance: 20 },
            monthly_credits: { total_balance: 100 },
            longterm_credits: { total_balance: 0 },
            active_wallets: {
              wallets: [
                { balance: 20, valid_to: soon },
                { balance: 100, valid_to: later },
              ],
            },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const auth = {
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      uid: "u1",
      cardName: "old@example.com",
    }
    const hooks = await QwenWorkAuthPlugin({ client: { auth: { set: async () => {} } } })
    const out = await hooks.auth.usage(async () => auth)
    assert.equal(out.signIn, "kept")
    assert.equal(out.error, undefined)
    assert.equal(out.user, "小千")
    assert.equal(Object.hasOwn(out, "balance"), false)
    assert.deepEqual(
      out.windows.map((w) => [w.name, w.balance, w.aside]),
      [
        ["每月积分", 100, undefined],
        ["长期积分", 0, undefined],
      ],
    )
    assert.deepEqual(seen, ["/api/v1/adapter/user/account-context", "/api/v1/adapter/user/wallets"])
  } finally {
    globalThis.fetch = real
  }
})

test("auth.usage hides a stored email when the account has no nickname or phone", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            plan: { name: "Pro" },
            user: { is_biz: false, email: "only@example.com" },
            quota: { total: 100, used: 40, remaining: 60, exceeded: false },
          },
        }),
        { status: 200 },
      )
    if (path.includes("wallets"))
      return new Response(
        JSON.stringify({
          data: {
            daily_credits: { total_balance: 0 },
            monthly_credits: { total_balance: 12 },
            longterm_credits: { total_balance: 0 },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const auth = {
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      uid: "u1",
      cardName: "only@example.com",
    }
    const hooks = await QwenWorkAuthPlugin({ client: { auth: { set: async () => {} } } })
    const out = await hooks.auth.usage(async () => auth)
    assert.equal(out.error, undefined)
    assert.equal(out.user, undefined)
    assert.equal(Object.hasOwn(out, "balance"), false)
    assert.deepEqual(
      out.windows.map((w) => [w.name, w.balance]),
      [
        ["每月积分", 12],
        ["长期积分", 0],
      ],
    )
  } finally {
    globalThis.fetch = real
  }
})

test("auth.usage omits the account name when user.name is a real email", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            plan: { name: "Pro" },
            user: { is_biz: false, email: "old@example.com", name: "old@example.com" },
            quota: { total: 100, used: 40, remaining: 60, exceeded: false },
          },
        }),
        { status: 200 },
      )
    if (path.includes("wallets"))
      return new Response(
        JSON.stringify({
          data: {
            daily_credits: { total_balance: 0 },
            monthly_credits: { total_balance: 15 },
            longterm_credits: { total_balance: 0 },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const auth = {
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      uid: "u1",
      cardName: "****8000",
    }
    const hooks = await QwenWorkAuthPlugin({ client: { auth: { set: async () => {} } } })
    const out = await hooks.auth.usage(async () => auth)
    assert.equal(out.error, undefined)
    assert.equal(out.user, undefined)
    assert.doesNotMatch(JSON.stringify(out), /old@example\.com/)
    assert.equal(Object.hasOwn(out, "balance"), false)
    assert.equal(out.windows[0].balance, 15)
  } finally {
    globalThis.fetch = real
  }
})

test("auth.usage shows wallets, not a top-level balance or a Credits window", async () => {
  const real = globalThis.fetch
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname
    if (path.includes("account-context"))
      return new Response(
        JSON.stringify({
          data: {
            plan: { name: "Pro" },
            user: { is_biz: false, nickname: "小千" },
            quota: { total: 100, used: 40, remaining: 60, exceeded: false },
          },
        }),
        { status: 200 },
      )
    if (path.includes("wallets"))
      return new Response(
        JSON.stringify({
          data: {
            daily_credits: { total_balance: 0 },
            monthly_credits: { total_balance: 80 },
            longterm_credits: { total_balance: 20 },
          },
        }),
        { status: 200 },
      )
    return new Response("", { status: 404 })
  }
  try {
    const auth = {
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      uid: "u1",
    }
    const hooks = await QwenWorkAuthPlugin({ client: { auth: { set: async () => {} } } })
    const out = await hooks.auth.usage(async () => auth)
    assert.equal(out.error, undefined)
    assert.equal(Object.hasOwn(out, "balance"), false)
    assert.deepEqual(
      out.windows.map((w) => [w.name, w.balance]),
      [
        ["每月积分", 80],
        ["长期积分", 20],
      ],
    )
  } finally {
    globalThis.fetch = real
  }
})
