// magpie 升级后自动比对插件契约有没有变。
//
// 用法：
//   node scripts/contract-diff.mjs [magpie.exe]        比对，有变化 exit 1
//   node scripts/contract-diff.mjs --update            用当前版本覆盖基线
//
// 为什么需要它：插件契约是嵌在 magpie 二进制里的源码。magpie 发新版可能改字段名或语义，
// 而插件不会因此报错 —— 只会静默少一块能力（比如 limit.context 改名后窗口就传不出去）。
// 没有这个脚本，只能等用户报「模型上下文显示 0」才发现。
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const SNAP = join(root, ".code", "contract", "snapshot.txt")
const PY = join(root, "scripts", "extract-contract.py")
const EXE = process.argv[3] || process.argv[2] || "C:\\Users\\85703\\AppData\\Local\\Programs\\magpie\\magpie.exe"
const update = process.argv.includes("--update")

if (!existsSync(PY)) {
  console.error("缺 scripts/extract-contract.py")
  process.exit(2)
}
if (!existsSync(EXE)) {
  console.error(`找不到 magpie 可执行文件：${EXE}\n用法：node scripts/contract-diff.mjs <magpie.exe>`)
  process.exit(2)
}

let raw
const FULL = join(root, "scripts", "magpie-plugin-contract-full.txt")
try {
  execFileSync("python", [PY, EXE], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 })
  // extract-contract.py 把正文写进同目录的 magpie-plugin-contract-full.txt，
  // stdout 只是摘要 —— 摘要比对毫无意义，必须读正文。
  raw = readFileSync(FULL, "utf8")
} catch (e) {
  console.error("抽取契约失败：", e?.message ?? e)
  process.exit(2)
}

// 只留「行」做集合比对：抽取结果夹着二进制噪声，逐行比反而更稳
const now = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)
const nowSet = new Set(now)

mkdirSync(dirname(SNAP), { recursive: true })

if (update || !existsSync(SNAP)) {
  writeFileSync(SNAP, now.join("\n"))
  console.log(`${update ? "已更新" : "已写入"}基线：${SNAP}（${now.length} 行）`)
  process.exit(0)
}

const was = readFileSync(SNAP, "utf8").split("\n").filter(Boolean)
const wasSet = new Set(was)
const added = now.filter((l) => !wasSet.has(l))
const removed = was.filter((l) => !nowSet.has(l))

if (!added.length && !removed.length) {
  console.log(`契约无变化（${now.length} 行）`)
  process.exit(0)
}

console.log(`契约有变化：+${added.length} / -${removed.length}`)
for (const l of added.slice(0, 40)) console.log("  +", l.slice(0, 160))
for (const l of removed.slice(0, 40)) console.log("  -", l.slice(0, 160))
if (added.length > 40 || removed.length > 40) console.log(`  …（各只列前 40 行）`)
console.log("\n确认无影响后跑：node scripts/contract-diff.mjs --update")
process.exit(1)
