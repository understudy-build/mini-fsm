import { gzipSync } from "node:zlib"

import { rolldown } from "rolldown"

import manifest from "../package.json" with { type: "json" }

// Rebundle the published entries so shared chunks count toward each standalone total.
const measure = async (entry) => {
  const bundle = await rolldown({ input: manifest.exports[entry].default, platform: "neutral" })
  try {
    const { output } = await bundle.generate({ format: "esm", minify: true })
    const [chunk] = output
    if (
      output.length !== 1 ||
      chunk.type !== "chunk" ||
      chunk.imports.length ||
      chunk.dynamicImports.length
    ) {
      throw new Error(`Expected a self-contained bundle for ${entry}`)
    }
    const gzip = gzipSync(chunk.code).length
    console.log(`${entry}  ${Buffer.byteLength(chunk.code)} B minified  ${gzip} B gzipped`)
    return gzip
  } finally {
    await bundle.close()
  }
}

const core = await measure(".")
await measure("./work")
if (core >= 3000) throw new Error(`Core must be under 3000 B gzipped (got ${core} B)`)
