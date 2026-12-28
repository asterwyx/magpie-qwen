/*
 * QwenWork for Magpie. Install with: magpie plugin add ./index.js
 * Based on @magpie-community/opencode-qoder-auth 0.2.113
 * https://github.com/magpie-community/plugins/tree/dbfeb82a3c9ff4388e4751bcf417fc87c34dfa24/packages/qoder
 * Protocol adapted by Magpie from https://github.com/ufec/CLIProxyAPI
 *
 * MIT License
 *
 * Copyright (c) 2026 magpie-community contributors
 * Copyright (c) 2025-2005.9 Luis Pater
 * Copyright (c) 2025.9-present Router-For.ME
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createCipheriv, createHash, publicEncrypt, randomBytes, randomUUID, constants } from "node:crypto"
import { STATUS_CODES } from "node:http"
import { hostname } from "node:os"
import { domainToASCII } from "node:url"

const CHAT_PATH =
  "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1"
const MODELS_PATH = "/algo/api/v2/model/list?Encode=1"
const SIGN_IN_TIMEOUT = 15 * 60 * 1000
const REFRESH_LEAD = 5 * 60 * 1000 // a chat token this close to its end is refreshed before a request
const RENEW_LEAD = 10 * 60 * 1000 // and this close, magpie renews it ahead of time (auth.refresh)
const KEEP_SPENT_MS = 60 * 60 * 1000 // how long what a spent refresh token gave is remembered
const RELOGIN_GAP = 5 * 60 * 1000 // a token renewed this recently that QwenWork refuses isn't renewed again
const SETTLE_MS = [250, 500, 750]
const DAY = 24 * 60 * 60 * 1000
const CHAT = "@ai-sdk/openai-compatible"
const QWENWORK_RSA_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`
const QWENWORK_MODELS = [
  { id: "flash", name: "标准" },
  { id: "pro", name: "高级" },
  { id: "qwen3.8-max-preview", name: "Qwen3.8-Max" },
]
const QWENWORK_APP = { version: "1.2.1", release: "1.2.1-26092107" }
const qwenworkClientHeaders = () => ({
  "User-Agent": `qoderwork/${QWENWORK_APP.version}`,
  "X-Request-Id": randomUUID(),
  "X-QwenWork-Version": QWENWORK_APP.version,
  "X-QwenWork-Release-Version": QWENWORK_APP.release,
  "X-QwenWork-Build": QWENWORK_APP.release.split("-")[1],
  "X-QwenWork-Platform": process.platform,
  "X-QwenWork-Arch": process.arch,
  "X-QwenWork-Channel": "stable",
})

const site = {
  clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
  redirect: "qwenwork-cn://",
  modelScene: "qwork",
  clientType: "6",
  businessProduct: "qoder_work",
  id: "qwenwork-magpie",
  // The upstream @magpie-community/opencode-qoder-auth plugin also registers
  // a "QwenWork" provider with the ID "qwenwork". The temporary ID lets both
  // plugins load side by side; auth saved under "qwenwork" does not carry over.
  name: "QwenWork",
  walletsPath: "/api/v1/adapter/user/wallets",
  api: "https://gateway.qwenwork.cn",
  usagePath: "/api/v1/adapter/user/account-context?include=user,plan,quota",
  cosyVersion: "1.1.59",
  userInfoPath: "/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing",
  normalizeUser: (v) => (v?.data ?? v)?.user ?? v?.data ?? v,
  systemPrompt:
    "You are QwenWork (qw), a helpful assistant. Use the instructions below and the tools available to you to assist the user.",
}

const CLAUDE_CODE_LINE =
  /You\s+are\s+Claude\s+Code,\s+Anthropic's\s+official\s+CLI\s+for\s+Claude(?:,\s+running\s+within\s+the\s+Claude\s+Agent\s+SDK)?\./g
const AGENT_SDK_LINE = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const asAgentSDK = (text) => text.replace(CLAUDE_CODE_LINE, AGENT_SDK_LINE)

const HARNESS_OPENER =
  /(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b/gi
const harnessComma = (text) => text.replace(HARNESS_OPENER, "$1, $2")

const KIMI_CODE_OPENER = /(^|\n)([ \t]*)You\s+are\s+Kimi(?:\s+Code)?\b/gi
const neutralKimi = (text) => text.replace(KIMI_CODE_OPENER, "$1$2You are a coding agent")
const AGENT_NAMED =
  /\bYou are ((?!Qoder\b|Lingma\b|QwenWork\b)[A-Z][\w.+-]*(?:[ \t][A-Z][\w.+-]*){0,2}),[ \t]*(?=(?:an?|the|based|built|powered|running|made|created|developed|trained)\b)/g
const nameAlone = (text) => text.replace(AGENT_NAMED, "You are $1. You are ")

// COSY request headers and wire encoding.
const hexID = () => randomUUID().replaceAll("-", "")

function machineOS(arch = process.arch, platform = process.platform) {
  return ({ x64: "x86_64", arm64: "aarch64" }[arch] ?? arch) + "_" + platform
}

const HOST_SAFE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u

function machineHostname(name = hostname()) {
  const hash = (v) => createHash("sha256").update(v, "utf8").digest("hex").slice(0, 8)
  const cap = (v) => {
    if (v.length <= 96) return v
    const head = v.slice(0, 96 - 8 - 1).replace(/[-\s]+$/u, "")
    return head ? `${head}-${hash(v)}` : `unknown-${hash(v)}`
  }
  const v = String(name ?? "").trim()
  if (!v) return ""
  if (HOST_SAFE.test(v)) return cap(v)
  const ascii = domainToASCII(v)
  if (ascii && HOST_SAFE.test(ascii)) return cap(ascii)
  const safe = v
    .replace(/[^\x21-\x7e]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
  return cap(safe ? `${safe}-${hash(v)}` : `unknown-${hash(v)}`)
}

function userBlob(u) {
  const raw = JSON.stringify({
    uid: u.uid,
    aid: "",
    name: u.name ?? "",
    email: u.email ?? "",
    security_oauth_token: u.access,
  })
  const key = Buffer.from(hexID().slice(0, 16))
  const c = createCipheriv("aes-128-cbc", key, key)
  const info = Buffer.concat([c.update(raw, "utf8"), c.final()]).toString("base64")
  const wrapped = publicEncrypt({ key: QWENWORK_RSA_KEY, padding: constants.RSA_PKCS1_PADDING }, key).toString("base64")
  return { info, key: wrapped }
}

function cosyHeaders(url, u, body, ts = Math.floor(Date.now() / 1000)) {
  if (!u?.machineId) throw new Error(`${site.name}: the account has no machine id; sign in again`)
  const cosyVersion = site.cosyVersion
  const blob = userBlob(u)
  const payload = Buffer.from(
    JSON.stringify({ version: "v1", requestId: randomUUID(), info: blob.info, cosyVersion, ideVersion: "" }),
  ).toString("base64")
  let path = new URL(url).pathname
  if (path.startsWith("/algo")) path = path.slice(5)
  const sig = createHash("md5").update(`${payload}\n${blob.key}\n${ts}\n${body}\n${path}`).digest("hex")
  const m = u.machineId
  return {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    "Content-Type": "application/json",
    Authorization: `Bearer COSY.${payload}.${sig}`,
    "Cosy-Business-Product": site.businessProduct,
    "Cosy-Business-Type": "agent",
    "Cosy-ClientIp": m,
    "Cosy-ClientType": site.clientType,
    "Cosy-Data-Policy": "disagree",
    "Cosy-Date": String(ts),
    "Cosy-Key": blob.key,
    "Cosy-MachineId": m,
    "Cosy-MachineToken": m,
    "Cosy-MachineType": "5",
    "Cosy-MachineOS": machineOS(),
    "Cosy-Scene": site.modelScene,
    "Cosy-User": u.uid,
    "Cosy-Version": cosyVersion,
    "Login-Version": "v2",
  }
}

function chatHeaders(url, u, body, model) {
  const h = cosyHeaders(url, u, body)
  delete h["Cosy-ClientIp"]
  delete h["Cosy-MachineToken"]
  delete h["Cosy-MachineType"]
  const host = machineHostname()
  if (host) h["Cosy-MachineHostname"] = host
  return {
    ...h,
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
    "X-Model-Key": model.key,
    "X-Model-Source": model.source,
  }
}

const ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!"

function segmentEncode(bytes) {
  const out = Buffer.alloc(4 * Math.ceil(bytes.length / 3))
  let at = 0
  let acc = 0
  let nb = 0
  for (let i = 0; i < bytes.length; i++) {
    acc = ((acc << 8) | bytes[i]) & 0xffffff
    nb += 8
    while (nb >= 6) {
      nb -= 6
      out[at++] = ALPHABET.charCodeAt((acc >> nb) & 63)
    }
  }
  if (nb > 0) out[at++] = ALPHABET.charCodeAt((acc << (6 - nb)) & 63)
  out.fill(36, at)
  return out.toString("ascii")
}

function swapThirds(s) {
  const t = Math.floor(s.length / 3)
  return t ? s.slice(s.length - t) + s.slice(t, s.length - t) + s.slice(0, t) : s
}

const encodeBody = (text) => swapThirds(segmentEncode(Buffer.from(text, "utf8")))

// Device authorization and rotating device tokens.
const b64url = (buf) => buf.toString("base64url")

async function openapi(path, { method = "GET", token, body, query } = {}) {
  const url = new URL(site.api + path)
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v)
  const headers = { Accept: "application/json", ...qwenworkClientHeaders() }
  if (body) headers["Content-Type"] = "application/json"
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text }
}

function renewedTokens(a, next) {
  return ["access", "refresh", "deviceToken", "deviceRefresh"].some((k) => (a?.[k] ?? "") !== (next?.[k] ?? ""))
}

function deviceExpiry(dt) {
  const at = Date.parse(String(dt?.expires_at ?? "").trim())
  if (!isNaN(at)) return at
  if (dt?.expires_in > 0) return Date.now() + dt.expires_in * 1000
  return Date.now() + DAY
}

function accountIdentity(v) {
  const e = v?.data ?? v
  if (!e || typeof e !== "object") return {}
  const u = e.user && typeof e.user === "object" && !Array.isArray(e.user) ? { ...e, ...e.user } : e
  const str = (o, keys) => {
    for (const k of keys) if (typeof o?.[k] === "string" && o[k].length > 0) return o[k]
    return null
  }
  const org = u.organization && typeof u.organization === "object" ? u.organization : null
  const isBiz = typeof u.is_biz === "boolean" ? u.is_biz : u.isBiz === true
  const orgId = str(u, ["orgId", "organization_id", "organizationId"]) ?? str(org, ["org_id", "orgId", "id"])
  const teamId = str(u, ["team_id", "teamId"]) ?? str(org, ["team_id", "teamId"])
  return isBiz && orgId && teamId ? { identity: "biz", teamId } : {}
}

async function deviceSignIn() {
  const verifier = b64url(randomBytes(64))
  const challenge = b64url(createHash("sha256").update(verifier).digest())
  const nonce = randomUUID()
  const machineId = randomUUID()
  const q = new URLSearchParams({
    challenge,
    challenge_method: "S256",
    nonce,
    machine_id: machineId,
    client_id: site.clientId,
  })
  q.set("redirect_uri", site.redirect)
  const until = Date.now() + SIGN_IN_TIMEOUT
  return {
    url: `${site.api}/device/selectAccounts?${q}`,
    instructions: `Sign in to ${site.name} in the browser and authorize this device`,
    method: "auto",
    async callback() {
      let dt
      for (;;) {
        if (Date.now() > until) throw new Error(`${site.name}: the sign-in timed out; start again`)
        try {
          const r = await openapi("/api/v1/deviceToken/poll", { query: { nonce, verifier, challenge_method: "S256" } })
          if (r.status === 200 && String(r.json?.token ?? "").trim()) {
            dt = r.json
            break
          }
        } catch {} // a hiccup: ask again
        await new Promise((r) => setTimeout(r, 2000))
      }
      let email = ""
      let name = ""
      let uid = dt.user_id
      let user = null
      let identity = {}
      try {
        const ui = await openapi(site.userInfoPath, { token: dt.token })
        if (ui.status >= 200 && ui.status < 300) {
          user = site.normalizeUser(ui.json)
          identity = accountIdentity(ui.json)
          ;[email, name] = [user?.email ?? "", user?.name ?? ""]
          uid = String(user?.id ?? user?.user_id ?? user?.uid ?? uid ?? "") || undefined
        }
      } catch {}
      if (!String(uid ?? "").trim()) throw new Error(`${site.name}: the sign-in named no user`)
      const phoneLabel = phoneLabelOf(user, email, name)
      const cardName = cardNameOf(user, email, name)
      return {
        type: "success",
        access: dt.token,
        refresh: dt.refresh_token ?? "",
        expires: deviceExpiry(dt),
        deviceChat: true,
        accountId: accountIdOf({ phoneLabel, uid }) || uid,
        phoneLabel,
        cardName,
        uid,
        email,
        name: name || dt.user_name || "",
        machineId,
        deviceToken: dt.token,
        deviceRefresh: dt.refresh_token ?? "",
        ...identity,
      }
    },
  }
}

class SignInGone extends Error {
  constructor(message, expired = false) {
    super(message)
    this.expired = expired
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function storedNewer(getAuth, newer) {
  for (const ms of [0, ...SETTLE_MS]) {
    if (ms) await sleep(ms)
    const now = await getAuth().catch(() => undefined)
    if (now?.type === "oauth" && now.access && now.uid && newer(now)) return now
  }
}

function deviceRefreshBody(refresh, a = {}) {
  const body =
    a?.identity === "biz" && a?.teamId
      ? { refresh_token: refresh, target: "biz", team_id: a.teamId }
      : { refresh_token: refresh, target: "c" }
  return { ...body, client_id: site.clientId, redirect_uri: site.redirect }
}

async function refreshDevice(refresh, a = {}) {
  if (!String(refresh ?? "").trim()) {
    throw new SignInGone(`${site.name}: the sign-in lapsed; sign in again`)
  }
  let r
  try {
    r = await openapi("/api/v1/deviceToken/refresh", { method: "POST", body: deviceRefreshBody(refresh, a) })
  } catch (e) {
    throw new Error(`${site.name} device token refresh: request failed: ${e?.message ?? e}`)
  }
  if (r.status !== 200) {
    const err = `${site.name} device token refresh: upstream HTTP ${r.status}`
    if (r.status === 401 || r.status === 403) {
      throw Object.assign(new SignInGone(`${site.name} sign-in has expired — sign in again (${err})`, true), {
        refused: true,
      })
    }
    throw new Error(err)
  }
  const token = r.json?.token || r.json?.device_token || ""
  if (!String(token).trim() || !String(r.json?.refresh_token ?? "").trim())
    throw new Error(`${site.name} device token refresh: incomplete token pair`)
  return {
    access: token,
    refresh: r.json.refresh_token,
    expires: deviceExpiry(r.json),
    deviceToken: token,
    deviceRefresh: r.json.refresh_token,
  }
}
const PHONE_EMAIL = /^phone_[0-9a-f-]+@phone\.local$/i
const PHONE_LOCAL = /@phone\.local$/i
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** A phone number as the cards show it: `0086-…`/`+86 …`/bare → `138****8000`. */

