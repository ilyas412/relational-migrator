"use client"

import * as React from "react"

const noopSubscribe = () => () => {}

/** true after hydration on the client (false while server rendering). */
export function useMounted() {
  return React.useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false
  )
}

function subscribeClock(cb: () => void) {
  const t = setInterval(cb, 1000)
  return () => clearInterval(t)
}

/** Current time in ms, refreshed every second (0 while server rendering). */
export function useNow() {
  return React.useSyncExternalStore(
    subscribeClock,
    () => Math.floor(Date.now() / 1000) * 1000,
    () => 0
  )
}
