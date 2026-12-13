import { deepStrictEqual } from "node:assert"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"

import { rolldown } from "rolldown"

import manifest from "../package.json" with { type: "json" }

// Re-exporting the selected names keeps the API live without counting application code.
const bundle = async (file, names) => {
  const build = await rolldown({
    input: "consumer",
    platform: "neutral",
    plugins: [
      {
        name: "consumer",
        resolveId: (id) => (id === "consumer" ? id : null),
        load: (id) =>
          id === "consumer" ? `export ${names} from ${JSON.stringify(resolve(file))}` : null,
      },
    ],
  })
  try {
    const { output } = await build.generate({ format: "esm", minify: true })
    const [chunk] = output
    if (
      output.length !== 1 ||
      chunk.type !== "chunk" ||
      chunk.imports.length ||
      chunk.dynamicImports.length
    ) {
      throw new Error(`Expected a self-contained bundle for ${file}`)
    }
    return chunk
  } finally {
    await build.close()
  }
}

// Measure the built package, including shared chunks. Also inspect the source graph
// because tsdown can put several independent implementations in one output file.
const modules = {
  after: "after",
  invoke: "invoke",
  work: "reconcile",
  effect: "effect",
  effects: "effect",
}
const coreNames = [
  "actor",
  "machine",
  "match",
  "matches",
  "ActorStopped",
  "IllegalTransition",
  "StepLimit",
]
const measure = async (label, names) => {
  const selection = names ? `{ ${names.join(", ")} }` : "*"
  const chunk = await bundle(manifest.exports["."].default, selection)
  // Account for every runtime export, including new ones added in future releases.
  deepStrictEqual(
    new Set(chunk.exports),
    new Set(names ?? [...coreNames, ...Object.keys(modules)]),
    label,
  )
  const source = await bundle("src/index.ts", selection)
  const expected = new Set(
    (names ?? Object.keys(modules))
      .filter((name) => Object.hasOwn(modules, name))
      .map((name) => modules[name]),
  )
  const included = Object.values(modules).filter(
    (name) => source.modules[resolve(`src/${name}.ts`)]?.renderedLength,
  )
  deepStrictEqual(new Set(included), expected, label)
  const gzip = gzipSync(chunk.code).length
  return { label, gzip, bytes: Buffer.byteLength(chunk.code) }
}

const [core, ...entries] = await Promise.all([
  measure("core", coreNames),
  ...Object.keys(modules).map((name) => measure(name, ["actor", "machine", name])),
  measure("after + invoke", ["actor", "machine", "after", "invoke"]),
  measure("all exports"),
])
for (const { label, gzip, bytes } of [core, ...entries]) {
  console.log(`${label}  ${bytes} B minified  ${gzip} B gzipped`)
}
if (core.gzip >= 3000) throw new Error(`Core must be under 3000 B gzipped (got ${core.gzip} B)`)
