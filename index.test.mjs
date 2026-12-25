import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { QwenWorkAuthPlugin, _internal } from "./index.js"

const { parseAccountContext, cardNameOf, runtimeModel } = _internal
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

test("a quota window gains the plan refresh and a monthly cycle", () => {
  const out = parseAccountContext(
    ctx({ plan: { name: "Pro", next_refresh_date: "2027-01-01T00:00:00+08:00" } }),
    undefined,
    NOW,
  )
  assert.equal(out.until, "2026-12-31T16:00:00.000Z")
  assert.equal(out.windows.length, 1)
  assert.deepEqual(out.windows[0], {
    name: "Credits",
    used: 25,
    display: "used 25 / total 100 credits · remaining 75 (75%)",
    amount: 25,
    limit: 100,
    unit: "credits",
    resetsAt: "2026-12-31T16:00:00.000Z",
    startsAt: "2026-11-30T16:00:00.000Z",
    span: 31 * DAY,
  })
})

test("a quota window reports its used amount, total, remaining and share", () => {
  const out = parseAccountContext(
    {
      data: {
        plan: { name: "Pro", next_due_date: "2027-01-01T00:00:00+08:00" },
        quota: { total: 1000, used: 400, remaining: 600 },
      },
    },
    undefined,
    NOW,
  )
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.balance, undefined)
  assert.deepEqual(out.windows[0], {
    name: "Credits",
    used: 40,
    amount: 400,
    limit: 1000,
    unit: "credits",
    display: "used 400 / total 1000 credits · remaining 600 (60%)",
    resetsAt: "2026-12-31T16:00:00.000Z",
    startsAt: "2026-11-30T16:00:00.000Z",
    span: 31 * DAY,
  })
})

test("a remaining-only quota shows a remaining window without a made-up share", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota: { total: null, used: null, remaining: 2098.6336, exceeded: false } } },
    undefined,
    NOW,
  )
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.balance, undefined)
  assert.deepEqual(out.windows[0], {
    name: "Credits",
    balance: 2098.6336,
    unit: "credits",
    display: "2098.63 credits",
  })
  assert.equal(out.windows[0].used, undefined)
  assert.equal(out.windows[0].amount, undefined)
  assert.equal(out.windows[0].limit, undefined)
  assert.doesNotMatch(out.windows[0].display, /%/)
})

test("a total/used quota without remaining still reports its window", () => {
  const out = parseAccountContext(ctx(), undefined, NOW)
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.error, undefined)
  assert.equal(out.windows.length, 1)
  assert.deepEqual(out.windows[0], {
    name: "Credits",
    used: 25,
    display: "used 25 / total 100 credits · remaining 75 (75%)",
    amount: 25,
    limit: 100,
    unit: "credits",
  })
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

test("a refresh that is not a month start keeps only resetsAt", () => {
  const out = parseAccountContext(
    ctx({ plan: { name: "Pro", next_refresh_date: "2027-01-15T12:00:00Z" } }),
    undefined,
    NOW,
  )
  assert.equal(out.until, "2027-01-15T12:00:00.000Z")
  assert.equal(out.windows[0].resetsAt, "2027-01-15T12:00:00.000Z")
  assert.equal(out.windows[0].span, undefined)
  assert.equal(out.windows[0].startsAt, undefined)
})

test("an unreadable refresh is left out instead of throwing", () => {
  const out = parseAccountContext(
    ctx({ plan: { name: "Pro", next_refresh_date: "not-a-date" } }),
    undefined,
    NOW,
  )
  assert.equal(out.until, undefined)
  assert.equal(out.windows[0].resetsAt, undefined)
  assert.equal(out.windows[0].used, 25)
})

test("wallets form daily, monthly and long-term balance windows beside the total", () => {
  const w = wallets(
    { daily: 10, monthly: 100, longterm: 40 },
    [
      { balance: 10, valid_to: "2026-12-24T23:00:00+08:00" },
      { balance: 100, valid_to: "2027-01-01T00:00:00+08:00" },
      { balance: 40, valid_to: "2027-03-01T00:00:00+08:00" },
    ],
  )
  const out = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota: { total: null, used: null, remaining: 150 } } },
    w,
    NOW,
  )
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.balance, undefined)
  assert.deepEqual(
    out.windows.map((x) => x.name),
    ["Credits", "Daily credits", "Monthly credits", "Long-term credits"],
  )
  assert.equal(out.windows[0].balance, 150)
  assert.equal(out.windows[0].runsOutAt, "2026-12-24T15:00:00.000Z")
  assert.equal(out.windows[0].runsOut, 10)

  const daily = windowNamed(out, "Daily credits")
  assert.equal(daily.resetsAt, "2026-12-24T15:00:00.000Z")
  assert.equal(daily.span, DAY)
  assert.equal(daily.startsAt, "2026-12-23T15:00:00.000Z")

  const monthly = windowNamed(out, "Monthly credits")
  assert.equal(monthly.resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(monthly.span, 31 * DAY)
  assert.equal(monthly.startsAt, "2026-11-30T16:00:00.000Z")

  const longterm = windowNamed(out, "Long-term credits")
  assert.equal(longterm.resetsAt, "2027-02-28T16:00:00.000Z")
  assert.equal(longterm.span, Math.round((Date.parse("2027-02-28T16:00:00Z") - NOW) / 1000))
  assert.equal(longterm.startsAt, new Date(NOW).toISOString())

  for (const name of ["Daily credits", "Monthly credits", "Long-term credits"]) {
    assert.equal(windowNamed(out, name).aside, true, `${name} is a wallet, not the allowance`)
    assert.equal(windowNamed(out, name).unit, "credits")
    assert.equal(windowNamed(out, name).used, undefined)
    assert.equal(windowNamed(out, name).amount, undefined)
    assert.equal(windowNamed(out, name).limit, undefined)
    assert.doesNotMatch(windowNamed(out, name).balanceText, /%/)
  }
  assert.equal(windowNamed(out, "Credits").aside, undefined)
})