function maskPhone(raw) {
  let digits = String(raw ?? "").replace(/\D/g, "")
  if (digits.startsWith("0086") && digits.length - 4 >= 7) digits = digits.slice(4)
  else if (digits.startsWith("86") && digits.length - 2 >= 7) digits = digits.slice(2)
  if (digits.length < 11) return ""
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

async function refreshedNames(cred) {
  const key = String(cred.access ?? "")
  if (!key) return {}
  try {
    const ui = await openapi(site.userInfoPath, { token: key })
    if (ui.status < 200 || ui.status >= 300) return {}
    const user = site.normalizeUser(ui.json)
    return {
      phoneLabel: phoneLabelOf(user, user?.email, user?.name),
      cardName: cardNameOf(user, user?.email, user?.name),
    }
  } catch {
    return {}
  }
}

/** The phone-derived part of a card's name, or "" when the account has none. */

function phoneLabelOf(user, email, name) {
  const phone = maskPhone(user?.security_mobile ?? user?.phoneNumber ?? user?.phone ?? user?.mobile)
  if (phone) return phone
  if (PHONE_EMAIL.test(String(email ?? ""))) {
    const tail = String(name ?? "").trim()
    if (/^\d{4}$/.test(tail)) return `****${tail}`
  }
  return ""
}

function shownNameOf(value) {
  const s = typeof value === "string" ? value.trim() : ""
  if (!s || EMAIL_LIKE.test(s) || PHONE_LOCAL.test(s)) return ""
  return maskPhone(s) || s
}

function nicknameOf(user, name) {
  for (const key of ["nickname", "nick_name", "nickName", "display_name", "displayName"]) {
    const s = shownNameOf(user?.[key])
    if (s) return s
  }
  for (const v of [user?.name, name]) {
    const raw = typeof v === "string" ? v.trim() : ""
    if (!raw || /^\d{4}$/.test(raw)) continue
    const s = shownNameOf(raw)
    if (s) return s
  }
  return ""
}

function cardNameOf(user, email, name) {
  return nicknameOf(user, name) || phoneLabelOf(user, email, name)
}

function accountIdShown(value) {
  const s = typeof value === "string" ? value.trim() : ""
  return s && !s.includes("@") ? s : ""
}

function looksLikeEmail(value) {
  const s = typeof value === "string" ? value.trim() : ""
  return s.includes("@")
}

/** The non-email account id: masked phone, else the vendor uid. */
function accountIdOf({ phoneLabel, uid } = {}) {
  const phone = accountIdShown(phoneLabel)
  if (phone) return maskPhone(phone) || phone
  const id = accountIdShown(uid)
  if (id) return id
  if (typeof uid === "string" && looksLikeEmail(uid)) {
    return `qw-${createHash("sha256").update(uid.trim()).digest("hex").slice(0, 12)}`
  }
  return ""
}

/** Replaces a legacy email accountId with the stable non-email one. */
function migratedAccountId(cred, fresh = {}) {
  const current = typeof cred?.accountId === "string" ? cred.accountId.trim() : ""
  if (current && !looksLikeEmail(current)) return current
  const next = accountIdOf({
    phoneLabel: fresh.phoneLabel || cred?.phoneLabel,
    uid: cred?.uid,
  })
  return next || current
}

function sameAccount(a, b) {
  const one = typeof a?.uid === "string" ? a.uid.trim() : ""
  const other = typeof b?.uid === "string" ? b.uid.trim() : ""
  if (!one || !other) return undefined
  if (one !== other) return false
  const scope = (x) => {
    const team = typeof x?.teamId === "string" ? x.teamId.trim() : ""
    if (x?.identity === "biz" || team) return team || "biz"
    return ""
  }
  const left = scope(a)
  const right = scope(b)
  if (!left && !right) return true
  return !!left && left === right
}

function changed(a, b) {
  const out = {}
  for (const k of ["access", "refresh", "expires", "deviceToken", "deviceRefresh"]) if (b[k] !== a[k]) out[k] = b[k]
  return out
}

class UsageStatus extends Error {
  constructor(status) {
    super(`${site.name} usage: upstream HTTP ${status}`)
    this.status = status
  }
}

// Personal accounts report remaining credits and separate expiring wallets.
const num = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return "0"
  return String(Math.round(n * 100) / 100)
}
const unwrap = (v) =>
  v?.data && typeof v.data === "object" && !Array.isArray(v.data) ? v.data : v && typeof v === "object" ? v : {}
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const POOLS = [
  { key: "daily_credits", id: "daily", name: "每日积分" },
  { key: "monthly_credits", id: "monthly", name: "每月积分" },
  { key: "longterm_credits", id: "long-term", name: "长期积分" },
]
// The usage card shows only the two pools that also route the account. The
// daily pool stays in POOLS so batches still reconcile against every pool's
// total, but it never becomes a window.
const WALLET_POOLS = new Set(["monthly", "long-term"])
const instant = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : undefined
  }
  return undefined
}
const ZONE_END = /([+-])(\d{2}):?(\d{2})$/
const zoneOffset = (iso) => {
  if (typeof iso !== "string") return 0
  const m = ZONE_END.exec(iso.trim())
  if (!m) return 0
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000
}
const monthStart = (at, iso) => {
  const wall = new Date(at + zoneOffset(iso))
  return (
    wall.getUTCDate() === 1 &&
    wall.getUTCHours() === 0 &&
    wall.getUTCMinutes() === 0 &&
    wall.getUTCSeconds() === 0 &&
    wall.getUTCMilliseconds() === 0
  )
}
// A month window that ends at at began on the same day a month before, in
// the offset the vendor wrote, as Magpie's own cycleStart does for a month.
const monthWindow = (at, iso) => {
  if (!monthStart(at, iso)) return null
  const off = zoneOffset(iso)
  const wall = new Date(at + off)
  const y = wall.getUTCFullYear()
  const m = wall.getUTCMonth()
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const start =
    Date.UTC(
      y,
      m - 1,
      Math.min(wall.getUTCDate(), last),
      wall.getUTCHours(),
      wall.getUTCMinutes(),
      wall.getUTCSeconds(),
      wall.getUTCMilliseconds(),
    ) - off
  const span = Math.round((at - start) / 1000)
  return span > 0 ? { startsAt: new Date(start).toISOString(), span } : null
}
// active_wallets holds one batch per grant, with its balance and valid_to,
// but no pool name. Batches are attributed by matching their balances to
// the pools' total_balance; a batch with no readable or future valid_to is
// left out, never given a made-up time.
const walletBatches = (w, now) => {
  const d = unwrap(w)
  const list = (d.active_wallets ?? d.activeWallets)?.wallets
  if (!Array.isArray(list)) return []
  const out = []
  for (const x of list) {
    const balance = finite(x?.balance)
    const iso = x?.valid_to ?? x?.validTo
    const at = instant(iso)
    if (balance === undefined || balance <= 0 || at === undefined || at <= now) continue
    out.push({ balance, at, iso })
  }
  return out.sort((a, b) => a.at - b.at)
}
const WALLET_EPS = 0.005
const attributeBatches = (pools, batches) => {
  if (!batches.length) return
  const total = batches.reduce((s, b) => s + b.balance, 0)
  if (pools.length === 1) {
    if (Math.abs(total - pools[0].total) <= WALLET_EPS * Math.max(1, batches.length)) pools[0].batches = batches.slice()
    return
  }
  const wanted = pools.reduce((s, p) => s + p.total, 0)
  if (Math.abs(total - wanted) > WALLET_EPS * Math.max(1, batches.length)) return
  const targets = pools.map((pool) => ({ pool, total: pool.total })).sort((a, b) => a.total - b.total)
  const used = new Array(batches.length).fill(false)
  const picked = targets.map(() => [])
  let steps = 0
  const LIMIT = 20000
  const dfs = (i) => {
    if (steps++ > LIMIT) return null
    if (i === targets.length) return used.every(Boolean) ? picked.map((g) => g.slice()) : null
    const choose = (start, rem) => {
      if (steps++ > LIMIT) return null
      if (Math.abs(rem) <= WALLET_EPS) return dfs(i + 1)
      if (rem < -WALLET_EPS) return null
      for (let j = start; j < batches.length; j++) {
        if (used[j]) continue
        used[j] = true
        picked[i].push(batches[j])
        const got = choose(j + 1, rem - batches[j].balance)
        if (got) return got
        picked[i].pop()
        used[j] = false
      }
      return null
    }
    return choose(0, targets[i].total)
  }
  const groups = dfs(0)
  if (!groups) return
  targets.forEach((target, i) => {
    target.pool.batches = groups[i].sort((a, b) => a.at - b.at)
  })
}
const attributeFallback = (pools, batches) => {
  const monthly = pools.find((p) => p.id === "monthly")
  if (!monthly) return
  // QwenWork gives monthly credits a valid_to at the month's start; use it
  // only when the pool sums did not reconcile, and say nothing about the
  // other pools rather than guess their batches.
  const first = batches.find((b) => monthStart(b.at, b.iso))
  if (first) monthly.batches = [first]
}
const walletWindows = (w, now) => {
  const d = unwrap(w)
  const pools = []
  for (const pool of POOLS) {
    const p = d[pool.key]
    const total = p && typeof p === "object" ? finite(p.total_balance ?? p.totalBalance) : undefined
    if (total !== undefined && total >= 0) pools.push({ ...pool, total, batches: [] })
  }
  if (!pools.length) return []
  const batches = walletBatches(w, now)
  // Only pools with credits hold batches; a zero pool is shown as spent but
  // takes no reset from the grants that belong to the others.
  const funded = pools.filter((p) => p.total > 0)
  attributeBatches(funded, batches)
  if (batches.length && funded.length > 1 && funded.some((p) => !p.batches.length)) attributeFallback(funded, batches)
  return pools.filter((pool) => WALLET_POOLS.has(pool.id)).map((pool) => {
    // A wallet is the allowance: its balance and reset are what Magpie
    // routes on, so it is never set aside.
    const win = {
      name: pool.name,
      balance: pool.total,
      unit: "积分",
      display: `${num(pool.total)} 积分`,
    }
    const first = pool.batches[0]
    if (!first) return win
    const resetsAt = new Date(first.at).toISOString()
    if (pool.id === "monthly") {
      const month = monthWindow(first.at, first.iso)
      return month ? { ...win, resetsAt, ...month } : { ...win, resetsAt }
    }
    // Long-term grants expose only valid_to: show the remaining validity
    // from this read rather than invent a grant start that was never told.
    return {
      ...win,
      resetsAt,
      span: Math.max(1, Math.round((first.at - now) / 1000)),
      startsAt: new Date(now).toISOString(),
    }
  })
}
// A business account has no wallet endpoint; its plan quota is all Magpie
// can show. Personal accounts never fall back to it: their card is the two
// wallet windows alone.
const quotaWindows = (q, refreshAt, refresh) => {
  if (!q) return []
  const out = []
  const quotaWindow = (used, display, extra = {}) => {
    const w = { name: "Credits", used, display, ...extra }
    if (refreshAt !== undefined) {
      w.resetsAt = new Date(refreshAt).toISOString()
      const month = monthWindow(refreshAt, refresh)
      if (month) Object.assign(w, month)
    }
    return w
  }
  const total = finite(q.total)
  const remaining = finite(q.remaining)
  const used = finite(q.used) ?? (total !== undefined && remaining !== undefined ? total - remaining : undefined)
  if (total !== undefined && total > 0 && used !== undefined && used >= 0) {
    const left = remaining ?? Math.max(0, total - used)
    const leftPct = Math.min(100, Math.max(0, (100 * left) / total))
    out.push(
      quotaWindow(
        Math.min(100, (100 * used) / total),
        `used ${num(used)} / total ${num(total)} credits · remaining ${num(left)} (${num(leftPct)}%)`,
        { amount: used, limit: total, unit: "credits" },
      ),
    )
  }
  if (remaining !== undefined) {
    const exceeded =
      q.exceeded === true || q.is_quota_exceeded === true || q.isQuotaExceeded === true || remaining <= 0
    if (!out.length && exceeded) out.push(quotaWindow(100, "no credits left"))
    if (!out.length) {
      out.push({ name: "Credits", balance: remaining, unit: "credits", display: `${num(remaining)} credits` })
    }
  }
  return out
}
// Whether a quota says the account still has credits. A personal account
// whose wallet read failed must not be called spent on quota alone: it gets
// no window rather than a false "no credits" error.
const quotaHasCredits = (q) => {
  if (!q) return false
  if (q.exceeded === true || q.is_quota_exceeded === true || q.isQuotaExceeded === true) return false
  const total = finite(q.total)
  const used = finite(q.used)
  const remaining = finite(q.remaining)
  if (remaining !== undefined) return remaining > 0
  return total !== undefined && used !== undefined && total > used
}
const parseAccountContext = (ctx, wallets, now = Date.now(), personal = true) => {
  const data = unwrap(ctx)
  const q = data.quota && typeof data.quota === "object" && !Array.isArray(data.quota) ? data.quota : null
  const out = {}
  if (data.plan?.name) out.plan = String(data.plan.name)
  const refresh = data.plan?.next_refresh_date ?? data.plan?.next_due_date
  const refreshAt = instant(refresh)
  if (refreshAt !== undefined) out.until = new Date(refreshAt).toISOString()
  const walletWins = wallets ? walletWindows(wallets, now) : []
  if (personal) {
    if (walletWins.length) out.windows = walletWins
    else if (!quotaHasCredits(q)) out.error = `${site.name}: the account reports no credits`
  } else {
    const wins = quotaWindows(q, refreshAt, refresh)
    if (wins.length) out.windows = wins
    else out.error = `${site.name}: the account reports no credits`
  }
  return out
}
export const _internal = {
  parseAccountContext,
  walletWindows,
  cardNameOf,
  accountIdOf,
  migratedAccountId,
  sameAccount,
  runtimeModel,
}

