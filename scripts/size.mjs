import { deepStrictEqual } from "node:assert"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"

import { rolldown } from "rolldown"

import manifest from "../package.json" with { type: "json" }

// Re-exporting the selected names keeps the API live without counting application code.
const bundle = async (file, features) => {
  const names = features ? `{ actor, withWork, ${features.join(", ")} }` : "*"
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
const modules = { after: "after", invoke: "invoke", work: "reconcile", effect: "effect" }
const measure = async (entry, features) => {
  const file = manifest.exports[entry].default
  const chunk = await bundle(file, features)
  if (features) {
    const kept = chunk.modules[resolve(file)].renderedExports.filter((name) =>
      Object.hasOwn(modules, name),
    )
    deepStrictEqual(new Set(kept), new Set(features))
    const source = await bundle("src/work.ts", features)
    const included = Object.keys(modules).filter(
      (name) => source.modules[resolve(`src/${modules[name]}.ts`)]?.renderedLength,
    )
    deepStrictEqual(new Set(included), new Set(features))
  }
  const gzip = gzipSync(chunk.code).length
  const label = features ? features.join(" + ") : entry
  return { label, gzip, bytes: Buffer.byteLength(chunk.code) }
}

const [core, ...entries] = await Promise.all([
  measure("."),
  ...Object.keys(modules).map((name) => measure("./work", [name])),
  measure("./work", ["after", "invoke"]),
  measure("./work"),
])
for (const { label, gzip, bytes } of [core, ...entries]) {
  console.log(`${label}  ${bytes} B minified  ${gzip} B gzipped`)
}
if (core.gzip >= 3000) throw new Error(`Core must be under 3000 B gzipped (got ${core.gzip} B)`)
