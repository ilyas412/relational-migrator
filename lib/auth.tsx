"use client"

import * as React from "react"
import useSWR from "swr"
import type { Role, User } from "./types"

const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 }

export function hasRole(user: User | null | undefined, min: Role) {
  return Boolean(user && RANK[user.role] >= RANK[min])
}

export const ROLE_LABEL: Record<Role, string> = {
  admin: "Admin",
  operator: "Operator",
  viewer: "Viewer",
}
export const ROLE_HELP: Record<Role, string> = {
  admin: "Semua akses, termasuk mengelola pengguna dan audit log.",
  operator: "Membuat dan menjalankan koneksi, pipeline, dan job.",
  viewer: "Hanya melihat; tidak bisa mengubah apa pun.",
}

const AuthContext = React.createContext<{
  user: User
  mutate: () => void
} | null>(null)

export function AuthProvider({
  user,
  mutate,
  children,
}: {
  user: User
  mutate: () => void
  children: React.ReactNode
}) {
  const value = React.useMemo(() => ({ user, mutate }), [user, mutate])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

/** Current user inside the app shell (always logged in there). */
export function useUser(): User {
  const ctx = React.useContext(AuthContext)
  if (!ctx) throw new Error("useUser dipakai di luar AuthProvider")
  return ctx.user
}

export function useCan(min: Role) {
  return hasRole(useUser(), min)
}

export function useAuthStatus() {
  return useSWR<{ needsSetup: boolean; user: User | null }>(
    "/api/auth/status",
    { revalidateOnFocus: true }
  )
}