// Model catalog, capabilities and context windows.
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"]

function freeOf(raw) {
  const price = raw.price_factor ?? raw.priceFactor
  if (typeof price === "number" && Number.isFinite(price)) {
    if (price !== 0) return false
    const p = raw.promotion ?? raw.prommotion
    const before = p?.before_promotion_price_factor ?? p?.beforePromotionPriceFactor
    return !(p?.active === true && typeof before === "number" && before > 0)
  }
  return (raw.is_free ?? raw.isFree) === true
}

function rateOf(raw) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  const p = raw.promotion ?? raw.prommotion
  const before = p?.before_promotion_price_factor ?? p?.beforePromotionPriceFactor
  const discount = num(p?.discount_factor) || num(p?.discountFactor)
  const discounted = p?.active === true && typeof before === "number" && before > 0
  const price = raw.price_factor ?? raw.priceFactor
  if (!Number.isFinite(price)) return { rate: 0, rateWas: 0 }
  let rate = Math.max(price, 0)
  let rateWas = Math.max(num(raw.original_price_factor), num(raw.originalPriceFactor))
  if (discounted) {
    rateWas = before
    if (rate === 0) rate = before * discount
  }
  if (rateWas <= rate) rateWas = 0
  return { rate, rateWas }
}

function windowsOf(raw) {
  const n = (v) => (Number.isInteger(v) && v > 0 ? v : 0)
  const windows = []
  let def = 0
  const cc = raw?.context_config ?? raw?.contextConfig
  if (cc && typeof cc === "object" && !Array.isArray(cc)) {
    for (const e of Object.values(cc)) {
      const t = n(e?.token_count)
      if (!t) continue
      if (!windows.includes(t)) windows.push(t)
      if (e.is_default === true || e.is_default === 1 || e.is_default === "1") def = t
    }
  }
  if (!windows.length) {
    const list = raw?.available_context_windows ?? raw?.availableContextWindows
    for (const v of Array.isArray(list) ? list : []) if (n(v) && !windows.includes(v)) windows.push(v)
    def = n(raw?.default_context_window ?? raw?.defaultContextWindow)
    if (!windows.includes(def)) def = 0
  }
  windows.sort((a, b) => a - b)
  return { windows, defaultWindow: def }
}

function modelInfo(raw) {
  const { windows, defaultWindow } = windowsOf(raw)
  const m = {
    key: raw.key,
    source: raw.source ?? "",
    name: raw.display_name || raw.key,
    images: !!raw.is_vl,
    context: windows.length ? windows[windows.length - 1] : raw.max_input_tokens || 0,
    windows,
    defaultWindow,
    thinks: !!raw.is_reasoning,
    alwaysThinks: false,
    efforts: Array.isArray(raw.reasoning_efforts) ? [...raw.reasoning_efforts] : [],
    defaultEffort: "",
    free: freeOf(raw),
    ...rateOf(raw),
    config: raw,
  }
  const tc = raw.thinking_config
  if (tc && typeof tc === "object") {
    m.thinks = tc.enabled != null
    m.alwaysThinks = m.thinks && tc.disabled == null
    m.efforts = []
    if (m.thinks) {
      for (const [name, e] of Object.entries(tc.enabled.efforts ?? {})) {
        m.efforts.push(name)
        if (e?.is_default) m.defaultEffort = name
      }
      const rank = (s) => (EFFORT_ORDER.includes(s) ? EFFORT_ORDER.indexOf(s) : EFFORT_ORDER.length)
      m.efforts.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    }
  }
  return m
}

async function fetchListing(cred) {
  const url = site.api + MODELS_PATH
  const res = await fetch(url, { headers: cosyHeaders(url, cred, ""), signal: AbortSignal.timeout(15_000) })
  const text = await res.text()
  if (!res.ok) {
    const again =
      res.status === 403 && /identity could not be verified/i.test(text)
        ? ` — ${site.name} didn't recognise this sign-in's identity; sign in to the account again`
        : ""
    throw new Error(`${site.name} models: HTTP ${res.status}: ${text.trim().slice(0, 512)}${again}`)
  }
  return JSON.parse(text)
}

function configModel(m) {
  const images = !!m.images
  return {
    name: m.name,
    limit: { context: m.context ?? 0, output: 0 },
    attachment: images,
    modalities: { input: images ? ["text", "image"] : ["text"], output: ["text"] },
    ...(m.efforts?.length
      ? { reasoning: true, variants: Object.fromEntries(m.efforts.map((e) => [e, { reasoningEffort: e }])) }
      : {}),
    tool_call: true,
  }
}

function runtimeModel(m) {
  return {
    id: m.id,
    providerID: site.id,
    name: m.name ?? m.id,
    api: { id: m.id, url: site.api, npm: CHAT },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context ?? 0, output: 0 },
    capabilities: {
      temperature: true,
      reasoning: !!m.efforts?.length,
      attachment: !!m.images,
      toolcall: true,
      input: { text: true, image: !!m.images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: Object.fromEntries((m.efforts ?? []).map((e) => [e, { reasoningEffort: e }])),
    free: !!m.free,
    rate: m.rate ?? 0,
    rateWas: m.rateWas ?? 0,
  }
}

// Convert OpenAI messages, tools and structured output to the agent protocol.

const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]

function fitEffort(want, levels) {
  if (want === "ultra" && !levels.includes(want)) want = "max"
  if (!levels.length || levels.includes(want)) return want
  const at = EFFORT_RANK.indexOf(want)
  if (at < 0) return want
  let best = want
  let dist = EFFORT_RANK.length
  for (const l of levels) {
    const i = EFFORT_RANK.indexOf(l)
    if (i < 0 || l === "none") continue
    const d = Math.abs(i - at)
    if (d < dist || (d === dist && i > at)) [best, dist] = [l, d]
  }
  return best
}

const SMALL_BUDGET = 1024

function effortFor(asked, m, budget = 0) {
  let want = String(asked ?? "").toLowerCase()
  if (!EFFORT_RANK.includes(want)) want = ""
  if (want === "" && budget > 0 && budget <= SMALL_BUDGET) want = "none"
  if (!m.thinks || (want === "none" && !m.alwaysThinks)) return [false, ""]
  if (!m.efforts.length) return [true, ""]
  if (want === "") return [true, m.defaultEffort]
  if (want === "none") return [true, m.efforts[0]]
  return [true, fitEffort(want, m.efforts)]
}

function imageBlock(p) {
  const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url
  return url ? { type: "image_url", image_url: { url } } : null
}

function blocksOf(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  const out = []
  for (const p of content ?? []) {
    if (p?.type === "text" && p.text != null) out.push({ type: "text", text: p.text })
    else if (p?.type === "image_url") {
      const b = imageBlock(p)
      if (b) out.push(b)
    }
  }
  return out
}

const textOf = (c) =>
  typeof c === "string"
    ? c
    : blocksOf(c)
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("")

function callID(at, k, c) {
  const args = c.function?.arguments
  const said = typeof args === "string" ? args : JSON.stringify(args ?? {})
  return (
    "call_" +
    createHash("sha256")
      .update(`${at}\0${k}\0${c.function?.name ?? ""}\0${said}`)
      .digest("hex")
      .slice(0, 32)
  )
}

function reasoningOf(m) {
  let text = ""
  for (const k of ["reasoning_content", "reasoning"]) if (!text && typeof m[k] === "string") text = m[k]
  if (!text && Array.isArray(m.reasoning_details))
    text = m.reasoning_details
      .map((d) => (typeof d?.text === "string" ? d.text : typeof d?.summary === "string" ? d.summary : ""))
      .join("")
  return text.trim() ? text : ""
}

function kimiModel(m) {
  const key = String(m?.key ?? "")
  return /^kmodel/i.test(key) || /kimi/i.test(key + " " + (m?.config?.display_name ?? "") + " " + (m?.name ?? ""))
}

