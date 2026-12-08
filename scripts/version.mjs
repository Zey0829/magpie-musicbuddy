// 版本管理：把 package.json 的 version 和 CHANGELOG.md 的小节绑在一起，别让两者漂开。
//
//   node scripts/version.mjs bump patch|minor|major   升版本 + 在 CHANGELOG 顶部插空骨架
//   node scripts/version.mjs check                    两边必须对应，不对应 exit 1
//   node scripts/version.mjs notes                    打印当前版本小节正文（发版正文用）
//
// 只改两个文件：package.json 的 version、CHANGELOG.md 的新小节。不碰 git，不碰依赖。
import { readFileSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkgPath = join(root, "package.json")
const logPath = join(root, "CHANGELOG.md")

const die = (msg) => { console.error(msg); process.exit(1) }

// ── CHANGELOG 解析 ─────────────────────────────────────────────────────────
// "## 0.2.0" / "## v0.2.0" / "## [0.2.0]" / "## 0.2.0 – 2026-01-01" 都认成 0.2.0
const normVersion = (s) =>
  s.trim().split(/[\s(（:：]/)[0].replace(/^\[|\]$/g, "").replace(/^v/i, "")

/** 返回 [{ version, heading, line, body }]，按文件里的先后顺序。 */
function sections(md) {
  const lines = md.split("\n")
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!/^##\s+\S/.test(lines[i])) continue
    const raw = lines[i].replace(/^##\s+/, "").trim()
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^##\s+/.test(lines[j])) { end = j; break }
    }
    out.push({
      version: normVersion(raw),
      heading: lines[i],
      line: i + 1,
      body: lines.slice(i + 1, end).join("\n"),
    })
  }
  return out
}

const readPkg = () => JSON.parse(readFileSync(pkgPath, "utf8"))
const readLog = () => readFileSync(logPath, "utf8")

function currentVersion() {
  const v = String(readPkg().version ?? "")
  if (!/^\d+\.\d+\.\d+$/.test(v)) {
    die(`package.json 的 version 不是 x.y.z：${JSON.stringify(v)}`)
  }
  return v
}

// 一个小节里，哪些 ### 子节一条 bullet 都没有（骨架没填）。
function emptySubsections(body) {
  const out = []
  const lines = body.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const m = /^###\s+(.+?)\s*$/.exec(lines[i])
    if (!m) continue
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^###?\s+/.test(lines[j])) { end = j; break }
    }
    const filled = lines.slice(i + 1, end).some((l) => /^\s*[-*]\s+\S/.test(l))
    if (!filled) out.push(m[1])
  }
  return out
}

