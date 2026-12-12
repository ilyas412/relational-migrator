import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/**
 * Guards the 390 px layout (laporan/hak-akses, T1).
 *
 * A CSS grid without grid-template-columns sizes its implicit column to the min-content width of its
 * widest child: a table, a long connection address, a nowrap badge row. On a phone that column is wider
 * than the screen and the whole page scrolls sideways. `grid-cols-1` (repeat(1, minmax(0, 1fr))) lets the
 * column shrink to the screen, so every grid that only gets columns from a breakpoint (`md:grid-cols-2`)
 * also needs a base column count for the small screens below that breakpoint.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : sources(p)
    return p.endsWith(".tsx") ? [p] : []
  })
}

/** class lists written as a string or template literal: className="..." / className={`...`} / cn("...") */
const CLASS_LIST = /(?:className=|cn\()(?:"([^"]*)"|\{?`([^`]*)`)/g

export function gridsWithoutBaseColumns(file: string, text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(CLASS_LIST)) {
    const classes = (m[1] ?? m[2]).split(/\s+/)
    if (!classes.includes("grid")) continue
    const responsive = classes.some((c) => /^(sm|md|lg|xl|2xl):grid-cols-/.test(c))
    const base = classes.some((c) => /^grid-cols-/.test(c))
    if (responsive && !base) {
      const line = text.slice(0, m.index).split("\n").length
      found.push(`${path.relative(root, file)}:${line}: ${classes.join(" ")}`)
    }
  }
  return found
}

describe("grid layout on small screens", () => {
  it("finds a responsive grid without base columns (self check)", () => {
    expect(gridsWithoutBaseColumns("/x.tsx", '<div className="grid gap-4 md:grid-cols-2">')).toHaveLength(1)
    expect(gridsWithoutBaseColumns("/x.tsx", "<div className={`grid gap-4 lg:grid-cols-[20rem_1fr] ${x}`}>")).toHaveLength(1)
    expect(gridsWithoutBaseColumns("/x.tsx", '<div className="grid grid-cols-1 gap-4 md:grid-cols-2">')).toEqual([])
    expect(gridsWithoutBaseColumns("/x.tsx", '<dl className="grid grid-cols-2 gap-x-4">')).toEqual([])
    expect(gridsWithoutBaseColumns("/x.tsx", '<div className="grid place-items-center">')).toEqual([])
  })

  it("every grid with breakpoint columns in app/ and components/ also sets a base column count", () => {
    const files = [...sources(path.join(root, "app")), ...sources(path.join(root, "components"))]
    expect(files.length).toBeGreaterThan(20)
    const found = files.flatMap((f) => gridsWithoutBaseColumns(f, readFileSync(f, "utf8")))
    expect(found, `add grid-cols-1 (the page scrolls sideways at 390 px otherwise):\n${found.join("\n")}`).toEqual([])
  })
})