function chatMessages(msgs, opts = {}) {
  const out = []
  const names = {}
  let seen = []
  const showSeen = () => {
    if (seen.length) out.push({ role: "user", content: seen })
    seen = []
  }
  let turn = null
  const asText = (txt, ims) => {
    const said = txt.trim()
    if (!said && !ims.length) return
    if (seen.length) seen.push({ type: "text", text: "\n\n" })
    if (said) seen.push({ type: "text", text: said })
    seen.push(...ims)
  }
  for (const [i, m] of msgs.entries()) {
    if (m.role === "system" || m.role === "developer") continue
    if (m.role === "user") turn = null
    if (m.role !== "user" && m.role !== "tool") showSeen()
    if (m.role === "tool") {
      let txt = textOf(m.content)
      const ims = Array.isArray(m.content)
        ? m.content
            .filter((p) => p?.type === "image_url")
            .map(imageBlock)
            .filter(Boolean)
        : []
      const named = String(m.tool_call_id ?? "").trim()
      const at = named ? (turn?.open.findIndex((id) => id === named) ?? -1) : -1
      const pick = at >= 0 ? at : turn ? turn.open.findIndex((id) => !turn.kept.has(id)) : -1
      if (pick < 0) {
        asText(txt, ims)
        continue
      }
      const answered = turn.open.splice(pick, 1)[0]
      if (ims.length) {
        let of = "tool call " + answered
        const name = names[answered] || m.name
        if (name) of = `${name} (${of})`
        seen.push({ type: "text", text: `[From the result of ${of}:]` }, ...ims)
        const note =
          ims.length === 1
            ? "[The tool returned an image; it follows in the next message.]"
            : `[The tool returned ${ims.length} images; they follow in the next message.]`
        txt = txt.trim() ? txt + "\n\n" + note : txt + note
      }
      out.push({ role: "tool", tool_call_id: answered, content: txt })
      continue
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      const calls = m.tool_calls.map((c, k) => {
        const id = String(c.id ?? "").trim() || callID(i, k, c)
        names[id] = c.function?.name
        const args = c.function?.arguments
        return {
          id,
          type: "function",
          function: { name: c.function?.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
        }
      })
      const think = reasoningOf(m)
      out.push({
        role: "assistant",
        content: textOf(m.content) || (opts.callText ?? ""),
        ...(think ? { reasoning_content: think } : {}),
        tool_calls: calls,
      })
      const open = calls.map((c) => c.id)
      const kept = new Set()
      for (let j = i + 1; j < msgs.length && msgs[j].role === "tool"; j++) {
        const id = String(msgs[j].tool_call_id ?? "").trim()
        if (open.includes(id)) kept.add(id)
      }
      turn = { open, kept }
      continue
    }
    let blocks = blocksOf(m.content)
    if (m.role === "assistant") blocks = blocks.filter((b) => b.type === "text")
    if (!blocks.length) continue
    if (m.role === "user" && seen.length) [blocks, seen] = [[...seen, ...blocks], []]
    const think = m.role === "assistant" ? reasoningOf(m) : ""
    out.push({ role: m.role, content: blocks, ...(think ? { reasoning_content: think } : {}) })
    turn = null
  }
  showSeen()
  return out
}

function windowFor(chat, m, reply = 0) {
  const base = m.defaultWindow || (m.config?.max_input_tokens > 0 ? m.config.max_input_tokens : 0) || m.context
  if (!m.windows?.length) return m.context
  const need =
    Math.ceil(Buffer.byteLength(JSON.stringify({ m: chat.messages ?? [], t: chat.tools ?? [] })) / 3) +
    Math.max(0, reply)
  if (base > 0 && need <= base) return base
  return m.windows.find((w) => w >= need) ?? m.windows[m.windows.length - 1]
}

const UNCACHED = new Set(["thinking", "redacted_thinking", "tool_use", "tool_result"])

function cacheMarked(msgs) {
  const out = msgs.map((m) => (m.role === "user" && Array.isArray(m.content) ? { ...m, contents: m.content } : m))
  const last = out.at(-1)
  if (last?.role !== "user" || !Array.isArray(last.content)) return out
  const at = last.content.findLastIndex((b) => b?.type && !UNCACHED.has(b.type))
  if (at < 0) return out
  const blocks = last.content.slice()
  blocks[at] = { ...blocks[at], cache_control: { type: "ephemeral" } }
  out[out.length - 1] = { ...last, content: blocks, contents: blocks }
  return out
}

function sessionOf(chat, named = "") {
  let seed = named
    ? "session\0" + named
    : String(chat.prompt_cache_key ?? "").trim()
      ? "key\0" + chat.prompt_cache_key
      : String(chat.user ?? "").trim()
        ? "user\0" + chat.user
        : ""
  if (!seed) {
    const msgs = chat.messages ?? []
    const sys = msgs.filter((x) => x.role === "system" || x.role === "developer").map((x) => textOf(x.content))
    const first = msgs.find((x) => x.role === "user")
    seed = "chat\0" + JSON.stringify([sys, first?.content ?? ""])
  }
  const h = createHash("sha256").update(seed).digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

const SESSION = "x-magpie-qoder-session"
const FALLBACK = "x-magpie-fallback"

function namedSession(input) {
  const s = String(input?.sessionID ?? "").trim()
  if (!s || /^magpie-[0-9a-f]{24}$/.test(s)) return ""
  return s.slice(0, 128)
}

const TASKS = new Map()
const TASK_MAX = 512
const TASK_IDLE = 2 * 60 * 60 * 1000

const taskName = (prompt) => (prompt.length > 10 ? prompt.slice(0, 10) : prompt)

function taskOf(sid, chat, now = Date.now()) {
  const msgs = chat.messages ?? []
  const at = msgs.findLastIndex((x) => x?.role === "user")
  const key = createHash("sha256")
    .update(JSON.stringify([sid, at, at < 0 ? null : (msgs[at].content ?? null)]))
    .digest("hex")
  for (const [k, t] of TASKS) {
    if (now - t.used <= TASK_IDLE) break
    TASKS.delete(k)
    endTask(t)
  }
  let t = TASKS.get(key)
  if (t && now - t.used > TASK_IDLE) {
    endTask(t)
    t = undefined
  }
  TASKS.delete(key)
  if (!t) {
    for (const o of TASKS.values()) if (o.sid === sid) endTask(o)
    t = { id: randomUUID(), sid, begin: now, answered: false, name: taskName(at < 0 ? "" : textOf(msgs[at].content)) }
  }
  t.used = now
  TASKS.set(key, t)
  while (TASKS.size > TASK_MAX) {
    const k = TASKS.keys().next().value
    endTask(TASKS.get(k))
    TASKS.delete(k)
  }
  return t
}

function endTask(t) {
  if (!t) return
  if (t.inflight) t.ended = true
  else void release(t)
}

const SUB_ONE = [
  "items",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "propertyNames",
  "additionalProperties",
  "unevaluatedProperties",
]
const SUB_LIST = ["anyOf", "oneOf", "allOf", "prefixItems"]
const SUB_MAP = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]

function typedUnions(schema) {
  if (!schema || typeof schema !== "object") return schema
  const root = structuredClone(schema)
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v)
  const target = (ref) => {
    if (!ref.startsWith("#/")) return undefined
    let at = root
    for (const k of ref.slice(2).split("/")) at = at?.[k.replaceAll("~1", "/").replaceAll("~0", "~")]
    return isObj(at) ? at : undefined
  }
  const object = (b, seen = []) => {
    if (!isObj(b)) return false
    if ("type" in b) return b.type === "object"
    if (typeof b.$ref !== "string" || seen.includes(b.$ref) || seen.length > 16) return false
    return object(target(b.$ref), [...seen, b.$ref])
  }
  const walk = (s, depth) => {
    if (!isObj(s) || depth > 64) return
    if (!("type" in s) && Array.isArray(s.oneOf) && s.oneOf.length && s.oneOf.every((b) => object(b))) s.type = "object"
    for (const k of SUB_ONE) walk(s[k], depth + 1)
    for (const k of SUB_LIST) for (const v of Array.isArray(s[k]) ? s[k] : []) walk(v, depth + 1)
    for (const k of SUB_MAP) if (isObj(s[k])) for (const v of Object.values(s[k])) walk(v, depth + 1)
  }
  walk(root, 0)
  return root
}

const REF_NODES = 20_000

function resolvedRefs(schema) {
  if (!schema || typeof schema !== "object") return schema
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v)
  const { $defs, definitions, ...rest } = schema
  const target = (ref) => {
    if (ref === "#") return rest
    if (!ref.startsWith("#/")) return undefined
    let at = schema
    for (const k of ref.slice(2).split("/")) at = at?.[k.replaceAll("~1", "/").replaceAll("~0", "~")]
    return isObj(at) ? at : undefined
  }
  let left = REF_NODES
  const walk = (node, chain) => {
    if (Array.isArray(node)) return node.map((v) => walk(v, chain))
    if (!isObj(node)) return node
    if (chain.length) left--
    const ref = typeof node.$ref === "string" ? node.$ref : undefined
    const out = {}
    for (const [k, v] of Object.entries(node)) if (k !== "$ref" || ref === undefined) out[k] = walk(v, chain)
    if (ref === undefined || chain.includes(ref) || left <= 0) return out
    const at = target(ref)
    return at ? { ...walk(at, [...chain, ref]), ...out } : out
  }
  return walk(rest, [])
}

const REFLESS = new Set()
const ILLEGAL_REF = /\billegal ref\b/i

function inlineRefs(f, body, m) {
  if (!ILLEGAL_REF.test(f?.message ?? "")) return false
  if (!JSON.stringify(body?.tools ?? []).includes('"$ref":"')) return false
  if (m?.key) REFLESS.add(m.key)
  for (const t of body.tools) t.function.parameters = resolvedRefs(t.function.parameters)
  return true
}

function modelConfig(m, thinking) {
  const raw = m.config ?? {}
  const key = String(raw.key ?? m.key ?? "").trim()
  if (!key || ["auto", "default"].includes(key) || key !== m.key)
    throw new Error(`no ${site.name} model key for "${m.key ?? ""}"`)
  const max = Number.isInteger(raw.max_input_tokens) && raw.max_input_tokens > 0 ? raw.max_input_tokens : 200_000
  return {
    key,
    display_name: raw.display_name || key,
    ...(raw.outer_provider ? { outer_provider: raw.outer_provider } : { model: "" }),
    format: raw.format ?? "openai",
    is_vl: !!raw.is_vl,
    is_reasoning: !!raw.is_reasoning && thinking,
    api_key: "",
    url: "",
    source: raw.source || "system",
    max_input_tokens: max,
  }
}
const FORMAT_TOOL = "StructuredOutput"
const FORMAT = Symbol("qoder.format")

function formatSchema(f) {
  const s = f?.json_schema?.schema ?? f?.schema
  return s && typeof s === "object" && !Array.isArray(s) ? s : undefined
}

function formatted(chat) {
  const f = chat?.response_format
  if (f?.type !== "json_schema" || chat[FORMAT]) return chat
  const schema = formatSchema(f)
  if (schema?.type !== "object") return chat
  const own =
    chat.tool_choice !== "none" ? (chat.tools ?? []).filter((t) => t?.type === "function" && t.function?.name) : []
  if (own.length) return chat
  const said = String(f.json_schema?.description ?? f.description ?? "").trim()
  const description =
    "Return the answer as this tool's arguments. You MUST call this tool exactly once." + (said ? " " + said : "")
  return {
    ...chat,
    tools: [{ type: "function", function: { name: FORMAT_TOOL, description, parameters: schema } }],
    tool_choice: "required",
    [FORMAT]: FORMAT_TOOL,
  }
}

function formatLine(chat) {
  const f = chat?.response_format
  if (chat?.[FORMAT] || (f?.type !== "json_schema" && f?.type !== "json_object")) return ""
  const schema = f.type === "json_schema" ? formatSchema(f) : undefined
  if (schema)
    return (
      "Respond with a single JSON value and nothing else, matching this JSON schema:\n" + JSON.stringify(schema) + "."
    )
  return "Respond with a single JSON object and nothing else."
}

async function* formatAnswer(it, first) {
  let held = []
  let call // the output index of the call taken, once it began
  try {
    for (let r = first; !r.done; r = await it.next()) {
      const e = r.value
      if (e.text) {
        if (call === undefined) held.push(e)
        continue
      }
      if (e.tool) {
        if (call === undefined) {
          call = e.tool.index
          held = []
          if (e.tool.args) yield { text: e.tool.args }
        }
        continue
      }
      if (e.args) {
        if (e.args.index === call && e.args.text) yield { text: e.args.text }
        continue
      }
      if (e.stop) {
        yield* held
        held = []
        yield { ...e, stop: e.stop === "tool_calls" ? "stop" : e.stop }
        continue
      }
      if (e.error) yield* held
      yield e
    }
    yield* held
  } finally {
    await it.return?.()
  }
}

function chatBody(chat, m, named = "", task) {
  const given = (chat.messages ?? [])
    .filter((x) => x.role === "system" || x.role === "developer")
    .map((x) => textOf(x.content))
    .filter(Boolean)
    .join("\n\n")
  const system = nameAlone(harnessComma(asAgentSDK(neutralKimi(given))))
  const tools =
    chat.tool_choice !== "none" ? (chat.tools ?? []).filter((t) => t?.type === "function" && t.function?.name) : []
  const baseSystem = site.systemPrompt
  let sysText = system ? baseSystem + "\n\n" + system : baseSystem
  if (chat.tool_choice === "required" && tools.length)
    sysText += "\nYou must call an available function in this response."
  const format = formatLine(chat)
  if (format) sysText += "\n\n" + format
  const sys = { type: "text", text: sysText }
  const budget = chat.max_completion_tokens || chat.max_tokens || 0
  const [thinking, effort] = effortFor(chat.reasoning_effort, m, typeof budget === "number" ? budget : 0)
  const asked = chat.max_completion_tokens || chat.max_tokens || 32000
  const cap = outputCap(m)
  const params = { enable_thinking: thinking, max_tokens: cap > 0 && asked > cap ? cap : asked }
  if (effort) params.reasoning_effort = effort
  const window = windowFor(chat, m, params.max_tokens)
  if (window > 0) params.context_length = window
  const request = randomUUID()
  const session = sessionOf(chat, named)
  task ??= taskOf(session, chat)
  const body = {
    request_id: request,
    request_set_id: task.id,
    chat_record_id: request,
    session_id: session,
    parameters: params,
    business: {
      product: site.businessProduct,
      version: site.cosyVersion,
      type: "agent",
      id: task.id,
      name: task.name ?? "",
      begin_at: task.begin,
      stage: task.answered ? "processing" : "start",
    },
    agent_id: "agent_common",
    task_id: "common",
    session_type: site.businessProduct,
    model_config: modelConfig(m, thinking),
    system: [sys],
    messages: [
      { role: "system", content: [sys] },
      ...cacheMarked(chatMessages(chat.messages ?? [], { callText: kimiModel(m) ? " " : "" })),
    ],
  }
  const schema = REFLESS.has(m?.key) ? resolvedRefs : (v) => v
  if (tools.length)
    body.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.function.name,
        description: t.function.description ?? "",
        parameters: schema(typedUnions(t.function.parameters)) ?? { type: "object", properties: {} },
      },
    }))
  return body
}

const OUTPUT_CAPS = { lmodel: 131072 }
const LEARNED_CAPS = new Map()
const MAX_TOKENS_RANGE = /\brange of max_tokens should be \[\s*(\d+)\s*,\s*(\d+)\s*\]/i

function outputCap(m) {
  const n = (v) => (Number.isInteger(v) && v > 0 ? v : 0)
  const raw = m?.config ?? {}
  return n(LEARNED_CAPS.get(m?.key)) || n(raw.max_output_tokens) || n(raw.maxOutputTokens) || n(OUTPUT_CAPS[m?.key])
}

function reclamp(f, body, m) {
  const cap = f?.maxTokens
  if (!(cap > 0) || !(body?.parameters?.max_tokens > cap)) return false
  if (m?.key) LEARNED_CAPS.set(m.key, cap)
  body.parameters.max_tokens = cap
  return true
}

const QUEUED = "10605"
const QUOTA_CODES = new Set(["110", "112", "113", "114", "115", "116", "117", "118", "119", "122"])
const REQUEST_CODES = new Set(["406", "416", "430", "80411", "80412", "100400", "100401", "100403"])
const SENSITIVE = "406"
const BUSY_WAIT = 30
const UPSTREAM_FAILED = /\berror in upstream response\b/i
const ALLOWANCE_USED = /\b(?:daily allowance exhausted|billing daily count exceeded|user quota exhausted)\b/i
const PAID_CONFIRM_CODES = new Set(["145", "146"])