test("zero pools are left out, not shown as spent wallets", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" }, quota: { total: null, remaining: 20 } } },
    wallets({ daily: 0, monthly: 20, longterm: 0 }, [{ balance: 20, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.deepEqual(
    out.windows.map((x) => x.name),
    ["Credits", "Monthly credits"],
  )
  assert.equal(windowNamed(out, "Monthly credits").balance, 20)
})

test("missing, invalid and expired valid_to never invent a reset", () => {
  for (const batches of [
    [],
    [{ balance: 50 }],
    [{ balance: 50, valid_to: "not-a-date" }],
    [{ balance: 50, valid_to: "2026-12-01T00:00:00+08:00" }],
  ]) {
    const out = parseAccountContext({ data: { plan: { name: "Free" } } }, wallets({ monthly: 50 }, batches), NOW)
    const monthly = windowNamed(out, "Monthly credits")
    assert.equal(monthly.balance, 50)
    assert.equal(monthly.resetsAt, undefined)
    assert.equal(monthly.span, undefined)
    assert.equal(monthly.startsAt, undefined)
  }
})

test("non-positive and expired batches are skipped without blocking the rest", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 50 }, [
      { balance: 0, valid_to: "2027-01-01T00:00:00+08:00" },
      { balance: -3, valid_to: "2027-01-01T00:00:00+08:00" },
      { balance: 50, valid_to: "2026-12-01T00:00:00+08:00" },
      { balance: 50, valid_to: "2027-01-01T00:00:00+08:00" },
    ]),
    NOW,
  )
  assert.equal(windowNamed(out, "Monthly credits").resetsAt, "2026-12-31T16:00:00.000Z")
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
  assert.equal(windowNamed(out, "Monthly credits").resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(windowNamed(out, "Long-term credits").resetsAt, "2027-02-28T16:00:00.000Z")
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
  assert.equal(windowNamed(out, "Monthly credits").resetsAt, "2026-12-31T16:00:00.000Z")
  // the long-term batch is not used to invent a second reset
  assert.equal(windowNamed(out, "Long-term credits").resetsAt, undefined)
  assert.equal(windowNamed(out, "Long-term credits").span, undefined)
})

test("the only pool still needs its batches to reconcile", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 50 }, [{ balance: 80, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  const monthly = windowNamed(out, "Monthly credits")
  assert.equal(monthly.balance, 50)
  assert.equal(monthly.resetsAt, undefined)
})

test("a spent quota keeps the reset it was told", () => {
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
  assert.deepEqual(out.windows[0], {
    name: "Credits",
    used: 100,
    display: "no credits left",
    resetsAt: "2026-12-31T16:00:00.000Z",
    startsAt: "2026-11-30T16:00:00.000Z",
    span: 31 * DAY,
  })
  assert.equal(Object.hasOwn(out, "balance"), false)
})

test("wallets alone are enough to show usage", () => {
  const out = parseAccountContext(
    { data: { plan: { name: "Free" } } },
    wallets({ monthly: 50 }, [{ balance: 50, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.equal(out.error, undefined)
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].name, "Monthly credits")
})

test("a quota without remaining falls back to wallets or the no-credits error", () => {
  const quota = { total: null, used: null, remaining: null, exceeded: false }
  const empty = parseAccountContext({ data: { plan: { name: "Pro" }, quota } }, undefined, NOW)
  assert.equal(empty.error, "QwenWork: the account reports no credits")
  assert.equal(empty.windows, undefined)
  assert.equal(Object.hasOwn(empty, "balance"), false)

  const out = parseAccountContext(
    { data: { plan: { name: "Pro" }, quota } },
    wallets({ monthly: 50 }, [{ balance: 50, valid_to: "2027-01-01T00:00:00+08:00" }]),
    NOW,
  )
  assert.equal(out.error, undefined)
  assert.equal(Object.hasOwn(out, "balance"), false)
  assert.deepEqual(out.windows.map((w) => w.name), ["Monthly credits"])
})

test("no quota and no wallets keeps the existing error", () => {
  const out = parseAccountContext({ data: { plan: { name: "Free" } } }, undefined, NOW)
  assert.equal(out.error, "QwenWork: the account reports no credits")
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
        ["Credits", 120, undefined],
        ["Daily credits", 20, true],
        ["Monthly credits", 100, true],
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
            quota: { total: null, used: null, remaining: 12, exceeded: false },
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
    assert.equal(out.windows[0].balance, 12)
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
            quota: { total: null, used: null, remaining: 15, exceeded: false },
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

test("auth.usage returns no top-level balance for a total/used account", async () => {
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
    assert.equal(out.windows.length, 1)
    assert.equal(out.windows[0].amount, 40)
    assert.equal(out.windows[0].limit, 100)
    assert.equal(out.windows[0].unit, "credits")
    assert.equal(out.windows[0].used, 40)
  } finally {
    globalThis.fetch = real
  }
})