// ── bump ────────────────────────────────────────────────────────────────────
function bump(kind) {
  const pkg = readPkg()
  const cur = currentVersion()
  const [maj, min, pat] = cur.split(".").map(Number)

  let next
  if (kind === "patch") next = `${maj}.${min}.${pat + 1}`
  else if (kind === "minor") next = `${maj}.${min + 1}.0`
  else if (kind === "major") next = `${maj + 1}.0.0`
  else die(`bump 需要 patch | minor | major，收到：${JSON.stringify(kind)}`)

  const md = readLog()
  const all = sections(md)
  if (all.some((s) => s.version === next)) {
    die(`CHANGELOG.md 已经有 ## ${next} 小节（第 ${all.find((s) => s.version === next).line} 行），先把那个处理掉再 bump`)
  }
  if (!all.some((s) => s.version === cur)) {
    console.warn(`注意：CHANGELOG.md 里本来就没有 ## ${cur} 小节，本次 bump 不补它。`)
  }

  // 1) package.json
  pkg.version = next
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n")

  // 2) CHANGELOG：插在第一个 ## 小节之前（也就是文件顶部、标题之后）
  const block = `## ${next}\n\n### Fixed\n\n### Added\n\n### Changed\n\n`
  const firstHeading = md.search(/^##\s+\S/m)
  const out = firstHeading === -1
    ? md.replace(/\s*$/, "\n\n") + block
    : md.slice(0, firstHeading) + block + md.slice(firstHeading)
  writeFileSync(logPath, out)

  console.log(`${cur} → ${next}`)
  console.log(`改了 package.json（version）和 CHANGELOG.md（插了 ## ${next} 空骨架）`)
  console.log("下一步：")
  console.log(`  1. 填 CHANGELOG.md 的 ## ${next}（Fixed / Added / Changed，填完删掉用不上的小节）`)
  console.log("  2. node scripts/check.mjs")
  console.log(`  3. git commit -am "chore: 发布 ${next}" && git tag v${next} && git push --follow-tags`)
}

// ── check ───────────────────────────────────────────────────────────────────
function check() {
  const version = currentVersion()
  const md = readLog()
  const all = sections(md)
  const hit = all.find((s) => s.version === version)

  if (!hit) {
    console.error(`FAIL  CHANGELOG.md 里没有 ## ${version} 小节`)
    console.error(`      现有小节：${all.length ? all.map((s) => s.version).join(", ") : "（一个都没有）"}`)
    console.error(`      先跑 node scripts/version.mjs bump patch|minor|major`)
    process.exit(1)
  }

  const problems = []
  const newer = all.filter((s) => semverCmp(s.version, version) > 0)
  if (newer.length) {
    problems.push(
      `CHANGELOG.md 里有比 package.json 更新的小节：${newer.map((s) => s.version).join(", ")}`,
      "说明 version 没跟上，或者那几节是误插的。",
    )
  }
  const empty = emptySubsections(hit.body)
  if (problems.length) {
    console.error(`FAIL  ${problems[0]}`)
    for (const p of problems.slice(1)) console.error(`      ${p}`)
    process.exit(1)
  }

  console.log(`PASS  package.json ${version} ↔ CHANGELOG.md 第 ${hit.line} 行 ${hit.heading.trim()}`)
  if (empty.length) {
    console.warn(`WARN  ## ${version} 里这些子节还是空的：${empty.join(", ")}`)
    console.warn("      空骨架能过 check，但 Release 正文抽出来是空的（notes 会拦）。填掉或删掉。")
  } else {
    console.log(`PASS  ## ${version} 至少一节有内容`)
  }
}

// "1.2.3" 比大小：正数 a 更新，负数 b 更新，0 相等。版本串含非数字（如 "Unreleased"）当更旧。
function semverCmp(a, b) {
  const pa = String(a).split(".").map(Number)
  const pb = String(b).split(".").map(Number)
  if (!pa.every(Number.isFinite)) return -1
  if (!pb.every(Number.isFinite)) return 1
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

// 把没填的 ### 子节整块丢掉，Release 正文只留写过的内容。
function stripEmptySubsections(body) {
  const lines = body.split("\n")
  const out = []
  let i = 0
  while (i < lines.length) {
    if (!/^###\s+\S/.test(lines[i])) { out.push(lines[i++]); continue }
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^###?\s+/.test(lines[j])) { end = j; break }
    }
    const inner = lines.slice(i + 1, end)
    if (inner.some((l) => l.trim())) out.push(...lines.slice(i, end))
    i = end
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

// ── notes ───────────────────────────────────────────────────────────────────
function notes() {
  const version = currentVersion()
  const hit = sections(readLog()).find((s) => s.version === version)
  if (!hit) die(`FAIL  CHANGELOG.md 里没有 ## ${version} 小节`)
  const body = stripEmptySubsections(hit.body)
  if (!/^\s*[-*]\s+\S/m.test(body)) {
    die(`FAIL  ## ${version} 小节里一条 bullet 都没有（还是空骨架），先填 CHANGELOG.md`)
  }
  process.stdout.write(body + "\n")
}

// ── 入口 ────────────────────────────────────────────────────────────────────
const [cmd, arg] = process.argv.slice(2)
switch (cmd) {
  case "bump": bump(arg); break
  case "check": check(); break
  case "notes": notes(); break
  default:
    console.error("用法：")
    console.error("  node scripts/version.mjs bump patch|minor|major")
    console.error("  node scripts/version.mjs check")
    console.error("  node scripts/version.mjs notes")
    process.exit(cmd ? 1 : 0)
}