function failure(status, text) {
  if (status < 400 || status > 599) status = 502
  let msg = String(text ?? "").trim()
  let code = ""
  let queue
  try {
    let j = JSON.parse(msg)
    const outerCode = j?.code == null ? "" : String(j.code)
    if (["", "401", "403"].includes(outerCode) && typeof j?.message === "string") {
      try {
        const inner = JSON.parse(j.message.trim())
        if (inner && !Array.isArray(inner) && String(inner.code) === QUEUED) j = inner
      } catch {}
    }
    code = j?.code == null ? "" : String(j.code)
    if (j?.message) msg = String(j.message)
    if (code === "101400" && j.upstream_code === "insufficient_quota") {
      const data = /^data: *(.+)$/m.exec(msg)
      if (data) {
        try {
          msg = JSON.parse(data[1])?.error?.message || msg
        } catch {}
      }
      return {
        status: 429,
        message: `usage limit reached: ${msg} (${site.name} ${code}: ${j.upstream_code})`,
        code: j.upstream_code,
        signIn: "",
      }
    }
    const d = typeof j?.details === "string" ? JSON.parse(j.details.trim()) : j?.details
    if (d?.error?.message) msg += ": " + d.error.message
    queue = j?.queue && typeof j.queue === "object" ? j.queue : undefined
    if (!queue && typeof j?.message === "string" && j.message.trim().startsWith("{")) {
      const q = JSON.parse(j.message.trim())
      if (q && typeof q === "object" && ("isQueued" in q || "serviceAvailable" in q || "retryAfterSeconds" in q))
        queue = q
    }
  } catch {}
  msg ||= STATUS_CODES[status] ?? `HTTP ${status}`
  if (code === QUEUED || queue?.isQueued === true || queue?.serviceAvailable === false) {
    const n = Number(queue?.retryAfterSeconds)
    const wait = Number.isFinite(n) && n > 0 ? Math.ceil(n) : BUSY_WAIT
    const model = queue?.modelKey ? ` for ${queue.modelKey}` : ""
    const queued = Number(queue?.queueCount)
    const ahead = Number.isFinite(queued) && queued > 1 ? `, ${Math.floor(queued) - 1} ahead` : ""
    const tier = queue?.queueType
      ? ` (this plan's queue: ${queue.queueType}${ahead})`
      : ahead
        ? ` (${ahead.slice(2)})`
        : ""
    const what = queue?.isQueued === true ? "queued the request" : "is busy"
    return {
      status: 503,
      message: `${site.name} ${what}${model}${tier}; try again in ${wait}s`,
      retryAfter: wait,
      signIn: "",
      queue: queue ?? {},
    }
  }
  if (QUOTA_CODES.has(code)) return { status: 429, message: "usage limit reached: " + msg, signIn: "" }
  if (PAID_CONFIRM_CODES.has(code)) return { status: 429, message: "usage limit reached: " + msg, signIn: "" }
  if (code === SENSITIVE || (status === 406 && !/^\d+$/.test(code)))
    return {
      status: 400,
      message: `${msg} — ${site.name}'s content safety check refused this conversation (406); sent again with the same history it is refused again, so start a new conversation`,
      signIn: "",
      type: "content_filter",
      code: 406,
    }
  if (REQUEST_CODES.has(code))
    return { status: 400, message: `${site.name} refused the request (${code}): ${msg}`, signIn: "" }
  const range = MAX_TOKENS_RANGE.exec(msg)
  if (range)
    return {
      status: 400,
      message: `${site.name} refused the request's max_tokens: ${msg}`,
      signIn: "",
      maxTokens: Number(range[2]),
    }
  if (UPSTREAM_FAILED.test(msg)) return { status: 502, message: msg, signIn: "" }
  if (status === 401 || status === 403) {
    if (code !== "105" && ALLOWANCE_USED.test(msg))
      return {
        status: 429,
        message: `usage limit reached: ${msg} (${site.name} said ${status}; the plugin never confirms paying with credits for you)`,
        signIn: "",
      }
    const said = msg && msg !== STATUS_CODES[status] ? ` (${site.name} said ${status}: ${msg.slice(0, 300)})` : ""
    return { status: 401, message: "the sign-in lapsed — sign in again" + said, lapsed: true }
  }
  if (status === 429 || msg.toLowerCase().includes("quota")) {
    const raw = String(text ?? "").trim()
    const seen = `${site.name} replied HTTP ${status}${code ? `, code ${code}` : ""}`
    const body = raw && raw !== msg ? `: ${raw.slice(0, 400)}` : ""
    return { status: 429, message: `usage limit reached: ${msg} (${seen}${body})` }
  }
  return { status, message: msg }
}

const errorResponse = ({
  status,
  message,
  signIn = status === 401 ? "kept" : undefined,
  retryAfter,
  type = "qoder_error",
  code = status,
}) =>
  new Response(JSON.stringify({ error: { message, type, code } }), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...(signIn ? { "X-Magpie-Sign-In": signIn } : {}),
      ...(retryAfter > 0 ? { "Retry-After": String(retryAfter) } : {}),
    },
  })

// Poll queued requests while keeping the streaming client connected.
const QUEUE_STATUS_PATH = "/algo/api/v2/service/ask/queue/status"
const QUEUE_FINISH_PATH = "/algo/api/v2/service/ask/finish?Encode=1"
const QUEUE = {
  budget: 4 * 60 * 1000, // the longest a request not streamed is held, its first answer's wait included
  held: 60 * 60 * 1000, // the longest a streamed one is, as QwenWork's client waits
  beat: 10_000, // the longest a held stream's client goes without a comment
  shortest: 500,
  longest: 30_000,
  unsaid: 30_000, // a pause when the queue gives no retryAfterSeconds
  recoveries: 10, // the queue waited out this many times, at most, for one request
  failures: 3, // status asks failing in a row that end the wait
  ask: 30_000, // the longest one status ask may take
  finish: 3_000, // the longest a finish may take, as QwenWork's client gives it
  silent: 120_000,
  stuck: 5 * 60 * 1000,
  now: () => Date.now(),
  log: (line) => console.warn(line),
  every: (fn, ms) => {
    const t = setInterval(fn, ms)
    return () => clearInterval(t)
  },
  pause: (ms, signal) =>
    new Promise((ok, no) => {
      if (signal?.aborted) return no(signal.reason ?? new DOMException("aborted", "AbortError"))
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", stop)
        ok()
      }, ms)
      const stop = () => {
        clearTimeout(t)
        no(signal.reason ?? new DOMException("aborted", "AbortError"))
      }
      signal?.addEventListener("abort", stop, { once: true })
    }),
}

function queuePause(seconds) {
  const n = Number(seconds)
  const ms = Number.isFinite(n) ? n * 1000 : QUEUE.unsaid
  return Math.min(QUEUE.longest, Math.max(QUEUE.shortest, ms))
}

class QueueEnd extends Error {}

const QUEUE_FIELDS = [
  "isQueued",
  "serviceAvailable",
  "queueType",
  "queueCount",
  "retryAfterSeconds",
  "waitTime",
  "subCode",
  "modelKey",
]

function queueSays(st) {
  if (!st || typeof st !== "object") return "nothing of the queue"
  const said = QUEUE_FIELDS.filter((k) => st[k] !== undefined && st[k] !== null && st[k] !== "").map(
    (k) => `${k} ${st[k]}`,
  )
  return said.length ? said.join(", ") : "nothing of the queue"
}

function queueLog(ask, text) {
  try {
    QUEUE.log(`${site.id}: ${ask.modelKey} in request set ${String(ask.requestSetId).slice(0, 8)}: ${text}`)
  } catch {}
}

function queueState(text) {
  let root
  try {
    root = JSON.parse(text)
  } catch {
    return undefined
  }
  const todo = [root]
  const seen = new Set()
  while (todo.length) {
    const o = todo.shift()
    if (!o || typeof o !== "object" || Array.isArray(o) || seen.has(o)) continue
    seen.add(o)
    const flag = (v) => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined)
    const isQueued = flag(o.isQueued)
    const serviceAvailable = flag(o.serviceAvailable)
    if (isQueued !== undefined || serviceAvailable !== undefined) {
      const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v))
      const str = (v) => (typeof v === "string" && v ? v : undefined)
      return {
        isQueued,
        serviceAvailable,
        modelKey: str(o.modelKey),
        queueType: str(o.queueType),
        retryAfterSeconds: num(o.retryAfterSeconds),
        queueCount: num(o.queueCount),
        waitTime: num(o.waitTime),
        subCode: str(o.subCode),
      }
    }
    for (const k of ["data", "result", "message", "body"]) {
      const v = o[k]
      if (v && typeof v === "object") todo.push(v)
      else if (typeof v === "string")
        try {
          todo.push(JSON.parse(v))
        } catch {}
    }
  }
  return undefined
}

async function queueStatus(api, cred, { requestSetId, modelKey, queueType, requestId, sessionId }, signal, deadline) {
  const q = new URLSearchParams({ requestSetId, modelKey })
  if (queueType) q.set("queueType", queueType)
  const url = `${api}${QUEUE_STATUS_PATH}?${q}`
  const headers = { ...cosyHeaders(url, cred, ""), "X-Request-ID": requestId, "X-Session-ID": sessionId }
  delete headers["Content-Type"]
  const left = Math.min(QUEUE.ask, deadline - QUEUE.now())
  if (left <= 0) throw new QueueEnd("the queue's wait ran out")
  const res = await fetch(url, {
    headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(left)]) : AbortSignal.timeout(left),
  })
  const text = await res.text()
  if (res.status === 404) throw new QueueEnd("QwenWork has no queue status here")
  if (!res.ok) throw new Error(`queue status: HTTP ${res.status}`)
  const st = queueState(text)
  if (!st) throw new QueueEnd("the queue status said nothing of the queue")
  return st
}

const queueReady = (st) => st.isQueued === false && st.serviceAvailable !== false

async function queueFinish(lease) {
  const { api, cred, requestSetId, modelKey, began } = lease
  if (!cred?.uid) return
  try {
    const url = api + QUEUE_FINISH_PATH
    const payload = JSON.stringify({
      model_key: modelKey,
      request_set_id: requestSetId,
      user_id: cred.uid,
      time_consumed: Math.max(0, Math.round(QUEUE.now() - began)),
    })
    const wire = encodeBody(JSON.stringify({ payload, encodeVersion: "1" }))
    const res = await fetch(url, {
      method: "POST",
      headers: cosyHeaders(url, cred, wire),
      body: wire,
      signal: AbortSignal.timeout(QUEUE.finish),
    })
    await res.arrayBuffer()
  } catch {}
}

function leaseOf(t, lease) {
  t.leases ??= new Map()
  const key = JSON.stringify([lease.requestSetId, lease.modelKey])
  if (!t.leases.has(key)) t.leases.set(key, lease)
  return key
}

function release(t, key) {
  if (!t?.leases?.size) return Promise.resolve()
  const done = key === undefined ? [...t.leases.values()] : t.leases.has(key) ? [t.leases.get(key)] : []
  if (key === undefined) t.leases.clear()
  else t.leases.delete(key)
  return Promise.all(done.map(queueFinish))
}

function stuckKey(st) {
  const n = Number(st?.queueCount)
  if (Number.isFinite(n) && n > 1) return ""
  return JSON.stringify([
    st?.isQueued,
    st?.serviceAvailable,
    Number.isFinite(n) ? n : null,
    st?.queueType ?? null,
    st?.subCode ?? null,
    st?.retryAfterSeconds ?? null,
  ])
}

async function queueWait(api, cred, ask, first, signal, deadline) {
  const began = QUEUE.now()
  let q = first ?? {}
  let asked = false
  let failed = 0
  let same = stuckKey(q)
  let since = QUEUE.now()
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
    const ranOut = () => (queueLog(ask, `the wait ran out after ${Math.round((QUEUE.now() - began) / 1000)}s`), false)
    if (QUEUE.now() >= deadline) return ranOut()
    if (asked) await QUEUE.pause(Math.min(queuePause(q.retryAfterSeconds), Math.max(0, deadline - QUEUE.now())), signal)
    asked = true
    if (QUEUE.now() >= deadline) return ranOut()
    let st
    try {
      st = await queueStatus(
        api,
        cred,
        { ...ask, modelKey: q.modelKey ?? ask.modelKey, queueType: q.queueType ?? ask.queueType },
        signal,
        deadline,
      )
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e
      if (e instanceof QueueEnd) {
        queueLog(ask, `the wait ends: ${e.message}`)
        return false
      }
      queueLog(ask, `queue status ask failed: ${e?.message ?? e}`)
      if (++failed >= QUEUE.failures) {
        queueLog(ask, `the wait ends: ${failed} status asks failed in a row`)
        return false
      }
      q = { ...q, retryAfterSeconds: undefined }
      continue
    }
    failed = 0
    ask.last = st
    queueLog(ask, `queue status: ${queueSays(st)}${queueReady(st) ? "; through, sending it again" : ""}`)
    q = { ...st, modelKey: st.modelKey ?? q.modelKey, queueType: st.queueType ?? q.queueType }
    const key = stuckKey(q)
    if (!key || key !== same) {
      same = key
      since = QUEUE.now()
    } else if (QUEUE.now() - since >= QUEUE.stuck && !queueReady(st)) {
      ask.stuck = true
      queueLog(
        ask,
        `the wait ends: the queue hasn't moved in ${Math.round(QUEUE.stuck / 60_000)} minutes with nothing ahead`,
      )
      return false
    }
    if (queueReady(st)) {
      if (st.retryAfterSeconds > 0)
        await QUEUE.pause(Math.min(queuePause(st.retryAfterSeconds), Math.max(0, deadline - QUEUE.now())), signal)
      return QUEUE.now() < deadline
    }
    if (st.serviceAvailable === false || st.isQueued === true) continue
    queueLog(ask, "the wait ends: the status is neither queued nor through")
    return false
  }
}

function holdQueued(f, clientSignal) {
  const enc = new TextEncoder()
  const gone = new AbortController()
  let ctl, stop, reader
  let closed = false
  const say = (text) => {
    if (closed) return
    try {
      ctl.enqueue(enc.encode(text))
    } catch {}
  }
  const end = () => {
    stop?.()
    if (closed) return
    closed = true
    try {
      ctl.close()
    } catch {}
  }
  const body = new ReadableStream({
    start(c) {
      ctl = c
      say(`: ${String(f.message).replace(/[\r\n]+/g, " ")}\n\n`)
      stop = QUEUE.every(() => say(": queued\n\n"), QUEUE.beat)
    },
    cancel(reason) {
      stop?.()
      closed = true
      gone.abort(reason ?? new DOMException("the client went away", "AbortError"))
      reader?.cancel(reason).catch(() => {})
    },
  })
  const response = new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
  const follow = async (done) => {
    const res = await done
    stop?.()
    if (closed) return res.body?.cancel().catch(() => {})
    if (!res.ok) {
      let message = res.statusText || `HTTP ${res.status}`
      let code = res.status
      let type
      try {
        const error = (await res.json())?.error
        message = error?.message ?? message
        if (error?.type === "content_filter") {
          type = error.type
          code = error.code ?? code
        }
      } catch {}
      say(`data: ${JSON.stringify({ error: { message, ...(type ? { type } : {}), code } })}\n\n`)
      return end()
    }
    reader = res.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done || closed) break
        ctl.enqueue(value)
      }
    } catch (e) {
      say(`data: ${JSON.stringify({ error: { message: e?.message ?? String(e), code: 502 } })}\n\n`)
    }
    end()
  }
  const signal = clientSignal ? AbortSignal.any([clientSignal, gone.signal]) : gone.signal
  return { response, signal, follow: (done) => void follow(done) }
}

// Decode SSE, including tool calls split across multiple chunks.
const CALL_OPEN = "\x3ctool_call\x3e"
const CALL_CLOSE = "\x3c/tool_call\x3e"
const FUNC = /\x3cfunction=([^>]+)\x3e([\s\S]*?)\x3c\/function\x3e/
const PARAM = /\x3cparameter=([^>]+)\x3e([\s\S]*?)\x3c\/parameter\x3e/g

function parseCall(v, tools = []) {
  try {
    const f = JSON.parse(v.trim())
    if (String(f?.name ?? "").trim() && f.arguments && typeof f.arguments === "object" && !Array.isArray(f.arguments))
      return { name: f.name.trim(), args: JSON.stringify(f.arguments) }
  } catch {}
  const m = FUNC.exec(v)
  if (!m || !m[1].trim()) return null
  const name = m[1].trim()
  const props = propsOf(tools, name)
  const args = {}
  for (const pm of m[2].matchAll(PARAM)) {
    const key = pm[1].trim()
    if (!key) continue
    args[key] = valueOf(pm[2].trim(), props[key])
  }
  return { name, args: JSON.stringify(args) }
}

const propsOf = (tools, name) =>
  (tools.find((t) => (t.function ?? t)?.name === name)?.function ?? {}).parameters?.properties ?? {}

function valueOf(v, prop) {
  if (prop?.type === "string") return v
  try {
    return JSON.parse(v.trim())
  } catch {
    return v
  }
}

const XML_AT = /<(?:antml:)?(?:function_calls>|invoke\s+name\s*=|function=)/
const XML_HOLD = /<(?:antml:)?(?:invoke\s[^<>]{0,300}|function=[^<>]{0,300})$/
const XML_STARTS = ["<invoke ", "<antml:invoke ", "<function="]
const XML_MARKS = ["<function_calls>", "<antml:function_calls>", ...XML_STARTS]
const XML_NEXT = /<(?:antml:)?invoke\s+name\s*=|<function=/
const XML_PARAM = /<(?:antml:)?parameter(?:\s+name\s*=\s*"([^"]+)"|=([^\s>]+))\s*>/g
const XML_CLOSES = ["</function_calls>", "</antml:function_calls>", "</invoke>", "</antml:invoke>", "</function>"]
const XML_LEFT = /^(?:\s+|<\/(?:antml:)?(?:function_calls|invoke|function)>)+/

function xmlArgs(s, props) {
  const opens = [...s.matchAll(XML_PARAM)]
  const args = {}
  let closed = opens.length > 0
  opens.forEach((m, k) => {
    let v = s.slice(m.index + m[0].length, k + 1 < opens.length ? opens[k + 1].index : s.length)
    const c = v.search(/<\/(?:antml:)?parameter>/)
    if (c >= 0) v = v.slice(0, c)
    else closed = false
    args[m[1] ?? m[2]] = valueOf(v.replace(/^\r?\n|\r?\n$/g, ""), props[m[1] ?? m[2]])
  })
  return { args, closed }
}

function xmlCall(s, end, tools) {
  const w = s.match(/^<(?:antml:)?function_calls>/)
  if (w) {
    const rest = s.slice(w[0].length).replace(/^\s+/, "")
    if (!end && (!rest || XML_STARTS.some((k) => k.startsWith(rest)))) return { wait: true }
    s = rest
  }
  let m = s.match(/^<(?:antml:)?invoke\s+name\s*=\s*"([^"<>]+)"\s*>/)
  let closeRe = /<\/(?:antml:)?invoke\s*>/
  if (!m) {
    m = s.match(/^<function=([^\s<>]+?)\s*>/)
    closeRe = /<\/function\s*>/
  }
  if (!m) {
    if (!end && (XML_STARTS.some((k) => k.startsWith(s)) || /^<(?:antml:)?(?:invoke\s|function=)[^<>]{0,300}$/.test(s)))
      return { wait: true }
    return { text: true }
  }
  const name = m[1].trim()
  if (!tools.some((t) => (t.function ?? t)?.name === name)) return { text: true }
  const body = s.slice(m[0].length)
  const c = body.match(closeRe)
  const n = body.search(XML_NEXT)
  let stop = c ? c.index : -1
  if (n >= 0 && (stop < 0 || n < stop)) stop = n
  if (stop < 0) {
    if (!end) return { wait: true }
    stop = body.length
  }
  const whole = !!c && c.index === stop
  const p = xmlArgs(body.slice(0, stop), propsOf(tools, name))
  if (!whole && !p.closed) {
    if (!/<(?:antml:)?parameter\b/.test(body.slice(0, stop))) return { text: true }
    return { error: CUT_SHORT }
  }
  return {
    call: { name, args: JSON.stringify(p.args) },
    rest: whole ? body.slice(stop + c[0].length) : body.slice(stop),
  }
}

function quoted(text) {
  if ((text.match(/```/g)?.length ?? 0) % 2) return true
  const line = text.slice(text.lastIndexOf("\n") + 1).replace(/```/g, "")
  return (line.match(/`/g)?.length ?? 0) % 2 === 1
}

const callish = (v) => v.trimStart().startsWith("{") || v.includes("\x3cfunction=")

const JSON_KEY = '{"tool_calls"'
const JSON_AT_ALL = /(^|\n)[ \t]*\{\s*"tool_calls"\s*:/g

function jsonHold(comb, start) {
  const n = comb.lastIndexOf("\n")
  if (n < 0 && !start) return 0
  const line = comb.slice(n + 1)
  const s = line.replace(/\s+/g, "")
  if (!JSON_KEY.startsWith(s)) return 0
  return line.length
}

function jsonEnd(v) {
  let depth = 0
  let str = false
  for (let k = 0; k < v.length; k++) {
    const c = v[k]
    if (str) {
      if (c === "\\") k++
      else if (c === '"') str = false
    } else if (c === '"') str = true
    else if (c === "{" || c === "[") depth++
    else if (c === "}" || c === "]") {
      if (--depth === 0) return k + 1
    }
  }
  return -1
}

function jsonCalls(v) {
  let f
  try {
    f = JSON.parse(v)
  } catch {
    return false
  }
  const list = f?.tool_calls
  if (!Array.isArray(list) || !list.length) return null
  const calls = []
  for (const e of list) {
    const fn = e?.function ?? e
    let args = fn?.arguments
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        return false
      }
    }
    if (!String(fn?.name ?? "").trim() || !args || typeof args !== "object" || Array.isArray(args)) return false
    calls.push({ name: fn.name.trim(), args: JSON.stringify(args) })
  }
  return calls
}

const CUT_SHORT = "the model's tool call, written as text, was cut short; it is not sent on as the answer"
const UNREADABLE = "the model's tool call, written as text, can't be read; it is not sent on as the answer"

class Splitter {
  textBuf = ""
  callBuf = ""
  inCall = false
  sawTool = false
  after = false // a bare call just ended: the closes and blanks after it are dropped
  sent = "" // the text given out so far, to tell a block in code from a call
  jsonBuf = null // a {"tool_calls": ...} object being read (plugins#1113)
  constructor(tools = []) {
    this.tools = tools.filter((t) => (t?.function ?? t)?.name)
  }
  text(out, t) {
    this.sent += t
    out.push({ text: t })
  }
  bare(out, comb, x, end) {
    const head = comb.slice(0, x)
    const at = comb.slice(x)
    const opener = at.match(/^<[^<>]*>?/)[0]
    if (quoted(this.sent + head)) {
      this.text(out, head + opener)
      return at.slice(opener.length)
    }
    const b = xmlCall(at, end, this.tools)
    if (b.wait) {
      if (head) this.text(out, head)
      this.textBuf = at
      return null
    }
    if (b.text) {
      this.text(out, head + opener)
      return at.slice(opener.length)
    }
    if (head) this.text(out, head)
    if (b.error) {
      out.push({ error: b.error })
      return false
    }
    this.sawTool = true
    out.push({ call: b.call })
    this.after = true
    return b.rest
  }
  left(comb, end) {
    const rest = comb.replace(XML_LEFT, "")
    if (!end && (!rest || XML_CLOSES.some((c) => c.length > rest.length && c.startsWith(rest)))) return null
    this.after = false
    return rest
  }
  json(out, end) {
    const v = this.jsonBuf
    const e = jsonEnd(v)
    if (e < 0) {
      if (!end) return null
      this.jsonBuf = null
      out.push({ error: CUT_SHORT })
      return false
    }
    this.jsonBuf = null
    const calls = jsonCalls(v.slice(0, e))
    if (calls === false) {
      out.push({ error: UNREADABLE })
      return false
    }
    if (!calls) {
      this.text(out, v.slice(0, e))
      return v.slice(e)
    }
    this.sawTool = true
    for (const c of calls) out.push({ call: c })
    return v.slice(e).replace(/^\s+/, "")
  }
  feed(input) {
    const out = []
    while (input) {
      if (this.jsonBuf !== null) {
        this.jsonBuf += input
        const next = this.json(out, false)
        if (next === false) return out
        if (next === null) break
        input = next
        continue
      }
      if (!this.inCall) {
        let comb = this.textBuf + input
        this.textBuf = ""
        if (this.after) {
          const rest = this.left(comb, false)
          if (rest === null) {
            this.textBuf = comb
            break
          }
          comb = rest
          if (!comb) break
        }
        const i = comb.indexOf(CALL_OPEN)
        const x = this.tools.length ? comb.search(XML_AT) : -1
        const start = !this.sent || this.sent.endsWith("\n")
        let k = -1
        for (const jm of comb.matchAll(JSON_AT_ALL)) {
          const at = jm.index + jm[1].length
          if ((jm[1] || start) && !quoted(this.sent + comb.slice(0, at))) {
            k = at
            break
          }
        }
        if (k >= 0 && (i < 0 || k < i) && (x < 0 || k < x)) {
          if (k > 0) this.text(out, comb.slice(0, k))
          this.jsonBuf = comb.slice(k).replace(/^[ \t]+/, "")
          input = ""
          const next = this.json(out, false)
          if (next === false) return out
          if (next === null) break
          input = next
          continue
        }
        if (x >= 0 && (i < 0 || x < i)) {
          const next = this.bare(out, comb, x, false)
          if (next === false) return out
          if (next === null) break
          input = next
          continue
        }
        if (i < 0) {
          let keep = 0
          for (const mark of this.tools.length ? [CALL_OPEN, ...XML_MARKS] : [CALL_OPEN])
            for (let n = Math.min(mark.length - 1, comb.length); n > keep; n--)
              if (comb.endsWith(mark.slice(0, n))) {
                keep = n
                break
              }
          const h = this.tools.length ? comb.search(XML_HOLD) : -1
          if (h >= 0) keep = Math.max(keep, comb.length - h)
          keep = Math.max(keep, jsonHold(comb, !this.sent || this.sent.endsWith("\n")))
          if (keep < comb.length) this.text(out, comb.slice(0, comb.length - keep))
          this.textBuf = comb.slice(comb.length - keep)
          break
        }
        if (i > 0) this.text(out, comb.slice(0, i))
        input = comb.slice(i + CALL_OPEN.length)
        this.inCall = true
        continue
      }
      const comb = this.callBuf + input
      this.callBuf = ""
      const j = comb.indexOf(CALL_CLOSE)
      if (j < 0) {
        this.callBuf = comb
        break
      }
      const body = comb.slice(0, j)
      const c = parseCall(body, this.tools)
      if (c) {
        this.sawTool = true
        out.push({ call: c })
      } else if (callish(body) && !quoted(this.sent)) {
        this.inCall = false
        out.push({ error: UNREADABLE })
        return out
      } else this.text(out, CALL_OPEN + body + CALL_CLOSE)
      input = comb.slice(j + CALL_CLOSE.length)
      this.inCall = false
    }
    return out
  }
  flush() {
    if (this.jsonBuf !== null) {
      const out = []
      const next = this.json(out, true)
      if (next) this.text(out, next)
      return out
    }
    if (this.inCall) {
      const body = this.callBuf
      this.inCall = false
      this.callBuf = ""
      if (callish(body) && !quoted(this.sent)) {
        const c = parseCall(body, this.tools)
        if (!c) return [{ error: CUT_SHORT }]
        this.sawTool = true
        return [{ call: c }]
      }
      const t = CALL_OPEN + body
      this.sent += t
      return [{ text: t }]
    }
    if (this.textBuf) {
      let t = this.textBuf
      this.textBuf = ""
      if (this.after) t = this.left(t, true)
      const out = []
      while (t) {
        const x = this.tools.length ? t.search(XML_AT) : -1
        if (x < 0) {
          this.text(out, t)
          break
        }
        const next = this.bare(out, t, x, true)
        if (next === false) break
        t = this.after ? this.left(next, true) : next
      }
      return out
    }
    return []
  }
}

async function* sseLines(body) {
  const dec = new TextDecoder()
  let buf = ""
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true })
    let n
    while ((n = buf.indexOf("\n")) >= 0) {
      yield buf.slice(0, n).trim()
      buf = buf.slice(n + 1)
    }
  }
  if (buf.trim()) yield buf.trim()
}

async function* events(body, tools = []) {
  const a = new Splitter(tools)
  let index = -1 // the tool call being given
  const native = new Map() // upstream index -> call and its output index
  const begun = [] // every native call, one an index has moved past too
  const piece = (f) =>
    f.call
      ? { tool: { index: ++index, id: "call_" + hexID(), name: f.call.name, args: f.call.args } }
      : f.error
        ? { error: { status: 502, message: f.error } }
        : { text: f.text }
  let usage
  let fr = ""
  let said = false
  for await (const line of sseLines(body)) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    let env
    try {
      env = JSON.parse(payload)
    } catch {
      continue
    }
    const inner = typeof env?.body === "string" ? env.body : ""
    if (env?.statusCodeValue != null && env.statusCodeValue !== 200) {
      yield { error: failure(Number(env.statusCodeValue), inner || payload) }
      return
    }
    if (inner.trim() === "[DONE]") break
    let chunk
    try {
      chunk = JSON.parse(inner.trim())
    } catch {
      continue
    }
    if (!Array.isArray(chunk?.choices) && (chunk?.error || (chunk?.code != null && chunk?.message))) {
      yield { error: failure(502, inner) }
      return
    }
    const delta = chunk?.choices?.[0]?.delta ?? {}
    if (delta.reasoning_content) {
      said = true
      yield { reasoning: delta.reasoning_content }
    }
    if (typeof delta.content === "string")
      for (const f of a.feed(delta.content)) {
        if (!f.call && !f.error && !f.text) continue
        const e = piece(f)
        yield e
        if (e.error) return
        said = true
      }
    for (const tc of delta.tool_calls ?? []) {
      const i = Number(tc.index ?? 0)
      const name = typeof tc.function?.name === "string" ? tc.function.name.trim() : ""
      const args = tc.function?.arguments ?? ""
      if (!tc.id && !name && !args) continue
      let call = native.get(i)
      if (!call || (tc.id && call.id && tc.id !== call.id)) {
        call = { id: "", args: "" }
        native.set(i, call)
        begun.push(call)
      }
      if (tc.id) call.id = tc.id
      if (call.index === undefined) {
        call.args += args
        if (!name) continue
        for (const f of a.flush()) {
          const e = piece(f)
          yield e
          if (e.error) return
        }
        a.sawTool = said = true
        call.index = ++index
        yield { tool: { index: call.index, id: call.id || "call_" + hexID(), name, args: call.args } }
      } else if (args) yield { args: { index: call.index, text: args } }
    }
    fr = chunk?.choices?.[0]?.finish_reason || fr
    const u = chunk?.usage
    if (u) {
      const credit = creditOf(u.credits) ?? usage?.credit
      usage = {
        prompt_tokens: u.prompt_tokens ?? 0,
        completion_tokens: u.completion_tokens ?? 0,
        total_tokens: (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
        ...(u.prompt_tokens_details?.cached_tokens
          ? { prompt_tokens_details: { cached_tokens: u.prompt_tokens_details.cached_tokens } }
          : {}),
        ...(u.completion_tokens_details?.reasoning_tokens
          ? { completion_tokens_details: { reasoning_tokens: u.completion_tokens_details.reasoning_tokens } }
          : {}),
        ...(credit !== undefined ? { credit } : {}),
      }
    }
  }
  for (const f of a.flush()) {
    const e = piece(f)
    yield e
    if (e.error) return
    said = true
  }
  const nameless = begun.filter((call) => call.index === undefined).length
  if (nameless && !said) {
    yield { error: { status: 502, message: NAMELESS, nameless: true } }
    return
  }
  if (nameless)
    console.warn(
      `${site.id}: dropped ${nameless} native tool call${nameless > 1 ? "s" : ""} the model never named (plugins#579)`,
    )
  yield { stop: a.sawTool ? "tool_calls" : fr === "length" ? "length" : "stop", usage }
}

function creditOf(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
}

const NAMELESS = "the model's native tool call has no name; it is not sent on as a tool"

async function opened(res, tools, onReader) {
  const reader = res.body.getReader()
  onReader?.(reader)
  const body = (async function* () {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        return
      }
      yield value
    }
  })()
  const it = events(body, tools)
  try {
    const first = await it.next()
    return { it, first }
  } finally {
    onReader?.(undefined)
  }
}

async function answer({ it, first }, chat, servedName = chat.model) {
  const id = "chatcmpl-" + hexID()
  const created = Math.floor(Date.now() / 1000)
  if (first.value?.error) return errorResponse(first.value.error)
  if (first.done) return errorResponse({ status: 502, message: `${site.name} ended without an answer` })
  if (chat[FORMAT]) {
    it = formatAnswer(it, first)
    first = await it.next()
    if (first.value?.error) return errorResponse(first.value.error)
    if (first.done) return errorResponse({ status: 502, message: `${site.name} ended without an answer` })
  }

  if (!chat.stream) {
    const msg = { role: "assistant", content: "" }
    let reasoning = ""
    const calls = []
    let stop = "stop"
    let usage
    for (let r = first; !r.done; r = await it.next()) {
      const e = r.value
      if (e.error) return errorResponse(e.error)
      if (e.text) msg.content += e.text
      if (e.reasoning) reasoning += e.reasoning
      if (e.tool)
        calls.push({ id: e.tool.id, type: "function", function: { name: e.tool.name, arguments: e.tool.args } })
      if (e.args) calls[e.args.index].function.arguments += e.args.text
      if (e.stop) [stop, usage] = [e.stop, e.usage]
    }
    if (reasoning) msg.reasoning_content = reasoning
    if (calls.length) msg.tool_calls = calls
    return Response.json({
      id,
      object: "chat.completion",
      created,
      model: servedName,
      choices: [{ index: 0, message: msg, finish_reason: stop }],
      ...(usage ? { usage } : {}),
    })
  }

  const enc = new TextEncoder()
  const chunk = (delta, finish_reason = null, extra = {}) =>
    enc.encode(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: servedName, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`,
    )
  let pending = first
  let began = false
  const stream = new ReadableStream({
    async pull(ctl) {
      const r = pending ?? (await it.next())
      pending = null
      if (!began) {
        began = true
        ctl.enqueue(chunk({ role: "assistant", content: "" }))
      }
      if (r.done) {
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
        return ctl.close()
      }
      const e = r.value
      if (e.text) ctl.enqueue(chunk({ content: e.text }))
      else if (e.reasoning) ctl.enqueue(chunk({ reasoning_content: e.reasoning }))
      else if (e.tool)
        ctl.enqueue(
          chunk({
            tool_calls: [
              {
                index: e.tool.index,
                id: e.tool.id,
                type: "function",
                function: { name: e.tool.name, arguments: e.tool.args },
              },
            ],
          }),
        )
      else if (e.args)
        ctl.enqueue(chunk({ tool_calls: [{ index: e.args.index, function: { arguments: e.args.text } }] }))
      else if (e.stop) ctl.enqueue(chunk({}, e.stop, e.usage ? { usage: e.usage } : {}))
      else if (e.error) {
        const { message, status, type, code = status } = e.error
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message, ...(type ? { type } : {}), code } })}\n\n`))
        ctl.close()
      }
    },
    cancel() {
      it.return?.()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
}

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

function signed(res, renewed) {
  const said = renewed ? "renewed" : res.ok ? "kept" : null
  if (!said) return res
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", said)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

export async function QwenWorkAuthPlugin({ client } = {}) {
  const ID = site.id
  // Serialize renewals by account and take Magpie's cross-process lock before refreshing.
  const locks = new Map()
  const accountKey = (a) => String(a?.uid)
  const locked = async (getAuth, fn) => {
    let stored = await getAuth()
    const key = accountKey(stored)
    const prior = locks.get(key)
    let release
    const tail = new Promise((ok) => {
      release = ok
    })
    locks.set(key, tail)
    try {
      if (prior) {
        await prior
        stored = await getAuth()
        if (accountKey(stored) !== key) return locked(getAuth, fn)
      }
      return await fn(stored)
    } finally {
      if (locks.get(key) === tail) locks.delete(key)
      release()
    }
  }
  const inLock = async (fn) => {
    const take = client?.auth?.lock
    if (typeof take !== "function") return fn(undefined)
    let ran = false
    let out
    await take.call(client.auth, { path: { id: ID } }, async (held) => {
      ran = true
      out = await fn(held)
    })
    return ran ? out : fn(undefined)
  }
  const heldNewer = (stored, held) =>
    held?.type === "oauth" &&
    held.access &&
    held.uid === stored?.uid &&
    ((held.refresh && held.refresh !== stored.refresh) ||
      (held.deviceRefresh && held.deviceRefresh !== stored.deviceRefresh))
      ? { ...stored, ...held }
      : stored
  // A refresh token is single-use. Concurrent readers may still hold an older pair.
  const spent = new Map()
  const latest = (a) => {
    for (let i = 0; i < 16 && a?.refresh; i++) {
      const s = spent.get(a.refresh)
      if (!s) break
      a = { ...a, ...s.got }
    }
    return a
  }
  const spend = (refresh, got) => {
    const now = Date.now()
    for (const [k, v] of spent) if (now - v.at > KEEP_SPENT_MS) spent.delete(k)
    spent.set(refresh, { got, at: now })
    return got
  }
  const listings = new Map()
  const renew = async (a, forCard = false) => {
    const pair = await refreshDevice(a.refresh, a)
    if (forCard) {
      const info = await refreshedNames({ ...a, ...pair })
      if (info.phoneLabel) pair.phoneLabel = info.phoneLabel
      if (info.cardName) pair.cardName = info.cardName
      const accountId = migratedAccountId(a, info)
      if (accountId && accountId !== a.accountId) pair.accountId = accountId
    }
    return spend(a.refresh, pair)
  }
  const renewals = new WeakSet()
  const unsaid = new Set()
  const renewed = (cred) => {
    const was = unsaid.delete(accountKey(cred))
    return renewals.has(cred) || was
  }
  // Retry a failed auth write on the next live read of the old token.
  const unsaved = new Map()

  const save = async (body, spentToken) => {
    if (typeof client?.auth?.set !== "function") return undefined
    let why
    for (let i = 0; i < 3; i++) {
      if (i) await sleep(100 * i)
      try {
        await client.auth.set({ path: { id: ID }, body })
        return true
      } catch (e) {
        why = e
      }
    }
    try {
      await client.app?.log?.({
        body: {
          service: ID,
          level: "error",
          message: `saving the renewed ${site.name} sign-in: ${why?.message ?? why}; tried again at its next use`,
        },
      })
    } catch {}
    if (spentToken) {
      unsaved.set(spentToken, body)
      while (unsaved.size > 32) unsaved.delete(unsaved.keys().next().value)
    }
    return false
  }

  const withUnsaved = async (stored, live) => {
    for (const k of [stored?.refresh, stored?.deviceRefresh]) {
      const left = k && unsaved.get(k)
      if (!left) continue
      if (live && (await save(left, k))) unsaved.delete(k)
      return { ...stored, ...left }
    }
    return stored
  }

  const migrate = async (cred) => {
    if (cred?.type !== "oauth") return cred
    const accountId = migratedAccountId(cred)
    if (!accountId || accountId === cred.accountId) return cred
    const next = { ...cred, accountId }
    await save(next)
    return next
  }

  const theirs = (getAuth, e, a, stored) =>
    e?.expired
      ? storedNewer(getAuth, (n) => !!n.refresh && n.refresh !== a.refresh && n.refresh !== stored.refresh)
      : undefined

  const saveRenewed = async (a, next, spentToken) => {
    if (!renewedTokens(a, next)) return
    renewals.add(next)
    await save(next, spentToken)
  }

  const fresh = async (getAuth, live = true) =>
    (await locked(getAuth, (a) => freshIn(a, getAuth, live, 0, true))) ??
    inLock((held) => locked(getAuth, (a) => freshIn(a, getAuth, live, 0, false, held)))
  const freshIn = async (stored, getAuth, live, again = 0, peek = false, held) => {
    if (stored?.type !== "oauth" || !stored.access || !stored.uid) throw new SignInGone(`${site.name}: not signed in`)
    stored = heldNewer(stored, held)
    const current = latest(await withUnsaved(stored, live))
    if (peek) {
      const accountId = migratedAccountId(current)
      if (accountId && accountId !== current.accountId) return undefined
      if (current.expires - Date.now() > REFRESH_LEAD) return current
      return undefined
    }
    const a = await migrate(current)
    if (a.expires - Date.now() > REFRESH_LEAD) return a
    let got
    try {
      got = await renew(a)
    } catch (e) {
      const newer = live && again < 3 && (await theirs(getAuth, e, a, stored))
      if (newer && accountKey(newer) === accountKey(a)) return freshIn(newer, getAuth, live, again + 1)
      throw e
    }
    const next = { ...a, ...got }
    await saveRenewed(a, next, stored.refresh)
    return next
  }

  const relogin = (getAuth, refused, live = true) =>
    inLock((held) =>
      locked(getAuth, async (stored) => {
        if (stored?.type !== "oauth" || !stored.access || !stored.uid)
          throw new SignInGone(`${site.name}: not signed in`)
        stored = heldNewer(stored, held)
        const a = latest(await withUnsaved(stored, live))
        if (a.access !== refused) return a
        const now = Date.now()
        for (const v of spent.values()) if (v.got.access === refused && now - v.at < RELOGIN_GAP) return undefined
        let got
        try {
          got = await renew(a)
        } catch (e) {
          const newer = live ? await theirs(getAuth, e, a, stored) : undefined
          if (newer) return latest(newer)
          throw e
        }
        const next = { ...a, ...got }
        await saveRenewed(a, next, stored.refresh)
        return next
      }),
    )

  const served = new Set(QWENWORK_MODELS.map((m) => m.id))
  const readModels = async (cred) => {
    const listing = await fetchListing(cred)
    const entries = listing?.[site.modelScene]
    if (!Array.isArray(entries)) return []
    const models = entries.filter((m) => !["", "auto", "default"].includes(String(m?.key ?? "").trim())).map(modelInfo)
    for (const model of models) served.add(model.key)
    return models
  }
  const rememberModels = (cred, ms) => {
    listings.set(accountKey(cred), ms)
    return ms
  }
  const models = async (cred) => listings.get(accountKey(cred)) ?? rememberModels(cred, await readModels(cred))

  const deviceToken = (getAuth, attempted) =>
    inLock((held) =>
      locked(getAuth, async (current) => {
        const stored = heldNewer(current, held)
        const a = latest(await withUnsaved(stored, true))
        if (a?.deviceToken !== attempted) return a?.deviceToken
        let pair
        try {
          pair = await refreshDevice(a.deviceRefresh, a)
        } catch (e) {
          if (!e?.refused) throw e
          const newer = await storedNewer(
            getAuth,
            (n) =>
              !!n.deviceRefresh && n.deviceRefresh !== a.deviceRefresh && n.deviceRefresh !== stored?.deviceRefresh,
          )
          if (newer) return latest(newer).deviceToken
          throw e
        }
        spend(a.refresh, pair)
        await save({ ...a, ...pair }, stored.refresh)
        return pair.deviceToken
      }),
    )
  const usage = async (getAuth) => {
    let signIn = "kept"
    try {
      const cred = await fresh(getAuth)
      if (renewed(cred)) signIn = "renewed"
      const read = async (token, path = site.usagePath) => {
        const res = await fetch(`${site.api}${path}`, {
          headers: { Accept: "application/json", ...qwenworkClientHeaders(), Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        })
        if (res.status !== 200) throw new UsageStatus(res.status)
        return res.json()
      }
      let env
      let token = cred.deviceToken ?? cred.access
      try {
        env = await read(token)
      } catch (e) {
        if (!(e instanceof UsageStatus) || (e.status !== 401 && e.status !== 403)) throw e
        if (!cred.deviceToken) throw e
        token = await deviceToken(getAuth, cred.deviceToken)
        env = await read(token)
      }
      let wallets
      const ctxUser = (env?.data ?? env)?.user
      const storedName = typeof cred?.cardName === "string" ? cred.cardName.trim() : ""
      const cardName = ctxUser ? cardNameOf(ctxUser, ctxUser.email, ctxUser.name) : shownNameOf(storedName)
      const who = cardName ? { user: cardName } : {}
      const personal = ctxUser?.is_biz !== true && ctxUser?.isBiz !== true
      if (personal) {
        try {
          wallets = await read(token, site.walletsPath)
        } catch {}
      }
      return { ...parseAccountContext(env, wallets, Date.now(), personal), signIn, ...who }
    } catch (e) {
      return { error: e?.message ?? String(e), signIn: e?.expired ? "expired" : signIn }
    }
  }
  const signedInError = (e) => {
    const said = String(e?.message ?? e)
    const prefix = `${site.name}: `
    return errorResponse({
      status: e instanceof SignInGone ? 401 : 502,
      message: said.startsWith(prefix) ? said.slice(prefix.length) : said,
      signIn: e?.expired ? "expired" : undefined,
    })
  }

  const ask = async (chat, cred, init, named = "", fallback = false, getAuth, asked = {}) => {
    asked.cred = cred
    let m
    let relogged = false
    let renamed = false
    let reclamped = false
    let inlined = false
    const listed = (ms) => ms.find((x) => x.key === chat.model)
    try {
      const cached = await models(cred)
      let ms = cached
      m = listed(cached)
      if (!m) {
        ms = await readModels(cred)
        m = listed(ms)
      }
      if (!m && getAuth && served.has(chat.model)) {
        relogged = true
        const next = await relogin(getAuth, cred.access)
        if (next) {
          cred = asked.cred = next
          ms = await readModels(cred)
          m = listed(ms)
        }
      }
      if (ms !== cached) rememberModels(cred, ms)
    } catch (e) {
      if (e instanceof SignInGone || e?.expired) return signedInError(e)
      return errorResponse({ status: 502, message: e?.message ?? String(e) })
    }
    if (!m) return errorResponse({ status: 400, message: `unknown or disabled model "${chat.model}"` })
    const name = m.name?.trim()
    const servedName = name && name !== m.key ? name : chat.model
    const api = site.api
    const CHAT_URL = api + CHAT_PATH
    const task = taskOf(sessionOf(chat, named), chat)
    let body
    try {
      body = chatBody(chat, m, named, task)
    } catch (e) {
      return errorResponse({ status: 400, message: e?.message ?? String(e) })
    }
    const began = QUEUE.now()
    let deadline = began + QUEUE.budget
    const ask = {
      requestSetId: body.request_set_id,
      requestId: body.request_id,
      sessionId: body.session_id,
      modelKey: m.key,
    }
    let held, onHeld
    let signal = init.signal
    const heard = new Promise((ok) => (onHeld = ok))
    const run = async () => {
      for (let sent = 0, waited = 0; ; sent++) {
        if (sent) {
          body.request_id = body.chat_record_id = randomUUID()
          ask.requestId = body.request_id
        }
        const wire = encodeBody(JSON.stringify(body))
        const headers = chatHeaders(CHAT_URL, cred, wire, m)
        const call = new AbortController()
        const callSignal = signal ? AbortSignal.any([signal, call.signal]) : call.signal
        let res, open
        let silent = false
        let pendingRead
        const hush = setTimeout(() => {
          silent = true
          call.abort()
          pendingRead?.cancel().catch(() => {})
        }, QUEUE.silent)
        try {
          res = await fetch(CHAT_URL, { method: "POST", headers, body: wire, signal: callSignal })
          if (silent)
            return errorResponse({
              status: 504,
              message: `${site.name} sent nothing for ${Math.round(QUEUE.silent / 1000)}s after the request (no first event); the call was dropped`,
              signIn: "",
            })
          if (res.ok)
            open = await opened(
              res,
              chat.tool_choice !== "none" ? (chat.tools ?? []).filter((t) => t?.type === "function") : [],
              (reader) => {
                pendingRead = reader
              },
            )
        } catch (e) {
          if (silent) {
            const who = site.name
            return errorResponse({
              status: 504,
              message: `${who} sent nothing for ${Math.round(QUEUE.silent / 1000)}s after the request (${res ? "no first event" : "no reply headers"}); the call was dropped`,
              signIn: "",
            })
          }
          return errorResponse({ status: 502, message: e.message })
        } finally {
          clearTimeout(hush)
          pendingRead = undefined
        }
        if (silent)
          return errorResponse({
            status: 504,
            message: `${site.name} sent nothing for ${Math.round(QUEUE.silent / 1000)}s after the request (no first event); the call was dropped`,
            signIn: "",
          })
        const f = !res.ok ? failure(res.status, (await res.text()).slice(0, 1 << 20)) : open.first.value?.error
        if (f) call.abort()
        if (f?.lapsed && getAuth && !relogged) {
          relogged = true
          let next
          try {
            next = await relogin(getAuth, cred.access)
          } catch (e) {
            return signedInError(e)
          }
          if (next) {
            cred = asked.cred = next
            continue
          }
        }
        if (f?.nameless && !renamed) {
          renamed = true
          continue
        }
        if (!reclamped && reclamp(f, body, m)) {
          reclamped = true
          continue
        }
        if (!inlined && inlineRefs(f, body, m)) {
          inlined = true
          continue
        }
        if (!f) task.answered = true
        if (!f?.queue) return f ? errorResponse(f) : answer(open, chat, servedName)
        const lease = leaseOf(task, { api, cred, requestSetId: ask.requestSetId, modelKey: m.key, began: QUEUE.now() })
        const giveUp = (r) => {
          void release(task, lease)
          return r
        }
        queueLog(ask, `queued (${QUEUED}) on send ${sent + 1}: ${queueSays(f.queue)}`)
        if (fallback) {
          queueLog(ask, "not waited: another candidate follows")
          return giveUp(errorResponse(f))
        }
        if (waited >= QUEUE.recoveries) {
          const again = `${site.name}'s queue let it through ${waited} times and queued each resend again; its last status: ${queueSays(ask.last)}`
          queueLog(ask, `the wait ends: ${again}`)
          return giveUp(errorResponse({ ...f, message: `${f.message} (${again})` }))
        }
        if (chat.stream && !held) {
          held = holdQueued(f, init.signal)
          signal = held.signal
          deadline = began + QUEUE.held
          onHeld(held.response)
        }
        try {
          if (!(await queueWait(api, cred, ask, f.queue, signal, deadline)))
            return giveUp(
              errorResponse(
                ask.stuck
                  ? {
                      ...f,
                      message: `${f.message} (the queue hasn't moved in ${Math.round(QUEUE.stuck / 60_000)} minutes with nothing ahead)`,
                    }
                  : f,
              ),
            )
        } catch (e) {
          return giveUp(errorResponse({ status: 502, message: e?.message ?? String(e) }))
        }
        waited++
      }
    }
    task.inflight = (task.inflight ?? 0) + 1
    const done = run()
      .catch((e) => errorResponse({ status: 502, message: e?.message ?? String(e) }))
      .finally(() => {
        if (--task.inflight === 0 && task.ended) void release(task)
      })
    const res = await Promise.race([done, heard])
    if (res !== held?.response) return res
    held.follow(done)
    return res
  }
  return {
    async "chat.headers"(input, output) {
      if (input?.model?.providerID !== ID && input?.provider?.info?.id !== ID) return
      const s = namedSession(input)
      if (s) output.headers[SESSION] = s
    },
    auth: {
      provider: ID,
      refreshLead: RENEW_LEAD,
      rotating: true,
      same: sameAccount,
      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || !auth.uid || !String(auth.refresh ?? "").trim()) return undefined
        const out = await locked(
          () => auth,
          async () => {
            const a = latest(await withUnsaved(auth, false))
            if (a.access !== auth.access && a.expires - Date.now() > RENEW_LEAD) {
              const fields = changed(auth, a)
              const accountId = migratedAccountId(a)
              if (accountId && accountId !== auth.accountId) fields.accountId = accountId
              return fields
            }
            let got
            try {
              got = await renew(a, true)
            } catch (e) {
              if (e?.expired) throw Object.assign(new Error(e.message), { signIn: "expired" })
              throw e
            }
            const fields = changed(auth, { ...a, ...got })
            if (got.phoneLabel) fields.phoneLabel = got.phoneLabel
            if (got.cardName) fields.cardName = got.cardName
            if (got.accountId && got.accountId !== auth.accountId) fields.accountId = got.accountId
            return fields
          },
        )
        unsaved.delete(auth.refresh)
        if (auth.deviceRefresh) unsaved.delete(auth.deviceRefresh)
        return out
      },
      async loader(getAuth) {
        let a = await getAuth()
        if (a?.type !== "oauth") return {}
        const accountId = migratedAccountId(a)
        if (accountId && accountId !== a.accountId) a = await inLock((held) => migrate(held?.type === "oauth" ? held : a))
        return {
          baseURL: site.api,
          apiKey: "qoder",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            if (!/\/chat\/completions$/.test(new URL(url).pathname))
              return errorResponse({ status: 404, message: "only chat completions are served" })
            let chat
            try {
              chat = JSON.parse(await bodyText(input, init))
            } catch {
              return errorResponse({ status: 400, message: "a request that isn't JSON" })
            }
            chat = formatted(chat)
            let cred
            try {
              cred = await fresh(getAuth)
            } catch (e) {
              return signedInError(e)
            }
            const h = new Headers(input instanceof Request ? input.headers : undefined)
            new Headers(init.headers ?? {}).forEach((v, k) => h.set(k, v))
            const asked = {}
            const named = h.get(SESSION)?.trim().slice(0, 128) ?? ""
            const res = await ask(chat, cred, init, named, h.get(FALLBACK) === "1", getAuth, asked)
            return signed(res, renewed(cred) || (asked.cred !== cred && renewed(asked.cred)))
          },
        }
      },
      methods: [{ type: "oauth", label: `Sign in with ${site.name}`, authorize: () => deviceSignIn() }],
      usage,
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: site.name,
        npm: CHAT,
        api: site.api,
        ...was,
        models: { ...Object.fromEntries(QWENWORK_MODELS.map((m) => [m.id, configModel(m)])), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "oauth") return provider.models
        let ms
        try {
          const cred = await fresh(async () => auth, false)
          if (renewals.has(cred)) unsaid.add(accountKey(cred))
          ms = await readModels(cred)
          rememberModels(cred, ms)
        } catch (e) {
          if (e?.expired) throw Object.assign(new Error(e.message), { signIn: "expired" })
          return provider.models
        }
        if (!ms.length) return provider.models
        const out = Object.fromEntries(
          ms.map((m) => [
            m.key,
            runtimeModel({
              id: m.key,
              name: m.name,
              context: m.context,
              images: m.images,
              efforts: m.thinks ? m.efforts : [],
              free: m.free,
              rate: m.rate,
              rateWas: m.rateWas,
            }),
          ]),
        )
        return out
      },
    },
  }
}
